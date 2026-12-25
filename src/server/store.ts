/**
 * MESHWORK tenant-aware persistence.
 *
 * - Each organization/tenant owns an isolated MarketplaceState partition.
 * - Agents, capability categories and payment providers are a shared global
 *   marketplace registry merged into every tenant view.
 * - PostgreSQL is used when DATABASE_URL is configured (write-through cache,
 *   loaded at startup). Without it, per-tenant JSON files are used locally.
 * - AsyncLocalStorage carries the authenticated tenant context through request
 *   and background-job handlers so existing loadState()/saveState() calls are
 *   automatically tenant-scoped.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { AgentProfile, MarketplaceState } from '../domain/types';
import { demoAgentEndpoint, getDemoAgentNetworkBasePort } from '../domain/demoNetwork';
import { createSeedState } from './seed';
import { isPgEnabled, query } from './db';
import { allowPrivateOutbound } from './net';

export const DEFAULT_TENANT_ID = 'org-meridian';
export const GLOBAL_STATE_KEY = '__global__';
const DATA_DIR = path.resolve(process.cwd(), '.data');
const STATE_FILE = path.join(DATA_DIR, 'meshwork-state.json');

export interface TenantContext {
  tenantId: string;
  userId?: string;
  role?: string;
  authType?: 'session' | 'apiKey' | 'system';
  email?: string;
  apiKeyId?: string;
}

const contextStorage = new AsyncLocalStorage<TenantContext>();

export function runWithContext<T>(ctx: TenantContext, fn: () => T): T {
  return contextStorage.run(ctx, fn);
}

export function getContext(): TenantContext | undefined {
  return contextStorage.getStore();
}

export function getCurrentTenantId(): string {
  return contextStorage.getStore()?.tenantId || DEFAULT_TENANT_ID;
}

interface GlobalMarketplaceData {
  agents: AgentProfile[];
  categories: MarketplaceState['categories'];
  paymentProviders: MarketplaceState['paymentProviders'];
}

const tenantStates = new Map<string, MarketplaceState>();
let globalData: GlobalMarketplaceData | null = null;
let initialised = false;
let initPromise: Promise<void> | null = null;
const bootstrappedTenants = new Set<string>();
const writeChains = new Map<string, Promise<void>>();

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function tenantFileFingerprint(tenantId: string): string {
  return crypto.createHash('sha256').update(`meshwork-tenant:${tenantId}`).digest('hex').slice(0, 16);
}

function tenantFileSafeId(tenantId: string): string {
  // Collision-safe percent encoding: two different tenantIds never share a stem.
  // Characters encodeURIComponent leaves unescaped (* ! ' ( ) ~) are invalid or
  // unsafe in filenames on Windows, so percent-encode them as well. Uppercase
  // letters are percent-encoded too (lowercase hex) so ids that differ only by
  // case keep distinct filenames on case-insensitive filesystems (Windows).
  return encodeURIComponent(tenantId)
    .replace(/[!'()*~]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
    .replace(/[A-Z]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).padStart(2, '0'));
}

/** The pre-fingerprint sanitized partition name (legacy deployments). */
function legacySanitized(tenantId: string): string {
  return tenantId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function legacyTenantFilePath(tenantId: string): string {
  if (tenantId === DEFAULT_TENANT_ID) return STATE_FILE;
  return path.join(DATA_DIR, `meshwork-state-${legacySanitized(tenantId)}.json`);
}

function tenantFilePath(tenantId: string): string {
  if (tenantId === DEFAULT_TENANT_ID) return STATE_FILE;
  const safe = tenantFileSafeId(tenantId);
  const fp = tenantFileFingerprint(tenantId);
  return path.join(DATA_DIR, `meshwork-state-${safe}-${fp}.json`);
}

/** Decode a tenant partition filename back to its tenant id (round-trip). */
function tenantIdFromFile(file: string): { tenantId: string | null; legacy: boolean } {
  const m = file.match(/^meshwork-state-(.+)-([0-9a-f]{16})\.json$/);
  if (m) {
    try {
      const tenantId = decodeURIComponent(m[1]);
      if (tenantFileFingerprint(tenantId) === m[2]) return { tenantId, legacy: false };
      console.warn(`[store] tenant partition ${file} failed round-trip verification; skipped.`);
      return { tenantId: null, legacy: false };
    } catch {
      console.warn(`[store] tenant partition ${file} has an undecodable tenant id; skipped.`);
      return { tenantId: null, legacy: false };
    }
  }
  const legacy = file.match(/^meshwork-state-(.+)\.json$/);
  if (legacy) {
    console.warn(`[store] loading legacy tenant partition ${file} under its sanitized tenant id.`);
    return { tenantId: legacy[1], legacy: true };
  }
  return { tenantId: null, legacy: false };
}

function globalFilePath(): string {
  return path.join(DATA_DIR, 'meshwork-global.json');
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  // Per-writer temp name: concurrent writers (different tenants' chains share
  // the global file) must not race the same .tmp path.
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

/** Shallow record merge that keeps the default value when the parsed side is null. */
function mergeRecordDefaults<T extends object>(defaults: T, parsed: Partial<T> | null | undefined): T {
  const out = { ...defaults } as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object') return { ...defaults };
  for (const [key, value] of Object.entries(parsed)) {
    if (value === null || value === undefined) continue;
    out[key] = value;
  }
  return out as unknown as T;
}

/** Merge Paystack plan-code records without letting null wipe default codes or fields. */
function mergePlanCodeRecords(
  defaults: Record<string, { code: string; currency: string; mode: 'live' | 'test'; createdAt: string }>,
  parsed: unknown
): Record<string, { code: string; currency: string; mode: 'live' | 'test'; createdAt: string }> {
  const out: Record<string, { code: string; currency: string; mode: 'live' | 'test'; createdAt: string }> = { ...defaults };
  if (!parsed || typeof parsed !== 'object') return out;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value === null || value === undefined) continue;
    const entry = (defaults[key as string] || {}) as Record<string, unknown>;
    const mergedEntry: Record<string, unknown> = { ...entry };
    if (value && typeof value === 'object') {
      for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
        if (fieldValue === null || fieldValue === undefined) continue;
        mergedEntry[field] = fieldValue;
      }
    } else {
      out[key as string] = value as { code: string; currency: string; mode: 'live' | 'test'; createdAt: string };
      continue;
    }
    out[key as string] = mergedEntry as { code: string; currency: string; mode: 'live' | 'test'; createdAt: string };
  }
  return out;
}

/** Back-fill any missing collections/settings from the seed defaults. */
export function mergeStateDefaults(defaults: MarketplaceState, parsed: Partial<MarketplaceState>): MarketplaceState {
  const webhooks = Array.isArray(parsed.webhooks)
    ? parsed.webhooks.map((w) => ({
        ...w,
        signingSecret:
          w.signingSecret ||
          `whsec_${crypto.randomBytes(24).toString('hex')}`, // unpredictable: id+url are public and forgeable offline
      }))
    : defaults.webhooks;

  const merged: MarketplaceState = {
    ...defaults,
    ...parsed,
    organization: {
      ...defaults.organization,
      ...(parsed.organization || {}),
      // Null nested fields must not bypass the collection guards: fall back to
      // the seed defaults so later .members.map/find cannot crash on null.
      members: Array.isArray(parsed.organization?.members) ? parsed.organization.members : defaults.organization.members,
      approvedProtocols: Array.isArray(parsed.organization?.approvedProtocols)
        ? parsed.organization.approvedProtocols
        : defaults.organization.approvedProtocols,
      approvedAgentIds: Array.isArray(parsed.organization?.approvedAgentIds)
        ? parsed.organization.approvedAgentIds
        : defaults.organization.approvedAgentIds,
    },
    bookmarkedAgentIds: Array.isArray(parsed.bookmarkedAgentIds)
      ? parsed.bookmarkedAgentIds
      : defaults.bookmarkedAgentIds,
    shortlistedAgentIdsByTask: parsed.shortlistedAgentIdsByTask || defaults.shortlistedAgentIdsByTask,
    savedSearches: Array.isArray(parsed.savedSearches) ? parsed.savedSearches : defaults.savedSearches,
    agentNotes: Array.isArray(parsed.agentNotes) ? parsed.agentNotes : defaults.agentNotes,
    agentEndorsements: Array.isArray(parsed.agentEndorsements) ? parsed.agentEndorsements : defaults.agentEndorsements,
    healthPings: Array.isArray(parsed.healthPings) ? parsed.healthPings : defaults.healthPings,
    proposalComments: Array.isArray(parsed.proposalComments) ? parsed.proposalComments : defaults.proposalComments,
    teamPresets: Array.isArray(parsed.teamPresets) ? parsed.teamPresets : defaults.teamPresets,
    evalRuns: Array.isArray(parsed.evalRuns) ? parsed.evalRuns : defaults.evalRuns,
    webhookDeliveries: Array.isArray(parsed.webhookDeliveries)
      ? parsed.webhookDeliveries
      : defaults.webhookDeliveries,
    spendAlerts: Array.isArray(parsed.spendAlerts) ? parsed.spendAlerts : defaults.spendAlerts,
    notificationPrefs: mergeRecordDefaults(defaults.notificationPrefs, parsed.notificationPrefs),
    workspaceChecklist: parsed.workspaceChecklist || defaults.workspaceChecklist,
    workspaceMessages: Array.isArray(parsed.workspaceMessages) ? parsed.workspaceMessages : defaults.workspaceMessages,
    taskTemplates: Array.isArray(parsed.taskTemplates) ? parsed.taskTemplates : defaults.taskTemplates,
    disputeEvidence: Array.isArray(parsed.disputeEvidence) ? parsed.disputeEvidence : defaults.disputeEvidence,
    subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : defaults.subscriptions,
    paymentTransactions: Array.isArray(parsed.paymentTransactions)
      ? parsed.paymentTransactions
      : defaults.paymentTransactions,
    billingInvoices: Array.isArray(parsed.billingInvoices) ? parsed.billingInvoices : defaults.billingInvoices,
    paymentWebhookEvents: Array.isArray(parsed.paymentWebhookEvents)
      ? parsed.paymentWebhookEvents
      : defaults.paymentWebhookEvents,
    emailOutbox: Array.isArray(parsed.emailOutbox) ? parsed.emailOutbox : defaults.emailOutbox,
    billing: {
      ...defaults.billing,
      ...(parsed.billing || {}),
      paystackPlanCodes: mergePlanCodeRecords(defaults.billing.paystackPlanCodes, parsed.billing?.paystackPlanCodes),
    },
    webhooks,
    evaluators: Array.isArray(parsed.evaluators) ? parsed.evaluators : defaults.evaluators,
    verificationJobs: Array.isArray(parsed.verificationJobs) ? parsed.verificationJobs : defaults.verificationJobs,
    operatorPayoutAccounts: Array.isArray(parsed.operatorPayoutAccounts)
      ? parsed.operatorPayoutAccounts
      : defaults.operatorPayoutAccounts,
    payoutRecords: Array.isArray(parsed.payoutRecords) ? parsed.payoutRecords : defaults.payoutRecords,
    paymentProviders: (() => {
      const existing = Array.isArray(parsed.paymentProviders) ? parsed.paymentProviders : defaults.paymentProviders;
      const hasPaystack = existing.some((p) => p.id === 'paystack');
      const paystackDefault = defaults.paymentProviders.find((p) => p.id === 'paystack');
      return hasPaystack || !paystackDefault ? existing : [...existing, paystackDefault];
    })(),
  };
  return merged;
}

function applyGlobal(state: MarketplaceState): MarketplaceState {
  if (!globalData) {
    globalData = {
      agents: cloneJson(state.agents),
      categories: cloneJson(state.categories),
      paymentProviders: cloneJson(state.paymentProviders),
    };
  }
  // Every tenant gets its own deep copy of the marketplace supply so tenant-
  // scoped mutations can never leak into another tenant's view or persist
  // globally from one tenant's save.
  state.agents = cloneJson(globalData.agents);
  state.categories = cloneJson(globalData.categories);
  state.paymentProviders = cloneJson(globalData.paymentProviders);
  return state;
}

function publishSupplyAdditions(state: MarketplaceState): void {
  if (!globalData) return;
  const adopt = <T extends { id: string }>(globalList: T[], tenantList: T[]): T[] => {
    const known = new Set(globalList.map((item) => item.id));
    const fresh = tenantList.filter((item) => !known.has(item.id));
    if (fresh.length === 0) return globalList;
    return [...globalList, ...cloneJson(fresh)];
  };
  const nextAgents = adopt(globalData.agents, state.agents as { id: string }[]);
  const nextCategories = adopt(globalData.categories, state.categories as { id: string }[]);
  const nextProviders = adopt(globalData.paymentProviders, state.paymentProviders as { id: string }[]);
  const changedAgents = nextAgents !== globalData.agents;
  const changedCategories = nextCategories !== globalData.categories;
  const changedProviders = nextProviders !== globalData.paymentProviders;
  if (changedAgents) globalData.agents = nextAgents as GlobalMarketplaceData['agents'];
  if (changedCategories) globalData.categories = nextCategories as GlobalMarketplaceData['categories'];
  if (changedProviders) globalData.paymentProviders = nextProviders as GlobalMarketplaceData['paymentProviders'];
  if (!changedAgents && !changedCategories && !changedProviders) return;
  for (const [tid, cached] of tenantStates) {
    if (cached === state) continue;
    cached.agents = cloneJson(globalData.agents);
    cached.categories = cloneJson(globalData.categories);
    cached.paymentProviders = cloneJson(globalData.paymentProviders);
  }
}

function setGlobalFromState(state: MarketplaceState, owner: string): void {
  // The global marketplace registry is the single source of supply. A tenant's
  // save must never re-point it at that tenant's own arrays: tenant-scoped
  // mutations would leak into every other tenant and persist globally. Only
  // the platform tenant's own saves publish supply changes (public/platform
  // routes run under it); every other tenant stays fully isolated.
  if (!globalData) {
    globalData = {
      agents: cloneJson(state.agents),
      categories: cloneJson(state.categories),
      paymentProviders: cloneJson(state.paymentProviders),
    };
    return;
  }
  if (owner === DEFAULT_TENANT_ID) {
    globalData.agents = cloneJson(state.agents);
    globalData.categories = cloneJson(state.categories);
    globalData.paymentProviders = cloneJson(state.paymentProviders);
    // Refresh every cached tenant view so published supply is visible to live
    // tenants without a restart; each view stays an isolated deep copy.
    for (const [tid, cached] of tenantStates) {
      if (cached === state) continue;
      cached.agents = cloneJson(globalData.agents);
      cached.categories = cloneJson(globalData.categories);
      cached.paymentProviders = cloneJson(globalData.paymentProviders);
    }
    return;
  }
  // Tenant-scoped saves never re-point the registry, but additive supply
  // entries (a newly registered agent) still publish so the marketplace keeps
  // working; element mutations on existing supply stay tenant-local.
  publishSupplyAdditions(state);
}

/**
 * Local demo mode only: when DEMO_AGENT_NETWORK_BASE_PORT is set together with
 * ALLOW_PRIVATE_OUTBOUND_TARGETS=true, point seeded demo agents at the local
 * demo agent network (scripts/demo-agent-network.ts) so transport probes and
 * health pings are genuinely reachable. No effect otherwise.
 */
function applyDemoAgentNetwork(): boolean {
  const basePort = getDemoAgentNetworkBasePort();
  if (basePort === null || !allowPrivateOutbound() || !globalData) return false;
  let changed = false;
  for (const agent of globalData.agents) {
    if (!agent.isDemoSeed) continue;
    const endpoint = demoAgentEndpoint(basePort, agent.id);
    if (!endpoint || agent.endpointUrl === endpoint) continue;
    agent.endpointUrl = endpoint;
    changed = true;
  }
  return changed;
}

function configureDefaultTenant(state: MarketplaceState): MarketplaceState {
  // Keep default demo tenant identity stable even if state came from another org.
  return state;
}

function buildTenantStateFromSeed(
  tenantId: string,
  options: {
    orgName: string;
    plan?: MarketplaceState['organization']['plan'];
    billingEmail?: string;
    owner?: { name: string; email: string; department?: string; approvalLimitUsd?: number };
    trialStartAt?: string;
    trialEndsAt?: string;
  }
): MarketplaceState {
  const base = createSeedState();
  const empty = {
    tasks: [] as MarketplaceState['tasks'],
    proposals: [] as MarketplaceState['proposals'],
    contracts: [] as MarketplaceState['contracts'],
    workspaces: [] as MarketplaceState['workspaces'],
    ledger: [] as MarketplaceState['ledger'],
    reputationEvents: [] as MarketplaceState['reputationEvents'],
    disputes: [] as MarketplaceState['disputes'],
    apiKeys: [] as MarketplaceState['apiKeys'],
    webhooks: [] as MarketplaceState['webhooks'],
    auditLog: [] as MarketplaceState['auditLog'],
    notifications: [] as MarketplaceState['notifications'],
    subscriptions: [] as MarketplaceState['subscriptions'],
    paymentTransactions: [] as MarketplaceState['paymentTransactions'],
    billingInvoices: [] as MarketplaceState['billingInvoices'],
    paymentWebhookEvents: [] as MarketplaceState['paymentWebhookEvents'],
    emailOutbox: [] as MarketplaceState['emailOutbox'],
    verificationJobs: [] as MarketplaceState['verificationJobs'],
    operatorPayoutAccounts: [] as MarketplaceState['operatorPayoutAccounts'],
    payoutRecords: [] as MarketplaceState['payoutRecords'],
    webhookDeliveries: [] as MarketplaceState['webhookDeliveries'],
    spendAlerts: [] as MarketplaceState['spendAlerts'],
    workspaceMessages: [] as MarketplaceState['workspaceMessages'],
    disputeEvidence: [] as MarketplaceState['disputeEvidence'],
    agentNotes: [] as MarketplaceState['agentNotes'],
    agentEndorsements: [] as MarketplaceState['agentEndorsements'],
    savedSearches: [] as MarketplaceState['savedSearches'],
    teamPresets: [] as MarketplaceState['teamPresets'],
    evalRuns: [] as MarketplaceState['evalRuns'],
    proposalComments: [] as MarketplaceState['proposalComments'],
    healthPings: [] as MarketplaceState['healthPings'],
    taskTemplates: [] as MarketplaceState['taskTemplates'],
  };
  const clean: MarketplaceState = {
    ...base,
    ...empty,
    organization: {
      ...base.organization,
      id: tenantId,
      name: options.orgName,
      plan: options.plan || 'Operator Exchange',
      billingEmail: options.billingEmail || options.owner?.email || 'billing@example.com',
      trialStartAt: options.trialStartAt,
      trialEndsAt: options.trialEndsAt,
      monthlyBudgetUsd: 25000,
      spentThisMonthUsd: 0,
      approvedProtocols: ['A2A/1.0', 'MCP/2025-03', 'HTTPS-JSON'],
      approvedAgentIds: [],
      defaultResidency: 'Global',
      requireHumanApprovalAboveUsd: 2500,
      dataRetentionDays: 90,
      members: options.owner
        ? [
            {
              id: `mem-${crypto.randomBytes(3).toString('hex')}`,
              name: options.owner.name,
              email: options.owner.email,
              role: 'Owner',
              department: options.owner.department || 'Operations',
              approvalLimitUsd: options.owner.approvalLimitUsd ?? 25000,
              lastActive: new Date().toISOString(),
            },
          ]
        : [],
    },
    bookmarkedAgentIds: [],
    shortlistedAgentIdsByTask: {},
    workspaceChecklist: {},
    notificationPrefs: { approval: true, proposal: true, verification: true, payment: true, security: true },
    billing: {
      verificationRunsRemaining: 0,
      verificationRunsUsed: 0,
      apiCallsIncluded: 10000,
      apiCallsUsed: 0,
      apiCreditsRemaining: 0,
      apiCallsBilledOverage: 0,
      storageBytesUsed: 0,
      storageGrantedMb: 0,
      emailsSentThisCycle: 0,
      emailsGranted: 0,
      exportsRunThisCycle: 0,
      exportsGranted: 0,
      workspacesGranted: 0,
      seatsGranted: 0,
      verificationRunsGranted: 0,
      activeWorkspaces: 0,
      overageUsd: {},
      overageUnits: {},
      paystackPlanCodes: {},
    },
  };
  // Keep the shared evaluator network directory for new tenants too.
  clean.evaluators = base.evaluators;
  clean.paymentProviders = base.paymentProviders;
  clean.categories = base.categories;
  clean.agents = base.agents;
  return clean;
}

function loadLegacyStateIfPresent(): Partial<MarketplaceState> | null {
  const parsed = readJsonFile<Partial<MarketplaceState>>(STATE_FILE);
  if (!parsed) return null;
  return parsed;
}

async function persistGlobal(): Promise<void> {
  if (!globalData) return;
  if (isPgEnabled()) {
    await query(
      `INSERT INTO meshwork_tenant_states (tenant_id, state, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (tenant_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
      [GLOBAL_STATE_KEY, JSON.stringify(globalData)]
    );
  } else {
    writeJsonAtomic(globalFilePath(), globalData);
  }
}

async function persistTenant(tenantId: string, state: MarketplaceState): Promise<void> {
  if (isPgEnabled()) {
    await query(
      `INSERT INTO meshwork_tenant_states (tenant_id, state, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (tenant_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
      [tenantId, JSON.stringify(state)]
    );
  } else {
    writeJsonAtomic(tenantFilePath(tenantId), state);
  }
}

function schedulePersist(tenantId: string, state: MarketplaceState): void {
  if (!initialised) return; // never persist seed defaults over real rows before hydration
  const snapshot = JSON.stringify(state);
  const globalSnapshot = globalData ? JSON.stringify(globalData) : null;
  const prev = writeChains.get(tenantId) || Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      // Use the serialized snapshot so concurrent edits cannot interleave.
      if (isPgEnabled()) {
        await query(
          `INSERT INTO meshwork_tenant_states (tenant_id, state, updated_at)
           VALUES ($1, $2::jsonb, now())
           ON CONFLICT (tenant_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
          [tenantId, snapshot]
        );
      } else {
        writeJsonAtomic(tenantFilePath(tenantId), JSON.parse(snapshot));
      }
      if (globalSnapshot) {
        if (isPgEnabled()) {
          await query(
            `INSERT INTO meshwork_tenant_states (tenant_id, state, updated_at)
             VALUES ($1, $2::jsonb, now())
             ON CONFLICT (tenant_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
            [GLOBAL_STATE_KEY, globalSnapshot]
          );
        } else {
          writeJsonAtomic(globalFilePath(), JSON.parse(globalSnapshot));
        }
      }
    })
    .catch((err) => {
      console.error(`[store] persistence error for ${tenantId}:`, err instanceof Error ? err.message : err);
    });
  writeChains.set(tenantId, next);
}

/** Wait for all queued persistence writes (used by tests, shutdown and reset). */
export async function flushPersistence(): Promise<void> {
  const chains = Array.from(writeChains.values());
  await Promise.allSettled(chains);
}

async function loadGlobalFromPg(): Promise<GlobalMarketplaceData | null> {
  const res = await query<{ state: GlobalMarketplaceData }>(
    `SELECT state FROM meshwork_tenant_states WHERE tenant_id = $1`,
    [GLOBAL_STATE_KEY]
  );
  return res.rows[0]?.state || null;
}

async function loadAllTenantRowsFromPg(): Promise<Array<{ tenant_id: string; state: Partial<MarketplaceState> }>> {
  const res = await query<{ tenant_id: string; state: Partial<MarketplaceState> }>(
    `SELECT tenant_id, state FROM meshwork_tenant_states WHERE tenant_id <> $1`,
    [GLOBAL_STATE_KEY]
  );
  return res.rows;
}

export async function initStore(): Promise<void> {
  if (initialised) return;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const defaults = createSeedState();

    if (isPgEnabled()) {
      await initDbSafe();
      let global = await loadGlobalFromPg();
      let rows = await loadAllTenantRowsFromPg();

      if (!global) {
        const legacy = loadLegacyStateIfPresent();
        const source = legacy ? mergeStateDefaults(defaults, legacy) : defaults;
        global = {
          agents: source.agents,
          categories: source.categories,
          paymentProviders: source.paymentProviders,
        };
        globalData = global;
        await persistGlobal();
        if (rows.length === 0) {
          const defaultState = legacy ? source : defaults;
          tenantStates.set(DEFAULT_TENANT_ID, defaultState);
          await persistTenant(DEFAULT_TENANT_ID, defaultState);
          rows = [{ tenant_id: DEFAULT_TENANT_ID, state: defaultState }];
        }
      } else {
        globalData = global;
      }

      if (rows.length === 0) {
        const state = defaults;
        tenantStates.set(DEFAULT_TENANT_ID, applyGlobal(state));
        await persistTenant(DEFAULT_TENANT_ID, state);
        rows = [{ tenant_id: DEFAULT_TENANT_ID, state }];
      }

      for (const id of bootstrappedTenants) tenantStates.delete(id);
      bootstrappedTenants.clear();
      for (const row of rows) {
        const merged = mergeStateDefaults(defaults, row.state);
        tenantStates.set(row.tenant_id, applyGlobal(merged));
      }
      // The demo tenant always keeps its seeded organization identity.
      const def = tenantStates.get(DEFAULT_TENANT_ID);
      if (def) configureDefaultTenant(def);
    } else {
      // JSON fallback persistence
      const globalFromDisk = readJsonFile<GlobalMarketplaceData>(globalFilePath());
      let defaultRaw = loadLegacyStateIfPresent();
      const defaultState = defaultRaw ? mergeStateDefaults(defaults, defaultRaw) : defaults;
      if (globalFromDisk) {
        globalData = globalFromDisk;
      } else {
        globalData = {
          agents: defaultState.agents,
          categories: defaultState.categories,
          paymentProviders: defaultState.paymentProviders,
        };
        writeJsonAtomic(globalFilePath(), globalData);
      }
      tenantStates.set(DEFAULT_TENANT_ID, applyGlobal(defaultState));
      if (defaultRaw) applyGlobal(defaultState);
      // Load any additional tenant JSON files (round-trip verified partition names)
      if (fs.existsSync(DATA_DIR)) {
        for (const id of bootstrappedTenants) tenantStates.delete(id);
        bootstrappedTenants.clear();
        const candidates = new Map<string, { file: string; parsed: Partial<MarketplaceState>; legacy: boolean }>();
        for (const file of fs.readdirSync(DATA_DIR)) {
          if (!file.endsWith('.json')) continue;
          const { tenantId: fileTenantId, legacy } = tenantIdFromFile(file);
          if (!fileTenantId) continue;
          const parsed = readJsonFile<Partial<MarketplaceState>>(path.join(DATA_DIR, file));
          if (!parsed) {
            console.warn(`[store] tenant partition ${file} is unreadable or corrupt; skipped. Quarantining it as .corrupt so the next save cannot overwrite the evidence.`);
            try {
              fs.renameSync(path.join(DATA_DIR, file), `${path.join(DATA_DIR, file)}.corrupt-${Date.now()}`);
            } catch {
              /* best-effort quarantine */
            }
            continue;
          }
          // Legacy sanitized partitions carry the real tenant id inside the
          // state (organization.id): register under the real id so a tenant
          // like "org/acme" is not split between its old file and a new empty
          // partition created for the sanitized stem.
          let tenantId = fileTenantId;
          if (legacy) {
            const contentId =
              typeof parsed.organization?.id === 'string' && parsed.organization.id ? parsed.organization.id : null;
            if (contentId && contentId !== DEFAULT_TENANT_ID && contentId !== fileTenantId) {
              tenantId = contentId;
              console.warn(`[store] adopting legacy partition ${file} under tenant ${tenantId}`);
            }
          }
          if (tenantId === DEFAULT_TENANT_ID) continue;
          const full = path.join(DATA_DIR, file);
          const existing = candidates.get(tenantId);
          if (!existing) {
            candidates.set(tenantId, { file: full, parsed, legacy });
            continue;
          }
          // Several files claim the same tenant (filename scheme changed over
          // time): prefer the canonical partition for this tenant id.
          const canonical = tenantFilePath(tenantId);
          const existingIsCanonical = existing.file === canonical;
          const thisIsCanonical = full === canonical;
          if (thisIsCanonical && !existingIsCanonical) candidates.set(tenantId, { file: full, parsed, legacy });
        }
        for (const [tenantId, cand] of candidates) {
          if (tenantStates.has(tenantId)) continue;
          tenantStates.set(tenantId, applyGlobal(mergeStateDefaults(defaults, cand.parsed)));
        }
      }
    }
    if (applyDemoAgentNetwork()) {
      // Propagate the rewritten demo endpoints into already-hydrated tenant
      // clones so every tenant view matches the global registry.
      for (const [tid, st] of tenantStates) {
        for (const agent of st.agents) {
          if (!agent.isDemoSeed) continue;
          const globalAgent = globalData?.agents.find((a) => a.id === agent.id);
          if (globalAgent && globalAgent.endpointUrl !== agent.endpointUrl) agent.endpointUrl = globalAgent.endpointUrl;
        }
      }
      await persistGlobal();
      console.log('[store] seeded demo agents pointed at the local demo agent network');
    }
    initialised = true;
  })();
  try {
    await initPromise;
  } finally {
    initPromise = null;
  }
}

async function initDbSafe(): Promise<void> {
  const { initDb } = await import('./db');
  await initDb();
}

/** Find any on-disk partition (any filename scheme) that decodes to this tenant id. */
function findPartitionFileFor(tenantId: string): string | null {
  const canonical = tenantFilePath(tenantId);
  if (fs.existsSync(canonical)) return canonical;
  if (!fs.existsSync(DATA_DIR)) return null;
  for (const file of fs.readdirSync(DATA_DIR)) {
    if (!file.endsWith('.json')) continue;
    const { tenantId: fileTenantId } = tenantIdFromFile(file);
    if (fileTenantId === tenantId) return path.join(DATA_DIR, file);
  }
  return null;
}

/** Adopt a legacy sanitized partition for a tenant that has no new-style file yet. */
function adoptLegacyPartition(tenantId: string): MarketplaceState | null {
  const legacyFile = legacyTenantFilePath(tenantId);
  if (!fs.existsSync(legacyFile)) return null;
  const parsed = readJsonFile<Partial<MarketplaceState>>(legacyFile);
  if (!parsed) {
    console.error(`[store] legacy partition ${legacyFile} is unreadable or corrupt; tenant ${tenantId} stays absent instead of silently resetting to seed.`);
    return null;
  }
  if (!globalData) return null;
  // The legacy file must actually belong to this tenant: its stored
  // organization.id is the real tenant id the sanitized name was derived from.
  const contentId = typeof parsed.organization?.id === 'string' ? parsed.organization.id : null;
  if (contentId && contentId !== tenantId) return null;
  const defaults = createSeedState();
  const merged = mergeStateDefaults(defaults, parsed);
  const applied = applyGlobal(merged);
  tenantStates.set(tenantId, applied);
  const newFile = tenantFilePath(tenantId);
  if (!fs.existsSync(newFile)) {
    try {
      fs.renameSync(legacyFile, newFile);
    } catch {
      /* keep both; the legacy name is only a fallback read */
    }
  }
  return applied;
}

/** Adopt any on-disk partition (any filename scheme) for an uncached tenant. */
function adoptDiskPartition(tenantId: string): MarketplaceState | null {
  const file = findPartitionFileFor(tenantId);
  if (!file) return null;
  const parsed = readJsonFile<Partial<MarketplaceState>>(file);
  if (!parsed) {
    console.error(`[store] partition ${file} is unreadable or corrupt; tenant ${tenantId} stays absent instead of silently resetting to seed.`);
    return null;
  }
  if (!globalData) return null;
  const contentId = typeof parsed.organization?.id === 'string' ? parsed.organization.id : null;
  if (contentId && contentId !== tenantId) return null;
  const defaults = createSeedState();
  const merged = mergeStateDefaults(defaults, parsed);
  const applied = applyGlobal(merged);
  tenantStates.set(tenantId, applied);
  return applied;
}

/** Load tenant state (sync from hydrated cache). */
export function loadState(tenantId: string = getCurrentTenantId()): MarketplaceState {
  if (!initialised) {
    // Synchronous safety bootstrap (used by isolated scripts/tests before initStore).
    // It must never mark the store as initialised: initStore() still has to run
    // its hydration so real tenant rows/files are not skipped.
    if (!globalData) {
      const defaults = createSeedState();
      globalData = {
        agents: cloneJson(defaults.agents),
        categories: cloneJson(defaults.categories),
        paymentProviders: cloneJson(defaults.paymentProviders),
      };
      tenantStates.set(DEFAULT_TENANT_ID, applyGlobal(defaults));
    }
  }
  const existing = tenantStates.get(tenantId);
  if (existing) return existing;
  if (tenantId !== DEFAULT_TENANT_ID) {
    const adopted = adoptLegacyPartition(tenantId) ?? adoptDiskPartition(tenantId);
    if (adopted) return adopted;
  }
  // Unknown tenant: create an empty isolated workspace cache entry.
  const clean = buildTenantStateFromSeed(tenantId, { orgName: tenantId });
  const applied = applyGlobal(clean);
  tenantStates.set(tenantId, applied);
  if (!initialised) {
    // Still bootstrapping: remember the partition so initStore() re-reads the
    // real file instead of keeping this empty seed, and do not persist yet.
    bootstrappedTenants.add(tenantId);
    return applied;
  }
  schedulePersist(tenantId, applied);
  return applied;
}

export function hasTenantState(tenantId: string): boolean {
  return tenantStates.has(tenantId);
}

/** Register a new tenant partition (used by registration / SSO provisioning). */
export function createTenantState(
  tenantId: string,
  options: {
    orgName: string;
    plan?: MarketplaceState['organization']['plan'];
    billingEmail?: string;
    owner?: { name: string; email: string; department?: string; approvalLimitUsd?: number };
    trialStartAt?: string;
    trialEndsAt?: string;
  }
): MarketplaceState {
  if (!globalData) loadState(DEFAULT_TENANT_ID);
  const clean = buildTenantStateFromSeed(tenantId, options);
  const applied = applyGlobal(clean);
  tenantStates.set(tenantId, applied);
  schedulePersist(tenantId, applied);
  return applied;
}

function owningTenantOf(state: MarketplaceState): string | null {
  for (const [tid, cached] of tenantStates) {
    if (cached === state) return tid;
  }
  return null;
}

export function saveState(state: MarketplaceState, tenantId?: string): void {
  // Persist the state object under the tenant partition it was loaded from, so
  // a handler that loaded tenant X but runs inside tenant Y's context cannot
  // overwrite Y's partition (or the ambient default) with X's state.
  const explicit = tenantId !== undefined && tenantId !== '' ? tenantId : undefined;
  const owner = explicit ?? owningTenantOf(state) ?? getCurrentTenantId();
  tenantStates.set(owner, state);
  setGlobalFromState(state, owner);
  schedulePersist(owner, state);
}

export function resetStateToSeed(tenantId: string = getCurrentTenantId()): MarketplaceState {
  const fresh = createSeedState();
  const applied = applyGlobal(fresh);
  setGlobalFromState(applied, tenantId);
  tenantStates.set(tenantId, applied);
  schedulePersist(tenantId, applied);
  return applied;
}

export function mirrorAgentGlobally(agentId: string, mutate: (agent: AgentProfile) => void): void {
  // Marketplace supply (agents) is one global registry; tenant views are deep
  // copies. A global trust/supply update must reach the registry and every
  // tenant's cached copy so views do not silently diverge, while tenant-scoped
  // mutations (heartbeats from probes) stay per-tenant.
  const seen = new Set<AgentProfile>();
  const g = globalData?.agents.find((a) => a.id === agentId);
  if (g) {
    mutate(g);
    seen.add(g);
  }
  for (const [, st] of tenantStates) {
    const a = st.agents.find((x) => x.id === agentId);
    if (a && !seen.has(a)) {
      mutate(a);
      seen.add(a);
    }
  }
}

export function listTenantIds(): string[] {
  return Array.from(tenantStates.keys());
}

export function listTenantStates(): Array<{ tenantId: string; state: MarketplaceState }> {
  return Array.from(tenantStates.entries()).map(([tenantId, state]) => ({ tenantId, state }));
}

export function getGlobalMarketplace(): GlobalMarketplaceData | null {
  return globalData;
}

export function findApiKeyByHash(hash: string): { tenantId: string; key: MarketplaceState['apiKeys'][number] } | null {
  for (const [tenantId, state] of tenantStates) {
    const key = state.apiKeys.find(
      (k) => k.status === 'active' && k.keyHash === hash && (!k.expiresAt || new Date(k.expiresAt).getTime() > Date.now())
    );
    if (key) return { tenantId, key };
  }
  return null;
}

export function isStoreInitialised(): boolean {
  return initialised;
}

/** Reset all in-memory caches (tests only). */
export function __clearStoreCache(): void {
  tenantStates.clear();
  globalData = null;
  initialised = false;
  bootstrappedTenants.clear();
  writeChains.clear();
}
