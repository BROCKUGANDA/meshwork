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
const writeChains = new Map<string, Promise<void>>();

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function tenantFilePath(tenantId: string): string {
  if (tenantId === DEFAULT_TENANT_ID) return STATE_FILE;
  const safe = tenantId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(DATA_DIR, `meshwork-state-${safe}.json`);
}

function globalFilePath(): string {
  return path.join(DATA_DIR, 'meshwork-global.json');
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, filePath);
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

/** Back-fill any missing collections/settings from the seed defaults. */
export function mergeStateDefaults(defaults: MarketplaceState, parsed: Partial<MarketplaceState>): MarketplaceState {
  const webhooks = Array.isArray(parsed.webhooks)
    ? parsed.webhooks.map((w) => ({
        ...w,
        signingSecret:
          w.signingSecret ||
          `whsec_${crypto.createHash('sha256').update(`${w.id}:${w.url}`).digest('hex').slice(0, 32)}`,
      }))
    : defaults.webhooks;

  const merged: MarketplaceState = {
    ...defaults,
    ...parsed,
    organization: {
      ...defaults.organization,
      ...(parsed.organization || {}),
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
    notificationPrefs: { ...defaults.notificationPrefs, ...(parsed.notificationPrefs || {}) },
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
      paystackPlanCodes: {
        ...defaults.billing.paystackPlanCodes,
        ...(parsed.billing?.paystackPlanCodes || {}),
      },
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
      agents: state.agents,
      categories: state.categories,
      paymentProviders: state.paymentProviders,
    };
  }
  // Shared references so every tenant sees the same marketplace supply.
  state.agents = globalData.agents;
  state.categories = globalData.categories;
  state.paymentProviders = globalData.paymentProviders;
  return state;
}

function setGlobalFromState(state: MarketplaceState): void {
  if (!globalData) {
    globalData = {
      agents: state.agents,
      categories: state.categories,
      paymentProviders: state.paymentProviders,
    };
  } else {
    globalData.agents = state.agents;
    globalData.categories = state.categories;
    globalData.paymentProviders = state.paymentProviders;
  }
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
      // Load any additional tenant JSON files
      if (fs.existsSync(DATA_DIR)) {
        for (const file of fs.readdirSync(DATA_DIR)) {
          const m = file.match(/^meshwork-state-(.+)\.json$/);
          if (!m) continue;
          const tenantId = m[1];
          if (tenantStates.has(tenantId)) continue;
          const parsed = readJsonFile<Partial<MarketplaceState>>(path.join(DATA_DIR, file));
          if (parsed) tenantStates.set(tenantId, applyGlobal(mergeStateDefaults(defaults, parsed)));
        }
      }
    }
    if (applyDemoAgentNetwork()) {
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

/** Load tenant state (sync from hydrated cache). */
export function loadState(tenantId: string = getCurrentTenantId()): MarketplaceState {
  if (!initialised) {
    // Synchronous safety bootstrap (used by isolated scripts/tests before initStore).
    if (!globalData) {
      const defaults = createSeedState();
      globalData = {
        agents: defaults.agents,
        categories: defaults.categories,
        paymentProviders: defaults.paymentProviders,
      };
      tenantStates.set(DEFAULT_TENANT_ID, defaults);
    }
    initialised = true;
  }
  const existing = tenantStates.get(tenantId);
  if (existing) return existing;
  // Unknown tenant: create an empty isolated workspace cache entry.
  const clean = buildTenantStateFromSeed(tenantId, { orgName: tenantId });
  const applied = applyGlobal(clean);
  tenantStates.set(tenantId, applied);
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
  }
): MarketplaceState {
  if (!globalData) loadState(DEFAULT_TENANT_ID);
  const clean = buildTenantStateFromSeed(tenantId, options);
  const applied = applyGlobal(clean);
  tenantStates.set(tenantId, applied);
  schedulePersist(tenantId, applied);
  return applied;
}

export function saveState(state: MarketplaceState, tenantId: string = getCurrentTenantId()): void {
  tenantStates.set(tenantId, state);
  setGlobalFromState(state);
  schedulePersist(tenantId, state);
}

export function resetStateToSeed(tenantId: string = getCurrentTenantId()): MarketplaceState {
  const fresh = createSeedState();
  const applied = applyGlobal(fresh);
  setGlobalFromState(applied);
  tenantStates.set(tenantId, applied);
  schedulePersist(tenantId, applied);
  return applied;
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
    const key = state.apiKeys.find((k) => k.status === 'active' && k.keyHash === hash);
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
  writeChains.clear();
}
