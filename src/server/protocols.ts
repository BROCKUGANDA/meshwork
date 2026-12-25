/**
 * Real outbound agent interoperability transport:
 *  - A2A 1.0 style JSON-RPC `message/send` to external agent endpoints, signed
 *    with HMAC-SHA256 (`X-Meshwork-Signature`), with SSRF protection, timeouts
 *    and structured response validation.
 *  - MCP Streamable HTTP client (`initialize`, `tools/list`) for tool/context
 *    discovery. Protocol discovery results are stored on the agent record.
 *  - Durable `a2a.dispatch` job handler used when a specialist is delegated work.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { AgentProfile, MarketplaceState } from '../domain/types';
import { assertSafeOutboundUrl } from './net';
import { registerJobHandler, type JobRecord } from './jobs';
import { DEFAULT_TENANT_ID, listTenantStates, loadState, runWithContext, saveState } from './store';

export const MCP_PROTOCOL_VERSION = '2025-03-26';

const seenCallbackReplays = new Map<string, number>();

// Durable messageId dedupe: persisted so a process restart cannot re-accept a
// replayed callback. Bounded to the newest 1000 ids on disk.
const A2A_SEEN_IDS_FILE = process.env.A2A_SEEN_IDS_FILE || path.join(process.cwd(), '.data', 'a2a-seen-message-ids.json');
let seenMessageIdsCache: Set<string> | null = null;

function seenMessageIdsStore(): Set<string> {
  if (seenMessageIdsCache) return seenMessageIdsCache;
  let ids: string[] = [];
  try {
    if (fs.existsSync(A2A_SEEN_IDS_FILE)) {
      const raw: unknown = JSON.parse(fs.readFileSync(A2A_SEEN_IDS_FILE, 'utf-8'));
      if (Array.isArray(raw)) ids = raw.filter((k): k is string => typeof k === 'string');
    }
  } catch {
    ids = [];
  }
  seenMessageIdsCache = new Set(ids.slice(-1000));
  return seenMessageIdsCache;
}

function persistSeenMessageIds(): void {
  const set = seenMessageIdsCache;
  if (!set) return;
  try {
    fs.mkdirSync(path.dirname(A2A_SEEN_IDS_FILE), { recursive: true });
    const tmp = `${A2A_SEEN_IDS_FILE}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(Array.from(set).slice(-1000)), 'utf-8');
    fs.renameSync(tmp, A2A_SEEN_IDS_FILE);
  } catch {
    /* best-effort dedupe persistence */
  }
}

export function agentTransportSecret(): string {
  const secret = process.env.A2A_SIGNING_SECRET || process.env.MESHWORK_AGENT_SECRET;
  if (!secret) {
    throw new Error('A2A_SIGNING_SECRET is not configured; refusing to fall back to a public dev secret.');
  }
  return secret;
}

/** Tenant-scoped callback secret derived from the deployment secret. */
export function tenantTransportSecret(tenantId: string): string {
  const master = agentTransportSecret();
  return crypto.createHmac('sha256', master).update(`meshwork-a2a-tenant:${tenantId}`).digest('hex');
}

export function signHmac(secret: string, timestamp: string, rawBody: string | Buffer): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')}`;
}

export function verifyHmacSignature(params: {
  secret: string;
  timestamp: string | undefined;
  rawBody: string | Buffer;
  signature: string | undefined;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): boolean {
  const { secret, timestamp, rawBody, signature } = params;
  if (!timestamp || !signature || !secret) return false;
  const ts = Number(timestamp);
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = params.toleranceSeconds ?? 300;
  if (!Number.isFinite(ts) || Math.abs(now - ts) > tolerance) return false;
  const provided = signature.startsWith('sha256=') ? signature.slice(7) : signature;
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
  const a = Buffer.from(provided, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

async function readJsonOrSse(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') || '';
  const text = await response.text();
  if (contentType.includes('text/event-stream')) {
    // Parse Streamable HTTP SSE frames: lines starting with "data: " contain JSON-RPC messages.
    const frames = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(frames[i]);
      } catch {
        /* try previous frame */
      }
    }
    throw new Error('MCP endpoint returned an event stream without a JSON-RPC payload.');
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Agent endpoint returned a non-JSON response.');
  }
}

/** Fetch with redirect:'manual' but follow same-origin redirects (http→https,
 * path moves) once per hop so legitimate redirects are not mislabeled hard
 * failures. Cross-origin or unsafe hops are exposed as-is. */
async function fetchWithSameOriginRedirect(url: string, init: RequestInit): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop += 1) {
    const response = await fetch(current, { ...init, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400 && hop < 5) {
      const location = response.headers.get('location');
      if (location) {
        try {
          const next = new URL(location, current);
          if (next.origin === new URL(current).origin) {
            await assertSafeOutboundUrl(next.toString());
            current = next.toString();
            continue;
          }
        } catch {
          /* fall through: expose the 3xx as-is */
        }
      }
    }
    return response;
  }
}

/** Honest failure label: a leftover cross-origin 3xx is a redirect, not a plain HTTP error. */
function transportHttpFailure(status: number): string {
  if (status >= 300 && status < 400) {
    return `Agent endpoint redirected (HTTP ${status}) to another origin; cross-origin redirects are not followed.`;
  }
  return `Agent endpoint responded HTTP ${status}.`;
}

export interface A2ADispatchResult {
  ok: boolean;
  httpStatus: number;
  latencyMs: number;
  remoteTaskId?: string;
  response: unknown;
}

/** Send a scoped A2A message to an external agent endpoint. Throws on failure. */
export async function sendA2AMessage(
  agent: AgentProfile,
  params: {
    workspaceId: string;
    delegationId: string;
    scopedTask: string;
    budgetCapUsd: number;
    contextPacket: string[];
    tenantId: string;
    callbackUrl?: string;
    callbackSecret?: string;
  }
): Promise<A2ADispatchResult> {
  const url = await assertSafeOutboundUrl(agent.endpointUrl);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  // Stable message identity across retries so a redelivery is an idempotent
  // replay of the same delegation message, not a new message the external
  // agent cannot dedupe.
  const messageId = crypto.createHash('sha256').update(`a2a:${params.delegationId}:${params.workspaceId}`).digest('hex').slice(0, 32);
  const envelope = {
    jsonrpc: '2.0',
    id: `a2a-${crypto.randomBytes(6).toString('hex')}`,
    method: 'message/send',
    params: {
      message: {
        role: 'user',
        messageId,
        parts: [
          {
            kind: 'text',
            text: `MESHWORK delegated subtask (${params.delegationId}): ${params.scopedTask}\nWorkspace: ${params.workspaceId}\nBudget cap: $${Number.isFinite(params.budgetCapUsd) ? params.budgetCapUsd : 0} USD\nGranted context: ${(params.contextPacket ?? []).join(', ')}`,
          },
        ],
        contextId: params.workspaceId,
        taskId: params.delegationId,
        metadata: {
          product: 'MESHWORK',
          protocol: 'A2A/1.0',
          tenantId: params.tenantId,
          workspaceId: params.workspaceId,
          delegationId: params.delegationId,
          budgetCapUsd: params.budgetCapUsd,
          grantedContext: params.contextPacket,
          callbackUrl: params.callbackUrl,
          callbackSecret: params.callbackSecret ?? tenantTransportSecret(params.tenantId),
        },
      },
      configuration: { acceptedOutputModes: ['application/json', 'text/plain'] },
    },
  };
  const body = JSON.stringify(envelope);
  const startedAt = Date.now();
  const response = await fetchWithSameOriginRedirect(url.toString(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'A2A-Version': '1.0',
      'X-Meshwork-Agent-Id': agent.id,
      'X-Meshwork-Timestamp': timestamp,
      'X-Meshwork-Signature': signHmac(agentTransportSecret(), timestamp, body),
    },
    body,
    signal: AbortSignal.timeout(Number(process.env.AGENT_TRANSPORT_TIMEOUT_MS || 15_000)),
  });
  const latencyMs = Date.now() - startedAt;
  const payload = await readJsonOrSse(response);
  if (!response.ok) {
    throw new Error(transportHttpFailure(response.status));
  }
  const record = (payload || {}) as { error?: { message?: string; code?: number }; result?: Record<string, unknown> };
  if (record.error) {
    throw new Error(`A2A error: ${record.error.message || `code ${record.error.code ?? 'unknown'}`}`);
  }
  const result = (record.result || {}) as Record<string, unknown>;
  const remoteTaskId =
    typeof result.id === 'string'
      ? result.id
      : typeof (result.task as { id?: unknown } | undefined)?.id === 'string'
      ? String((result.task as { id: string }).id)
      : undefined;
  return { ok: true, httpStatus: response.status, latencyMs, remoteTaskId, response: payload };
}

/** Discover the A2A Agent Card from the agent's origin. Throws on failure. */
export async function discoverAgentCard(agent: AgentProfile): Promise<Record<string, unknown>> {
  const endpoint = await assertSafeOutboundUrl(agent.endpointUrl);
  const cardUrl = new URL('/.well-known/agent.json', endpoint.origin);
  const response = await fetchWithSameOriginRedirect(cardUrl.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json', 'A2A-Version': '1.0' },
    signal: AbortSignal.timeout(Number(process.env.AGENT_TRANSPORT_TIMEOUT_MS || 10_000)),
  });
  if (!response.ok) {
    throw new Error(
      response.status >= 300 && response.status < 400
        ? `Agent card discovery redirected (HTTP ${response.status}) to another origin; not followed.`
        : `Agent card discovery returned HTTP ${response.status}.`
    );
  }
  const card = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!card || typeof card !== 'object') throw new Error('Agent card was not a JSON object.');
  if (typeof card.name !== 'string' || typeof card.url !== 'string') {
    throw new Error('Agent card is missing required "name" or "url" fields.');
  }
  return card;
}

/** Honest MCP failure label for leftover cross-origin redirects. */
function mcpHttpFailure(status: number): string {
  if (status >= 300 && status < 400) {
    return `redirected (HTTP ${status}) to another origin; cross-origin redirects are not followed.`;
  }
  return `responded HTTP ${status}.`;
}

async function mcpRpc(
  agent: AgentProfile,
  method: string,
  params: Record<string, unknown>,
  options?: { sessionId?: string; notification?: boolean }
): Promise<{ json: unknown; sessionId?: string }> {
  const url = await assertSafeOutboundUrl(agent.endpointUrl);
  const payload: Record<string, unknown> = {
    jsonrpc: '2.0',
    method,
    params,
  };
  if (!options?.notification) payload.id = `mcp-${crypto.randomBytes(5).toString('hex')}`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
    'X-Meshwork-Agent-Id': agent.id,
  };
  if (options?.sessionId) headers['Mcp-Session-Id'] = options.sessionId;
  const response = await fetchWithSameOriginRedirect(url.toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(Number(process.env.AGENT_TRANSPORT_TIMEOUT_MS || 10_000)),
  });
  const sessionId = response.headers.get('mcp-session-id') || options?.sessionId;
  if (options?.notification) {
    if (!response.ok) throw new Error(`MCP notification failed ${mcpHttpFailure(response.status)}`);
    return { json: null, sessionId };
  }
  if (!response.ok) throw new Error(`MCP endpoint ${mcpHttpFailure(response.status)}`);
  const json = (await readJsonOrSse(response)) as { error?: { message?: string }; result?: unknown } | null;
  if (json && json.error) throw new Error(`MCP error: ${json.error.message || 'unknown error'}`);
  return { json, sessionId };
}

/** Perform MCP initialize + tools/list over Streamable HTTP. Throws on failure. */
export async function discoverMcpTools(
  agent: AgentProfile
): Promise<{ tools: Array<{ name: string; description?: string; inputSchema?: unknown }>; serverInfo?: unknown }> {
  const init = await mcpRpc(agent, 'initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'meshwork-control-plane', version: '1.0.0' },
  });
  const initResult = (init.json as { result?: Record<string, unknown> } | null)?.result || {};
  // Best-effort initialized notification (servers may answer 202).
  try {
    await mcpRpc(agent, 'notifications/initialized', {}, { sessionId: init.sessionId, notification: true });
  } catch {
    /* not all MCP servers require the notification for tools/list */
  }
  const toolsRes = await mcpRpc(agent, 'tools/list', {}, { sessionId: init.sessionId });
  const result = (toolsRes.json as { result?: { tools?: unknown } } | null)?.result;
  const rawTools = Array.isArray(result?.tools) ? result.tools : [];
  const tools = rawTools
    .filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === 'object' && typeof (t as Record<string, unknown>).name === 'string')
    .map((t) => ({
      name: String(t.name),
      description: typeof t.description === 'string' ? t.description : undefined,
      inputSchema: t.inputSchema,
    }));
  return { tools, serverInfo: initResult.serverInfo };
}

export type TransportProbeResult = {
  ok: boolean;
  protocol: string;
  latencyMs: number;
  note: string;
  agentCard?: Record<string, unknown>;
  mcpTools?: Array<{ name: string; description?: string; inputSchema?: unknown }>;
};

/**
 * Probe an agent's real transport endpoints using its declared protocols.
 * Never fabricates a latency when the endpoint is unreachable.
 */
export async function probeAgentTransport(agent: AgentProfile): Promise<TransportProbeResult> {
  const startedAt = Date.now();
  const notes: string[] = [];
  let card: Record<string, unknown> | undefined;
  let tools: Array<{ name: string; description?: string; inputSchema?: unknown }> | undefined;
  let httpsOk = false;

  if (agent.protocols.includes('A2A/1.0')) {
    try {
      card = await discoverAgentCard(agent);
      notes.push('A2A agent card discovered');
    } catch (err) {
      notes.push(`A2A: ${err instanceof Error ? err.message : 'discovery failed'}`);
    }
  }
  if (agent.protocols.includes('MCP/2025-03')) {
    try {
      const discovered = await discoverMcpTools(agent);
      tools = discovered.tools;
      notes.push(`MCP tools discovered (${tools.length})`);
    } catch (err) {
      notes.push(`MCP: ${err instanceof Error ? err.message : 'discovery failed'}`);
    }
  }
  if (!agent.protocols.includes('A2A/1.0') && !agent.protocols.includes('MCP/2025-03')) {
    try {
      const url = await assertSafeOutboundUrl(agent.endpointUrl);
      const response = await fetchWithSameOriginRedirect(url.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(Number(process.env.AGENT_TRANSPORT_TIMEOUT_MS || 10_000)),
      });
      notes.push(`HTTPS endpoint responded HTTP ${response.status}`);
      httpsOk = response.ok;
      if (!response.ok) {
        return { ok: false, protocol: agent.protocols[0] || 'HTTPS-JSON', latencyMs: Date.now() - startedAt, note: notes.join(' · ') };
      }
    } catch (err) {
      return {
        ok: false,
        protocol: agent.protocols[0] || 'HTTPS-JSON',
        latencyMs: Date.now() - startedAt,
        note: err instanceof Error ? err.message : 'Endpoint unreachable',
      };
    }
  }
  return {
    ok: Boolean(card || tools || httpsOk),
    protocol: agent.protocols.includes('A2A/1.0') ? 'A2A/1.0' : agent.protocols.includes('MCP/2025-03') ? 'MCP/2025-03' : 'HTTPS-JSON',
    latencyMs: Date.now() - startedAt,
    note: notes.join(' · ') || 'No transport protocol declared',
    agentCard: card,
    mcpTools: tools,
  };
}

// ---------- durable delegation dispatch ----------

function appendWorkspaceEvent(
  state: MarketplaceState,
  workspaceId: string,
  event: MarketplaceState['workspaces'][number]['events'][number]
): void {
  const ws = state.workspaces.find((w) => w.id === workspaceId);
  if (!ws) return;
  ws.events.unshift(event);
}

export async function dispatchDelegationJob(job: JobRecord): Promise<void> {
  const { workspaceId, delegationId, targetAgentId, callbackUrl } = job.payload as {
    workspaceId?: string;
    delegationId?: string;
    targetAgentId?: string;
    callbackUrl?: string;
  };
  if (!workspaceId || !delegationId || !targetAgentId) throw new Error('Malformed a2a.dispatch job payload.');

  await runWithContext({ tenantId: job.tenantId, authType: 'system' }, async () => {
    const state = loadState(job.tenantId);
    const ws = state.workspaces.find((w) => w.id === workspaceId);
    const delegation = ws?.delegations.find((d) => d.id === delegationId);
    const agent = state.agents.find((a) => a.id === targetAgentId);
    if (!ws || !delegation || !agent) return; // deleted/cancelled before delivery
    if (delegation.status === 'cancelled' || delegation.status === 'rejected') return;

    try {
      if (!delegation.callbackSecret) {
        delegation.callbackSecret = crypto.randomBytes(24).toString('hex');
      }
      const result = await sendA2AMessage(agent, {
        workspaceId,
        delegationId,
        scopedTask: delegation.scopedTask,
        budgetCapUsd: delegation.budgetCapUsd,
        contextPacket: delegation.grantedContext,
        tenantId: job.tenantId,
        callbackUrl,
        callbackSecret: delegation.callbackSecret,
      });
      // R34 TOCTOU: cancellation may have landed while the message was on the
      // wire; re-check the terminal guard inside the write path so a lost
      // cancellation cannot be overwritten by this success.
      if (delegation.status !== 'active') {
        return;
      }
      delegation.dispatchStatus = 'sent';
      delegation.remoteTaskId = result.remoteTaskId;
      const now = new Date().toISOString();
      appendWorkspaceEvent(state, workspaceId, {
        id: `evt-${crypto.randomBytes(4).toString('hex')}`,
        workspaceId,
        type: 'delegation_dispatched',
        actor: agent.name,
        summary: `Dispatched delegation ${delegation.id} to ${agent.name} via ${delegation.protocol} (HTTP ${result.httpStatus}, ${result.latencyMs}ms${result.remoteTaskId ? `, remote task ${result.remoteTaskId}` : ''}).`,
        severity: 'success',
        timestamp: now,
      });
      state.auditLog.unshift({
        id: `aud-${crypto.randomBytes(4).toString('hex')}`,
        actor: 'A2A Transport',
        action: 'delegation.dispatched',
        resource: delegation.id,
        tenant: state.organization.name,
        outcome: 'allowed',
        detail: `Delivered signed A2A message to ${agent.name} (${agent.endpointUrl}) in ${result.latencyMs}ms.`,
        timestamp: now,
      });
      saveState(state, job.tenantId);
    } catch (err) {
      // R34: cancellation landing while the send failed must not be overwritten
      // by the failure bookkeeping either.
      if (delegation.status !== 'active') {
        return;
      }
      const message = err instanceof Error ? err.message : 'Dispatch failed';
      const dead = job.attempts >= job.maxAttempts;
      delegation.dispatchStatus = dead ? 'failed' : 'queued';
      const now = new Date().toISOString();
      appendWorkspaceEvent(state, workspaceId, {
        id: `evt-${crypto.randomBytes(4).toString('hex')}`,
        workspaceId,
        type: 'delegation_failed',
        actor: 'A2A Transport',
        summary: `Dispatch attempt ${job.attempts}/${job.maxAttempts} to ${agent.name} failed: ${message}${dead ? ' — dead-lettered.' : ' — retry scheduled.'}`,
        severity: dead ? 'danger' : 'warning',
        timestamp: now,
      });
      state.auditLog.unshift({
        id: `aud-${crypto.randomBytes(4).toString('hex')}`,
        actor: 'A2A Transport',
        action: dead ? 'delegation.dead_lettered' : 'delegation.dispatch_failed',
        resource: delegation.id,
        tenant: state.organization.name,
        outcome: 'flagged',
        detail: `${agent.name}: ${message}`,
        timestamp: now,
      });
      saveState(state, job.tenantId);
      throw err;
    }
  });
}

export function registerProtocolHandlers(): void {
  registerJobHandler('a2a.dispatch', dispatchDelegationJob);
}

/**
 * Inbound A2A webhook/callback endpoint + transport discovery route.
 * Inbound messages are authenticated with HMAC over the raw body.
 */
export function registerProtocolRoutes(
  app: import('express').Express,
  helpers: {
    sendError: (res: import('express').Response, status: number, error: string, code: string) => void;
    broadcastEvent: (event: { type: string; summary: string; timestamp: string }) => void;
  }
): void {
  // Fail closed at startup: no A2A signing secret configured means HMAC auth
  // would degenerate to a public dev constant.
  agentTransportSecret();
  const { sendError, broadcastEvent } = helpers;

  app.post('/api/v1/a2a/inbox', async (req, res) => {
    const rawReq = req as import('express').Request & { rawBody?: Buffer };
    if (!rawReq.rawBody || !Buffer.isBuffer(rawReq.rawBody)) {
      // R35: fail closed — signing over re-serialized bytes can differ from the
      // sender's body, so a missing raw-body middleware is a misconfiguration, not
      // something to paper over.
      return sendError(res, 500, 'Raw body middleware not mounted; refusing to verify a re-serialized body.', 'RAW_BODY_MISSING');
    }
    const rawBody = rawReq.rawBody;
    const timestamp = req.header('x-meshwork-timestamp') || '';
    const signature = req.header('x-meshwork-signature') || '';
    const rpcEarly = (req.body || {}) as { params?: { tenantId?: string } };
    const claimedTenantId = rpcEarly.params?.tenantId || '';
    if (claimedTenantId) {
      let secretCandidates: string[];
      try {
        secretCandidates =
          claimedTenantId === DEFAULT_TENANT_ID
            ? [agentTransportSecret(), tenantTransportSecret(DEFAULT_TENANT_ID)]
            : [tenantTransportSecret(claimedTenantId)];
      } catch {
        secretCandidates = [];
      }
      let verified = secretCandidates.some((secret) =>
        verifyHmacSignature({ secret, timestamp, rawBody, signature })
      );
      if (!verified) {
        // Fall back to the delegation's own callback secret: only the dispatcher
        // and the external agent know it, so a signature that verifies binds the
        // caller to that delegation even without the tenant transport secret.
        const earlyParams = ((req.body || {}) as { params?: { delegationId?: unknown; tenantId?: unknown } }).params;
        const earlyDelId = typeof earlyParams?.delegationId === 'string' ? earlyParams.delegationId : '';
        if (earlyDelId && earlyParams?.tenantId === claimedTenantId) {
          outer: for (const entry of listTenantStates()) {
            if (entry.tenantId !== claimedTenantId) continue;
            for (const ws of entry.state.workspaces || []) {
              const del = (ws.delegations || []).find((d) => d.id === earlyDelId);
              if (!del) continue;
              if (typeof del.callbackSecret === 'string' && del.callbackSecret) {
                if (verifyHmacSignature({ secret: del.callbackSecret, timestamp, rawBody, signature })) {
                  verified = true;
                }
              }
              break outer;
            }
          }
        }
      }
      if (!verified) {
        return sendError(res, 401, 'Invalid A2A callback signature or timestamp.', 'INVALID_A2A_SIGNATURE');
      }
      // Replay protection: the same timestamp+signature pair must not be accepted twice.
      const replayKey = `${timestamp}|${signature}`;
      const replayNow = Math.floor(Date.now() / 1000);
      if (seenCallbackReplays.has(replayKey)) {
        return sendError(res, 401, 'Replayed A2A callback.', 'REPLAYED_A2A_CALLBACK');
      }
      seenCallbackReplays.set(replayKey, replayNow);
      if (seenCallbackReplays.size > 1000) {
        for (const [key, ts] of seenCallbackReplays) {
          if (replayNow - ts > 300) seenCallbackReplays.delete(key);
        }
      }
      while (seenCallbackReplays.size > 2000) {
        const oldest = seenCallbackReplays.keys().next().value as string;
        if (oldest === undefined) break;
        seenCallbackReplays.delete(oldest);
      }
    }
    const rpc = (req.body || {}) as {
      id?: string | number;
      method?: string;
      params?: {
        workspaceId?: string;
        delegationId?: string;
        tenantId?: string;
        message?: { role?: string; parts?: Array<{ text?: string }>; messageId?: string };
        status?: { state?: string; message?: string };
      };
    };
    const params = rpc.params || {};
    const workspaceId = params.workspaceId || '';
    const tenantId = params.tenantId || '';
    const messageId = params.message?.messageId;
    if (typeof messageId === 'string' && messageId) {
      if (seenMessageIdsStore().has(messageId)) {
        return res.json({
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          result: { accepted: false, reason: 'Duplicate messageId; callback already processed.' },
        });
      }
      const seen = seenMessageIdsStore();
      seen.add(messageId);
      persistSeenMessageIds();
      if (seen.size > 2000) {
        const entries = Array.from(seen);
        seen.clear();
        entries.slice(-1000).forEach((k) => seen.add(k));
        persistSeenMessageIds();
      }
    }
    const text = (params.message?.parts || []).map((p) => p.text || '').join(' ').trim() || params.status?.message || 'Agent callback received';
    if (!workspaceId || !tenantId) {
      return res.status(400).json({
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: { accepted: false, reason: 'Missing workspaceId/tenantId metadata.', status: { state: 'rejected', reason: 'Missing workspaceId/tenantId metadata.' } },
      });
    }
    const result = await runWithContext({ tenantId, authType: 'system' }, () => {
      const state = loadState(tenantId);
      const ws = state.workspaces.find((w) => w.id === workspaceId);
      if (!ws) return { accepted: false, reason: 'Workspace not found for tenant.' };
      const now = new Date().toISOString();
      const delegation = params.delegationId ? ws.delegations.find((d) => d.id === params.delegationId) : undefined;
      if (delegation && delegation.status !== 'active') {
        // R37: a late callback for a terminal/cancelled delegation must not be
        // accepted, acked, evented or audited again.
        return { accepted: false, reason: 'Delegation is terminal; callback ignored.' };
      }
      if (delegation && delegation.callbackSecret) {
        const delegationOk = verifyHmacSignature({ secret: delegation.callbackSecret, timestamp, rawBody, signature });
        const platformOk =
          tenantId === DEFAULT_TENANT_ID &&
          (() => {
            try {
              return verifyHmacSignature({ secret: agentTransportSecret(), timestamp, rawBody, signature });
            } catch {
              return false;
            }
          })();
        if (!delegationOk && !platformOk) {
          return { accepted: false, reason: 'Delegation callback secret mismatch.' };
        }
      }
      if (delegation) {
        // R37: terminal/cancelled delegations must not be flipped acknowledged.
        if (delegation.status === 'active') delegation.dispatchStatus = 'acknowledged';
      }
      ws.events.unshift({
        id: `evt-${crypto.randomBytes(4).toString('hex')}`,
        workspaceId: ws.id,
        type: 'message',
        actor: 'External agent callback',
        summary: text.slice(0, 240),
        severity: 'info',
        timestamp: now,
      });
      state.auditLog.unshift({
        id: `aud-${crypto.randomBytes(4).toString('hex')}`,
        actor: 'A2A Inbound',
        action: delegation ? 'delegation.acknowledged' : 'a2a.message_received',
        resource: delegation?.id || workspaceId,
        tenant: state.organization.name,
        outcome: 'allowed',
        detail: text.slice(0, 240),
        timestamp: now,
      });
      saveState(state, tenantId);
      return { accepted: true, workspaceId, delegationId: delegation?.id };
    });
    broadcastEvent({ type: 'a2a.inbound', summary: `Inbound A2A update for workspace ${workspaceId}`, timestamp: new Date().toISOString() });
    // R36: label rejections honestly — accepted callbacks complete, rejections are rejected (non-2xx).
    const accepted = Boolean(result && result.accepted !== false);
    const rejectionReason = accepted ? undefined : ((result as { reason?: string })?.reason ?? 'Callback rejected.');
    res.status(accepted ? 200 : 400).json({
      jsonrpc: '2.0',
      id: rpc.id ?? null,
      result: {
        ...result,
        status: accepted ? { state: 'completed' } : { state: 'rejected', reason: rejectionReason },
      },
    });
  });

  app.post('/api/v1/agents/:id/transport/discover', async (req, res) => {
    if (!req.auth || (req.auth.role === 'Viewer' && req.method !== 'GET')) {
      return sendError(res, 403, 'Insufficient permissions.', 'INSUFFICIENT_ROLE');
    }
    const state = loadState();
    const agent = state.agents.find((a) => a.id === req.params.id);
    if (!agent) return sendError(res, 404, 'Agent not found.', 'NOT_FOUND');
    const probe = await probeAgentTransport(agent);
    const now = new Date().toISOString();
    // R33: only a successful probe refreshes the heartbeat; a failed probe must
    // not leave the agent stale-alive for health/routing consumers.
    if (probe.ok) agent.lastHeartbeatAt = now;
    if (probe.mcpTools) agent.mcpTools = probe.mcpTools;
    const status = probe.ok ? 'healthy' : 'unreachable';
    state.healthPings.unshift({
      id: `ping-${crypto.randomBytes(3).toString('hex')}`,
      agentId: agent.id,
      status,
      latencyMs: probe.latencyMs,
      protocol: (probe.protocol as import('../domain/types').AgentProtocol) || 'A2A/1.0',
      checkedAt: now,
      note: probe.note,
    });
    if (state.healthPings.length > 80) state.healthPings = state.healthPings.slice(0, 80);
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: req.auth.email || 'Workspace user',
      action: 'agent.transport_probe',
      resource: agent.id,
      tenant: state.organization.name,
      outcome: probe.ok ? 'allowed' : 'flagged',
      detail: probe.note,
      timestamp: now,
    });
    saveState(state);
    broadcastEvent({ type: 'agent.transport_probed', summary: `Transport probe for ${agent.name}: ${probe.ok ? 'reachable' : 'unreachable'}`, timestamp: now });
    res.json({ probe, agent });
  });
}
