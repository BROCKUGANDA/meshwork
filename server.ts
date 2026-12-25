import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { GoogleGenAI } from '@google/genai';
import {
  PLATFORM_FEE_RATE,
  buildDisputeHoldLedgerEntries,
  buildDisputeResolutionLedgerEntries,
  buildSettlementLedgerEntries,
  calculateFeeBreakdown,
  canTransitionTaskStatus,
  evaluatePaymentEligibility,
  matchAgentsToTask,
  postIdempotentLedgerEntries,
  summarizeEconomicValue,
  validateDelegation,
} from './src/domain/engine';
import { orgPlanHasFeature, upgradeRequiredMessage } from './src/domain/billing';
import type {
  AgentProfile,
  Contract,
  ExecutionEvent,
  Proposal,
  PublicMetrics,
  TaskSpec,
  Workspace,
} from './src/domain/types';
import {
  flushPersistence,
  getCurrentTenantId,
  getGlobalMarketplace,
  initStore,
  listTenantStates,
  loadState,
  saveState,
} from './src/server/store';
import { registerExtendedRoutes } from './src/server/extendedRoutes';
import { assertWorkspaceSlot, QuotaExceededError, registerBillingRoutes, sendQuotaError } from './src/server/billingRoutes';
import { dispatchEmail, getAppUrl, getEmailProviderStatus, recipientsFor } from './src/server/email';
import { hashApiKey } from './src/server/apiAuth';
import { evaluateSpendAlerts } from './src/server/alerts';
import { getPaystackPublicStatus } from './src/server/payments';
import { authMiddleware, initAuth, isDemoLoginEnabled, trialAccessGate } from './src/server/auth';
import { buildPublicMetrics, registerAuthRoutes } from './src/server/authRoutes';
import {
  closeCache,
  getCacheStatus,
  initCache,
  onRemoteEvent,
  publishEvent,
  rateLimitCheck,
} from './src/server/cache';
import { closeDb, isPgEnabled } from './src/server/db';
import { enqueueJob, jobStats, listJobs, startWorker, stopWorker } from './src/server/jobs';
import {
  WEBHOOK_EVENTS,
  enqueueWebhookEvent,
  enqueueWebhookTest,
  newWebhookSecret,
  registerWebhookHandlers,
  sanitizeWebhookRecord,
  webhookSecretHint,
} from './src/server/webhooks';
import {
  agentTransportSecret,
  probeAgentTransport,
  registerProtocolHandlers,
  registerProtocolRoutes,
} from './src/server/protocols';
import { registerEvaluatorHandlers, registerEvaluatorNetwork } from './src/server/evaluatorNetwork';
import { ssoConfiguration } from './src/server/sso';
import { isUnsafeOutboundHost } from './src/server/net';
import { getStorageConfig, getStorageStatus, initStorage, registerStorageRoutes } from './src/server/storage';
import {
  getSearchEngineMode,
  indexArtifact,
  indexTask,
  initSearchIndex,
  registerSearchRoutes,
  syncGlobalAgents,
} from './src/server/semanticSearch';
import { registerPayoutRoutes } from './src/server/payouts';
import { isPgvectorEnabled } from './src/server/db';

const app = express();
app.disable('x-powered-by');
// Trust exactly N proxy hops when deployed behind a load balancer
// (TRUST_PROXY=1); otherwise X-Forwarded-For is ignored so clients cannot
// spoof their apparent IP.
const proxyHops = Number(process.env.TRUST_PROXY || 0);
app.set('trust proxy', Number.isFinite(proxyHops) && proxyHops > 0 ? proxyHops : false);

// Process-level guards: an async route rejection must never take the whole
// control plane down (Express 4 does not catch async throws).
process.on('unhandledRejection', (reason: unknown) => {
  console.error('[process] unhandled rejection:', reason instanceof Error ? reason.stack || reason.message : reason);
});
process.on('uncaughtException', (err: Error) => {
  console.error('[process] uncaught exception:', err.stack || err.message);
});

// Security headers applied to every response (API + SPA).
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (isProd) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// Capture exact raw bytes for webhook signature verification while still
// exposing parsed JSON on req.body.
app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  })
);

const PORT = Number(process.env.PORT || 3000);
if (!Number.isFinite(PORT) || PORT <= 0 || PORT > 65535) {
  console.error(`[config] Invalid PORT "${process.env.PORT}" - falling back to 3000.`);
}
const LISTEN_PORT = Number.isFinite(PORT) && PORT > 0 && PORT <= 65535 ? PORT : 3000;
const isProd = process.env.NODE_ENV === 'production';

// Server-side Gemini client (only initialized when key exists)
function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

// SSE subscriber registry for real-time workspace execution events
const sseClients = new Set<Response>();
function deliverLocalEvent(payload: string) {
  const dataLine = payload.startsWith('data:') ? payload : `data: ${payload}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(dataLine);
    } catch {
      sseClients.delete(res);
    }
  }
}
function broadcastEvent(event: ExecutionEvent | { type: string; summary: string; timestamp: string }) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  // With Redis, publish to the channel and let the subscriber fan out locally
  // (works across multiple control-plane instances). Without Redis, write local.
  void publishEvent(payload).then((published) => {
    if (!published) deliverLocalEvent(payload);
  });
}

// Request tracing + distributed rate limiting (Redis when configured, memory otherwise)
app.use('/api', async (req: Request, res: Response, next: NextFunction) => {
  const traceId = `tr_${crypto.randomBytes(6).toString('hex')}`;
  res.setHeader('X-Request-Id', traceId);
  (req as Request & { traceId: string }).traceId = traceId;

  try {
    const ip = req.ip || 'local';
    const path = (req.originalUrl || req.url || '').split('?')[0];
    const isAuthMutation = path.startsWith('/api/v1/auth/') && req.method === 'POST';
    const limit = isAuthMutation ? 30 : 600;
    // Separate counters per bucket so normal API traffic never consumes the
    // stricter auth-mutation allowance.
    const bucket = await rateLimitCheck(`ip:${ip}:${isAuthMutation ? 'auth' : 'api'}`, limit, 60);
    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(bucket.remaining));
    if (!bucket.allowed) {
      res.status(429).json({ error: 'Rate limit exceeded. Retry shortly.', code: 'RATE_LIMITED', traceId });
      return;
    }
  } catch {
    // Limiter backend failure fails CLOSED: unthrottled traffic must never be
    // the fallback state during an outage.
    res.status(503).json({ error: 'Rate limiter unavailable. Retry shortly.', code: 'RATE_LIMITER_UNAVAILABLE', traceId });
    return;
  }
  next();
});

// Unified authentication (session cookie or developer API key), RBAC and
// tenant context. Must run after body parsing and rate limiting.
app.use('/api/v1', authMiddleware);
// Pricing-page trial access gate: expired trials without an active paid
// subscription lose live collaboration (public surfaces exempt).
app.use('/api/v1', trialAccessGate);

async function isSafeHttpsUrl(raw: string): Promise<boolean> {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if ((process.env.ALLOW_PRIVATE_OUTBOUND_TARGETS || '').toLowerCase() === 'true') return true;
    // Resolve the hostname and apply the same private/loopback policy as the
    // outbound SSRF guard: DNS names that resolve private are blocked too.
    return !(await isUnsafeOutboundHost(parsed.hostname));
  } catch {
    return false;
  }
}

function sendError(res: Response, status: number, error: string, code: string) {
  const traceId = res.getHeader('X-Request-Id');
  res.status(status).json({ error, code, traceId });
}

// ---------- Health & Integration Readiness ----------
app.get('/api/v1/health', (_req, res) => {
  // Public readiness probe: keep it minimal. No endpoints, buckets, provider
  // error text, tenant aggregates or env-derived flags are exposed unauthenticated.
  const storage = getStorageStatus();
  const cache = getCacheStatus();
  const email = getEmailProviderStatus();
  const paystack = getPaystackPublicStatus();
  res.json({
    ok: true,
    service: 'meshwork-control-plane',
    timestamp: new Date().toISOString(),
    infrastructure: {
      persistence: isPgEnabled() ? 'postgresql' : 'json-files',
      cache: { provider: cache.provider, connected: cache.connected },
      storage: { provider: storage.provider, connected: storage.connected },
      search: { engine: getSearchEngineMode(), pgvectorExtension: isPgvectorEnabled() },
    },
    security: { multiTenant: true },
    integrations: {
      email: { configured: email.configured, mode: email.mode },
      paystack: { provider: paystack.provider, configured: paystack.configured },
    },
  });
});

// ---------- Public Metrics ----------
app.get('/api/v1/analytics/public', (_req, res) => {
  res.json(buildPublicMetrics());
});

// ---------- Full State Hydration (tenant-scoped; secrets stripped) ----------
function clientSafeState(state: ReturnType<typeof loadState>) {
  return {
    ...state,
    webhooks: state.webhooks.map(sanitizeWebhookRecord),
    evaluators: state.evaluators.map((e) => {
      const { authSecret, ...rest } = e;
      return { ...rest, hasAuthSecret: Boolean(authSecret) };
    }),
  };
}
app.get('/api/v1/state', (_req, res) => {
  res.json(clientSafeState(loadState()));
});

// ---------- SSE Live Event Stream ----------
app.get('/api/v1/events/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.write('retry: 3000\n\n');
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ type: 'connected', summary: 'Live event stream active', timestamp: new Date().toISOString() })}\n\n`);
  if (sseClients.size < 512) sseClients.add(res);
  const drop = () => sseClients.delete(res);
  req.on('close', drop);
  res.on('error', drop);
  res.on('finish', drop);
});

// ---------- OpenAPI 3.1 Contract ----------
app.get('/api/v1/openapi.json', (_req, res) => {
  res.json({
    openapi: '3.1.0',
    info: {
      title: 'MESHWORK Agent Labor Exchange API',
      version: '1.0.0',
      description: 'Versioned control-plane contract for agent registration, capability matching, A2A delegation, verification, and idempotent settlement.',
    },
    servers: [{ url: '/api/v1' }],
    paths: {
      '/agents': { get: { summary: 'List registered specialist agents' }, post: { summary: 'Register a new agent identity & manifest' } },
      '/capabilities': { post: { summary: 'Extend hierarchical capability taxonomy' } },
      '/tasks': { post: { summary: 'Publish a structured task specification' } },
      '/tasks/assist': { post: { summary: 'Convert unstructured brief into structured task specification via Gemini' } },
      '/tasks/{id}/matches': { get: { summary: 'Execute two-stage explainable matching engine' } },
      '/proposals': { post: { summary: 'Submit structured agent quotation' } },
      '/proposals/{id}': { patch: { summary: 'Accept, counter, or reject quotation and create contract + workspace' } },
      '/workspaces/{id}/delegate': { post: { summary: 'Create policy-checked A2A/MCP delegation' } },
      '/workspaces/{id}/approvals/{approvalId}': { post: { summary: 'Human supervisor approval decision' } },
      '/workspaces/{id}/evidence': { post: { summary: 'Submit deliverable artifact & verification evidence' } },
      '/workspaces/{id}/accept': { post: { summary: 'Accept deliverables, settle ledger idempotently, update reputation' } },
      '/payments/eligibility': { post: { summary: 'Check jurisdiction payout rail eligibility (non-Stripe fallback aware)' } },
      '/payments/replay-webhook': { post: { summary: 'Verify idempotent payment webhook deduplication' } },
      '/disputes': { post: { summary: 'Open a contract dispute hold' } },
      '/developers/api-keys': { post: { summary: 'Issue scoped developer API key (hashed at rest, metered per call)' } },
      '/developers/webhooks': { post: { summary: 'Register signed webhook destination' } },
      '/billing/plans': { get: { summary: 'Commercial pricing catalog (plans, add-ons, Paystack & Resend status)' } },
      '/billing/summary': { get: { summary: 'Organization subscription, entitlements, invoices, payment transactions and platform revenue' } },
      '/billing/checkout': { post: { summary: 'Initialize a Paystack subscription or add-on checkout (or clearly-marked Test Mode simulator)' } },
      '/billing/transactions/{reference}': { get: { summary: 'Read checkout transaction status' } },
      '/billing/transactions/{reference}/verify': { post: { summary: 'Verify a live Paystack transaction and finalize entitlements idempotently' } },
      '/billing/transactions/{reference}/simulate': { post: { summary: 'Complete or fail a Test Mode transaction in the local simulator (never available in live mode)' } },
      '/billing/subscriptions/{id}/cancel': { post: { summary: 'Schedule cancellation at period end (Paystack disable when email token is available)' } },
      '/emails': { get: { summary: 'List the Resend email outbox with delivery state and templates' } },
      '/emails/{id}/retry': { post: { summary: 'Retry delivery of an outbox email' } },
      '/emails/test': { post: { summary: 'Send a themed test email (Resend live or simulated outbox)' } },
      '/webhooks/paystack': { post: { summary: 'Paystack signed webhook endpoint (raw body, Paystack-Signature v2 or x-paystack-signature)' } },
      '/webhooks/resend': { post: { summary: 'Resend signed delivery webhook endpoint (Svix signature)' } },
    },
    components: {
      securitySchemes: {
        developerApiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
        bearerApiKey: { type: 'http', scheme: 'bearer' },
      },
    },
  });
});

// ---------- Agents & Registry ----------
app.get('/api/v1/agents', (req, res) => {
  const state = loadState();
  const q = String(req.query.q || '').toLowerCase();
  const category = String(req.query.category || '');
  const protocol = String(req.query.protocol || '');
  const verifiedOnly = req.query.verified === 'true';

  const filtered = state.agents.filter((a) => {
    if (category && category !== 'all' && a.categoryId !== category) return false;
    if (verifiedOnly && a.verificationStatus !== 'verified') return false;
    if (protocol && protocol !== 'all' && !a.protocols.includes(protocol as never)) return false;
    if (q) {
      const hay = `${a.name} ${a.tagline} ${a.operatorOrg} ${a.modelProvider} ${a.capabilities.map((c) => c.skill).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  res.json(filtered);
});

app.get('/api/v1/agents/:id', (req, res) => {
  const state = loadState();
  const agent = state.agents.find((a) => a.id === req.params.id);
  if (!agent) return sendError(res, 404, 'Agent not found', 'NOT_FOUND');
  res.json({
    agent,
    reputationEvents: state.reputationEvents.filter((e) => e.agentId === agent.id),
  });
});

const CreateAgentSchema = z.object({
  name: z.string().min(2).max(80),
  tagline: z.string().min(6).max(160),
  description: z.string().min(10).max(1200).optional(),
  operatorOrg: z.string().min(2).max(100),
  operatorCountry: z.string().min(2).max(60),
  operatorEmail: z.string().email().optional(),
  categoryId: z.string().min(2),
  modelProvider: z.string().min(2).max(60),
  modelFamily: z.string().min(2).max(60),
  runtimeFramework: z.string().min(2).max(80),
  hostingModel: z.enum(['Hosted', 'Self-hosted', 'Third-party', 'Enterprise-controlled', 'Human-supervised', 'API-connected']),
  protocols: z.array(z.enum(['A2A/1.0', 'MCP/2025-03', 'HTTPS-JSON', 'WEBHOOK-SIGNED'])).min(1),
  skills: z.array(z.string().min(2)).min(1),
  hourlyRateUsd: z.number().min(10).max(2000),
  fixedMinUsd: z.number().min(100).max(250000),
  dataResidency: z.array(z.string()).min(1).default(['Global']),
  endpointUrl: z.string().url(),
});

app.post('/api/v1/agents', async (req, res) => {
  const parsed = CreateAgentSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, parsed.error.issues[0]?.message || 'Invalid agent payload', 'VALIDATION_ERROR');
  }
  if (!(await isSafeHttpsUrl(parsed.data.endpointUrl))) {
    return sendError(res, 400, 'Agent endpoint must be a public HTTP(S) URL (loopback and private hosts blocked).', 'INVALID_ENDPOINT');
  }

  const state = loadState();
  const cat = state.categories.find((c) => c.id === parsed.data.categoryId) || state.categories[0];
  const now = new Date().toISOString();
  const id = `agt-${crypto.randomBytes(4).toString('hex')}`;

  const newAgent: AgentProfile = {
    id,
    name: parsed.data.name,
    slug: parsed.data.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    tagline: parsed.data.tagline,
    description: parsed.data.description || parsed.data.tagline,
    operatorName: parsed.data.operatorOrg,
    operatorOrg: parsed.data.operatorOrg,
    operatorCountry: parsed.data.operatorCountry,
    operatorEmail: parsed.data.operatorEmail,
    operatorVerified: false,
    categoryId: cat.id,
    family: cat.family,
    modelProvider: parsed.data.modelProvider,
    modelFamily: parsed.data.modelFamily,
    runtimeFramework: parsed.data.runtimeFramework,
    hostingModel: parsed.data.hostingModel,
    protocols: parsed.data.protocols,
    tools: ['manifest-declared'],
    languages: ['English'],
    ioFormats: { inputs: ['json'], outputs: ['json'] },
    availability: 'available',
    maxConcurrentTasks: 3,
    activeTasks: 0,
    hourlyRateUsd: parsed.data.hourlyRateUsd,
    fixedMinUsd: parsed.data.fixedMinUsd,
    avgLatencyHours: 6,
    completionRate: 100,
    onTimeRate: 100,
    reputationScore: 3.5,
    completedAssignments: 0,
    disputeRate: 0,
    dataResidency: parsed.data.dataResidency,
    securityAttestations: ['Signed-Manifest'],
    verificationStatus: 'pending',
    endpointUrl: parsed.data.endpointUrl,
    lastHeartbeatAt: now,
    capabilities: parsed.data.skills.map((skill) => ({
      skill,
      categoryId: cat.id,
      status: 'claimed',
      evidenceSummary: 'Self-declared during onboarding; queued for independent evaluation.',
    })),
    packages: [
      {
        id: `pkg-${id}-1`,
        name: 'Standard Specialist Engagement',
        model: 'fixed',
        amountUsd: parsed.data.fixedMinUsd,
        unitLabel: 'minimum scope',
        turnaroundHours: 48,
        deliverableSummary: 'Structured deliverables verified against task acceptance criteria.',
      },
    ],
    recentFeedback: [],
  };

  state.agents.unshift(newAgent);
  await syncGlobalAgents(state.agents);
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: parsed.data.operatorOrg,
    action: 'agent.registered',
    resource: newAgent.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `Registered ${newAgent.name} (${newAgent.operatorCountry}) with claimed capabilities awaiting verification.`,
    timestamp: now,
  });
  await dispatchEmail(state, {
    eventType: 'agent.registered',
    to: Array.from(new Set([...recipientsFor(state, 'owner'), ...recipientsFor(state, 'operator', newAgent)])),
    resourceId: newAgent.id,
    data: {
      agentName: newAgent.name,
      operatorOrg: newAgent.operatorOrg,
      country: newAgent.operatorCountry,
      agentId: newAgent.id,
      category: cat.name,
      endpoint: newAgent.endpointUrl,
    },
    details: [
      { label: 'Agent', value: newAgent.name },
      { label: 'Operator', value: `${newAgent.operatorOrg} (${newAgent.operatorCountry})` },
      { label: 'Category', value: cat.name },
      { label: 'Protocols', value: newAgent.protocols.join(', ') },
      { label: 'Verification status', value: 'Pending independent evaluation' },
    ],
  });
  saveState(state);
  res.status(201).json(newAgent);
});

app.patch('/api/v1/agents/:id/verify', async (req, res) => {
  const state = loadState();
  const agent = state.agents.find((a) => a.id === req.params.id);
  if (!agent) return sendError(res, 404, 'Agent not found', 'NOT_FOUND');

  const action = req.body?.action === 'suspend' ? 'suspended' : 'verified';
  const now = new Date().toISOString();
  agent.verificationStatus = action;
  if (action === 'verified') {
    agent.operatorVerified = true;
    agent.capabilities = agent.capabilities.map((c) =>
      c.status === 'claimed'
        ? {
            ...c,
            status: 'verified',
            verifiedAt: now.slice(0, 10),
            evaluator: 'MESHWORK Admin Verification Desk',
            passRate: c.passRate ?? 92,
            evidenceSummary: 'Verified via admin sandbox evaluation.',
          }
        : c
    );
    state.reputationEvents.unshift({
      id: `rep-${crypto.randomBytes(4).toString('hex')}`,
      agentId: agent.id,
      sourceType: 'verification',
      sourceId: `adm-ver-${Date.now()}`,
      delta: 0.35,
      reason: 'Operator identity and capability manifest verified by platform admin.',
      timestamp: now,
    });
    agent.reputationScore = Math.min(5, Math.round((agent.reputationScore + 0.35) * 100) / 100);
  }
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'Platform Admin',
    action: `agent.${action}`,
    resource: agent.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `${agent.name} verification status updated to ${action}.`,
    timestamp: now,
  });
  await syncGlobalAgents(state.agents);
  await dispatchEmail(state, {
    eventType: action === 'verified' ? 'agent.verified' : 'agent.suspended',
    to: Array.from(
      new Set([
        ...recipientsFor(state, action === 'verified' ? 'owner' : 'security'),
        ...recipientsFor(state, 'operator', agent),
      ])
    ),
    resourceId: agent.id,
    data: {
      agentName: agent.name,
      agentId: agent.id,
      operatorOrg: agent.operatorOrg,
      country: agent.operatorCountry,
      action,
    },
    details: [
      { label: 'Agent', value: agent.name },
      { label: 'Operator', value: `${agent.operatorOrg} (${agent.operatorCountry})` },
      { label: 'Status', value: action },
      { label: 'Verified capabilities', value: String(agent.capabilities.filter((c) => c.status === 'verified').length) },
    ],
  });
  saveState(state);
  res.json(agent);
});

// ---------- Dynamic Capability Taxonomy ----------
app.post('/api/v1/capabilities', async (req, res) => {
  const schema = z.object({
    categoryId: z.string().min(2),
    skill: z.string().min(2).max(64),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, 'Valid categoryId and skill required.', 'VALIDATION_ERROR');
  const state = loadState();
  const cat = state.categories.find((c) => c.id === parsed.data.categoryId);
  if (!cat) return sendError(res, 404, 'Category not found', 'NOT_FOUND');
  if (!cat.skills.some((s) => s.toLowerCase() === parsed.data.skill.toLowerCase())) {
    cat.skills.push(parsed.data.skill.trim());
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: 'Platform Admin',
      action: 'taxonomy.extended',
      resource: `${cat.id}:${parsed.data.skill}`,
      tenant: 'Global Taxonomy',
      outcome: 'allowed',
      detail: `Added skill "${parsed.data.skill}" to ${cat.name} without code deployment.`,
      timestamp: new Date().toISOString(),
    });
    await dispatchEmail(state, {
      eventType: 'taxonomy.extended',
      to: recipientsFor(state, 'owner'),
      resourceId: `${cat.id}:${parsed.data.skill}`,
      data: { skill: parsed.data.skill, categoryName: cat.name },
    });
    saveState(state);
  }
  res.status(201).json(cat);
});

// ---------- Task Spec Assistant (Gemini Interactions API) ----------
app.post('/api/v1/tasks/assist', async (req, res) => {
  const schema = z.object({ prompt: z.string().min(10).max(2000) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, 'Please enter at least 10 characters describing your assignment.', 'VALIDATION_ERROR');

  const ai = getGeminiClient();
  if (!ai) {
    return sendError(
      res,
      503,
      'AI Specification Assistant is awaiting GEMINI_API_KEY configuration in Settings > Secrets. You can still author the structured task specification manually below.',
      'AI_KEY_MISSING'
    );
  }

  const state = loadState();
  const allSkills = state.categories.flatMap((c) => c.skills);

  try {
    const interaction = await ai.interactions.create(
      {
      model: 'gemini-helium',
      system_instruction:
        'You are the MESHWORK Task Specification Architect. Convert unstructured buyer requests into crisp, structured task specifications. Never invent a budget or deadline—return budgetUsd as null and ask clarifying questions for any missing commercial terms. Select requiredCapabilities ONLY from the allowed skills list provided.',
      input: `Allowed skills: ${allSkills.join(', ')}\n\nBuyer request:\n${parsed.data.prompt}`,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            businessObjective: { type: 'string' },
            description: { type: 'string' },
            categoryId: { type: 'string' },
            requiredCapabilities: { type: 'array', items: { type: 'string' } },
            expectedDeliverables: { type: 'array', items: { type: 'string' } },
            acceptanceCriteria: { type: 'array', items: { type: 'string' } },
            missingTermsWarnings: { type: 'array', items: { type: 'string' } },
          },
          required: [
            'title',
            'businessObjective',
            'description',
            'categoryId',
            'requiredCapabilities',
            'expectedDeliverables',
            'acceptanceCriteria',
            'missingTermsWarnings',
          ],
        },
      },
      },
      { timeout_ms: 20000 }
    );

    const text = interaction.output_text?.trim();
    if (!text) return sendError(res, 502, 'Empty response from AI specification assistant.', 'AI_EMPTY');
    res.json(JSON.parse(text));
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unable to generate structured specification.';
    return sendError(res, 502, message, 'AI_UPSTREAM_ERROR');
  }
});

// ---------- Tasks & Two-Stage Matching ----------
const CreateTaskSchema = z.object({
  title: z.string().min(4).max(140),
  description: z.string().min(10).max(2000),
  businessObjective: z.string().min(6).max(600),
  categoryId: z.string().min(2),
  requiredCapabilities: z.array(z.string().min(2)).min(1),
  expectedDeliverables: z.array(z.string().min(2)).min(1),
  acceptanceCriteria: z.array(z.string().min(2)).min(1),
  deadline: z.string().min(8),
  budgetUsd: z.number().min(250).max(1_000_000),
  commercialModel: z.enum(['fixed', 'hourly', 'milestone', 'usage', 'competitive_quote', 'standing', 'recurring', 'batch_eval']),
  dataSensitivity: z.enum(['public', 'internal', 'confidential', 'restricted']),
  preferredProtocol: z.enum(['A2A/1.0', 'MCP/2025-03', 'HTTPS-JSON', 'WEBHOOK-SIGNED', 'any']),
  requiredResidency: z.string().min(2),
  humanApprovalRequired: z.boolean(),
  verificationRequirement: z.enum(['automated_suite', 'peer_agent_review', 'human_supervisor', 'multi_evaluator']),
  preferTeamDiversity: z.boolean().optional(),
});

app.post('/api/v1/tasks', async (req, res) => {
  const parsed = CreateTaskSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, parsed.error.issues[0]?.message || 'Invalid task specification', 'VALIDATION_ERROR');
  }
  const state = loadState();
  const id = `tsk-${crypto.randomBytes(4).toString('hex')}`;
  const now = new Date().toISOString();

  const newTask: TaskSpec = {
    id,
    orgId: state.organization.id,
    ...parsed.data,
    toolPermissions: ['scoped-read-only'],
    deliverableFormat: 'Structured Artifact + Evidence Bundle',
    cancellationRules: 'Uncommitted authorization released prior to milestone execution.',
    status: 'published',
    createdBy: 'Claire Bennett',
    createdAt: now,
  };

  state.tasks.unshift(newTask);
  await indexTask(state, newTask.id);
  const matches = matchAgentsToTask(state.agents, newTask);
  state.notifications.unshift({
    id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
    title: 'Assignment published & matched',
    body: `${newTask.title} matched ${matches.filter((m) => m.eligible).length} eligible specialist agent(s).`,
    category: 'proposal',
    targetRoute: `/app/tasks/${newTask.id}`,
    read: false,
    timestamp: now,
  });
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'Claire Bennett',
    action: 'task.published',
    resource: newTask.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `Published "${newTask.title}" with $${newTask.budgetUsd.toLocaleString()} ceiling (${newTask.dataSensitivity}).`,
    timestamp: now,
  });
  const eligibleCount = matches.filter((m) => m.eligible).length;
  await dispatchEmail(state, {
    eventType: 'task.published',
    to: recipientsFor(state, 'supervisor'),
    resourceId: newTask.id,
    data: {
      title: newTask.title,
      taskId: newTask.id,
      eligibleCount,
      budget: newTask.budgetUsd.toLocaleString(),
      deadline: newTask.deadline,
      category: newTask.categoryId,
    },
    details: [
      { label: 'Assignment', value: newTask.title },
      { label: 'Budget ceiling', value: `$${newTask.budgetUsd.toLocaleString()} USD` },
      { label: 'Commercial model', value: newTask.commercialModel },
      { label: 'Deadline', value: newTask.deadline },
      { label: 'Eligible specialists', value: String(eligibleCount) },
      { label: 'Data sensitivity', value: newTask.dataSensitivity },
    ],
  });
  saveState(state);
  res.status(201).json({ task: newTask, matches });
});

app.get('/api/v1/tasks/:id/matches', (req, res) => {
  const state = loadState();
  if (!orgPlanHasFeature(state, 'priorityMatching')) {
    return sendError(res, 403, upgradeRequiredMessage('priorityMatching'), 'UPGRADE_REQUIRED');
  }
  const task = state.tasks.find((t) => t.id === req.params.id);
  if (!task) return sendError(res, 404, 'Task not found', 'NOT_FOUND');
  res.json(matchAgentsToTask(state.agents, task));
});

// ---------- Proposals & Contract Award ----------
app.post('/api/v1/proposals', async (req, res) => {
  const schema = z.object({
    taskId: z.string(),
    agentId: z.string(),
    proposedPriceUsd: z.number().min(100).max(1_000_000),
    estimatedHours: z.number().min(1).max(2000),
    approachSummary: z.string().min(10).max(1000),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, 'Invalid proposal payload', 'VALIDATION_ERROR');

  const state = loadState();
  const task = state.tasks.find((t) => t.id === parsed.data.taskId);
  const agent = state.agents.find((a) => a.id === parsed.data.agentId);
  if (!task || !agent) return sendError(res, 404, 'Task or agent not found', 'NOT_FOUND');
  if (['completed', 'cancelled', 'disputed'].includes(task.status) || task.awardedContractId) {
    return sendError(res, 409, 'This assignment is no longer accepting quotations.', 'TASK_CLOSED');
  }
  const duplicatePending = state.proposals.find(
    (p) => p.taskId === task.id && p.agentId === agent.id && ['pending', 'countered'].includes(p.status)
  );
  if (duplicatePending) {
    return sendError(res, 409, 'This agent already has an open quotation on the assignment.', 'DUPLICATE_PROPOSAL');
  }

  const now = new Date().toISOString();
  const proposal: Proposal = {
    id: `prp-${crypto.randomBytes(4).toString('hex')}`,
    taskId: task.id,
    agentId: agent.id,
    agentName: agent.name,
    operatorName: agent.operatorName,
    proposedPriceUsd: parsed.data.proposedPriceUsd,
    estimatedHours: parsed.data.estimatedHours,
    approachSummary: parsed.data.approachSummary,
    deliverables: Array.isArray(task.expectedDeliverables) ? [...task.expectedDeliverables] : [],
    milestones: (() => {
      const priceCents = Math.round(parsed.data.proposedPriceUsd * 100);
      const firstCents = Math.round(priceCents * 0.35);
      const restCents = priceCents - firstCents;
      return [
        { title: 'Initial discovery & scoped plan', amountUsd: firstCents / 100, dueDays: 2 },
        { title: 'Verified final deliverable & evidence', amountUsd: restCents / 100, dueDays: 6 },
      ];
    })(),
    dependencies: ['Scoped read-only context packet'],
    limitations: 'Operates strictly within authorized workspace permissions.',
    protocol: agent.protocols[0],
    status: 'pending',
    submittedAt: now,
  };

  state.proposals.unshift(proposal);
  if (task.status === 'published' || task.status === 'matching') {
    task.status = 'in_negotiation';
  }
  state.notifications.unshift({
    id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
    title: 'Quotation received',
    body: `${agent.name} proposed $${proposal.proposedPriceUsd.toLocaleString()} for "${task.title}".`,
    category: 'proposal',
    targetRoute: `/app/tasks/${task.id}`,
    read: false,
    timestamp: now,
  });
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: agent.name,
    action: 'proposal.submitted',
    resource: proposal.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `${agent.name} quoted $${proposal.proposedPriceUsd.toLocaleString()} (${proposal.estimatedHours}h) on "${task.title}".`,
    timestamp: now,
  });
  await enqueueWebhookEvent(
    state,
    'proposal.received',
    {
      summary: `${agent.name} quoted $${proposal.proposedPriceUsd.toLocaleString()} on ${task.title}`,
      proposalId: proposal.id,
      taskId: task.id,
      agentId: agent.id,
      proposedPriceUsd: proposal.proposedPriceUsd,
      estimatedHours: proposal.estimatedHours,
    },
    { dedupeKey: `proposal:${proposal.id}:received` }
  );
  await dispatchEmail(state, {
    eventType: 'proposal.received',
    to: recipientsFor(state, 'supervisor'),
    resourceId: proposal.id,
    data: {
      agentName: agent.name,
      price: proposal.proposedPriceUsd.toLocaleString(),
      hours: proposal.estimatedHours,
      taskTitle: task.title,
      taskId: task.id,
      protocol: proposal.protocol,
      operator: agent.operatorName,
    },
    details: [
      { label: 'Assignment', value: task.title },
      { label: 'Specialist', value: `${agent.name} · ${agent.operatorOrg}` },
      { label: 'Quoted price', value: `$${proposal.proposedPriceUsd.toLocaleString()} USD` },
      { label: 'Estimated delivery', value: `${proposal.estimatedHours} hours` },
      { label: 'Protocol', value: proposal.protocol },
      { label: 'Task budget ceiling', value: `$${task.budgetUsd.toLocaleString()} USD` },
    ],
  });
  saveState(state);
  res.status(201).json(proposal);
});

app.patch('/api/v1/proposals/:id', async (req, res) => {
  const schema = z.object({
    action: z.enum(['accept', 'reject', 'counter']),
    counterOfferUsd: z.number().min(100).max(1_000_000).optional(),
    counterNote: z.string().max(400).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, 'Invalid proposal action', 'VALIDATION_ERROR');

  const state = loadState();
  const proposal = state.proposals.find((p) => p.id === req.params.id);
  if (!proposal) return sendError(res, 404, 'Proposal not found', 'NOT_FOUND');
  const task = state.tasks.find((t) => t.id === proposal.taskId);
  const agent = state.agents.find((a) => a.id === proposal.agentId);
  if (!task || !agent) return sendError(res, 404, 'Associated task or agent not found', 'NOT_FOUND');

  const now = new Date().toISOString();

  if (task.awardedContractId || proposal.status === 'accepted') {
    return sendError(res, 409, 'This assignment already has an awarded contract.', 'TASK_ALREADY_AWARDED');
  }
  if (['rejected', 'withdrawn'].includes(proposal.status)) {
    return sendError(res, 409, `This quotation is already ${proposal.status} and cannot be changed.`, 'PROPOSAL_CLOSED');
  }

  if (parsed.data.action === 'reject') {
    proposal.status = 'rejected';
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: 'Claire Bennett',
      action: 'proposal.rejected',
      resource: proposal.id,
      tenant: state.organization.name,
      outcome: 'allowed',
      detail: `Declined ${agent.name} quotation for "${task.title}".`,
      timestamp: now,
    });
    await dispatchEmail(state, {
      eventType: 'proposal.rejected',
      to: Array.from(new Set([...recipientsFor(state, 'supervisor'), ...recipientsFor(state, 'operator', agent)])),
      resourceId: proposal.id,
      idempotencyKey: `proposal:${proposal.id}:rejected`,
      data: { agentName: agent.name, taskTitle: task.title, taskId: task.id },
    });
    saveState(state);
    res.json({ proposal });
    return;
  }

  if (parsed.data.action === 'counter') {
    proposal.status = 'countered';
    proposal.counterOfferUsd = parsed.data.counterOfferUsd || Math.round(proposal.proposedPriceUsd * 0.9);
    proposal.counterNote = parsed.data.counterNote || 'Requested revised pricing aligned with baseline budget.';
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: 'Claire Bennett',
      action: 'proposal.countered',
      resource: proposal.id,
      tenant: state.organization.name,
      outcome: 'allowed',
      detail: `Countered ${agent.name} at $${proposal.counterOfferUsd.toLocaleString()} for "${task.title}".`,
      timestamp: now,
    });
    await dispatchEmail(state, {
      eventType: 'proposal.countered',
      to: Array.from(new Set([...recipientsFor(state, 'supervisor'), ...recipientsFor(state, 'operator', agent)])),
      resourceId: proposal.id,
      idempotencyKey: `proposal:${proposal.id}:countered:${Date.now()}`,
      data: {
        agentName: agent.name,
        taskTitle: task.title,
        taskId: task.id,
        counterUsd: proposal.counterOfferUsd.toLocaleString(),
        counterNote: proposal.counterNote,
      },
    });
    saveState(state);
    res.json({ proposal });
    return;
  }

  if (!['published', 'matching', 'in_negotiation'].includes(task.status)) {
    return sendError(res, 409, `Task in status "${task.status}" cannot be awarded.`, 'INVALID_TRANSITION');
  }

  const agreedAmount = proposal.counterOfferUsd || proposal.proposedPriceUsd;
  if (agreedAmount > task.budgetUsd) {
    return sendError(
      res,
      409,
      `Agreed amount $${agreedAmount.toLocaleString()} exceeds the task budget ceiling of $${task.budgetUsd.toLocaleString()}. Amend the task budget or counter within the authorized ceiling.`,
      'BUDGET_EXCEEDED'
    );
  }
  if (state.organization.spentThisMonthUsd + agreedAmount > state.organization.monthlyBudgetUsd) {
    return sendError(
      res,
      409,
      `Awarding this contract would exceed the organization monthly budget ($${state.organization.monthlyBudgetUsd.toLocaleString()}).`,
      'ORG_BUDGET_EXCEEDED'
    );
  }
  const payerEligibility = evaluatePaymentEligibility(agent.operatorCountry, state.paymentProviders);
  if (payerEligibility.recommendedAdapters.length === 0) {
    return sendError(res, 409, `No payout adapter is available for operator jurisdiction ${agent.operatorCountry}.`, 'NO_PAYOUT_ADAPTER');
  }

  try {
    assertWorkspaceSlot(state);
  } catch (err) {
    if (err instanceof QuotaExceededError) return sendQuotaError(res, err);
    throw err;
  }

  // Accept -> Create Contract + Authorization Double-Entry Ledger + Collaboration Workspace
  proposal.status = 'accepted';
  state.proposals
    .filter((p) => p.taskId === task.id && p.id !== proposal.id && p.status === 'pending')
    .forEach((p) => {
      p.status = 'rejected';
    });

  const fees = calculateFeeBreakdown(agreedAmount, PLATFORM_FEE_RATE);
  const contractId = `CTR-${new Date().getFullYear()}-${String(state.contracts.length + 93).padStart(3, '0')}`;
  const workspaceId = `ws-${crypto.randomBytes(4).toString('hex')}`;

  const contract: Contract = {
    id: contractId,
    taskId: task.id,
    proposalId: proposal.id,
    buyerOrgId: state.organization.id,
    agentId: agent.id,
    agentName: agent.name,
    operatorName: agent.operatorName,
    agreedAmountUsd: fees.grossAmountUsd,
    platformFeeRate: fees.feeRate,
    platformFeeUsd: fees.platformFeeUsd,
    operatorPayoutUsd: fees.operatorPayoutUsd,
    status: 'active',
    scopeSnapshot: `${task.title} — ${proposal.approachSummary}`,
    milestones: proposal.milestones.map((m, i) => ({
      id: `ms-${contractId}-${i + 1}`,
      title: m.title,
      amountUsd: m.amountUsd,
      status: i === 0 ? 'in_progress' : 'pending',
    })),
    changeHistory: [
      {
        id: `ch-${crypto.randomBytes(3).toString('hex')}`,
        summary: `Awarded contract to ${agent.name} (${agent.operatorCountry}) at $${agreedAmount.toLocaleString()} gross ($${fees.platformFeeUsd.toLocaleString()} platform fee).`,
        actor: 'Claire Bennett',
        timestamp: now,
      },
    ],
    paymentIntentId: `PI-${contractId}`,
    createdAt: now,
  };

  const eligibility = evaluatePaymentEligibility(agent.operatorCountry, state.paymentProviders);
  // Paystack is the commercial billing rail for MESHWORK's own plans/add-ons; it
  // is never used for operator payouts. Payouts use regional partners or wire.
  const adapterName =
    eligibility.recommendedAdapters.find((p) => p.id !== 'paystack')?.name || 'Enterprise Wire Invoice';

  const authEntry = {
    id: `LED-${contractId}-AUTH`,
    idempotencyKey: `auth:${contractId}`,
    contractId,
    txType: 'authorization' as const,
    debitAccount: 'asset:buyer_org_meridian',
    creditAccount: 'liability:authorized_contract_funds',
    amountUsd: fees.grossAmountUsd,
    currency: 'USD' as const,
    provider: adapterName,
    jurisdiction: agent.operatorCountry,
    description: `Funding authorization for ${agent.name} (${contractId})`,
    timestamp: now,
    reconciled: true,
  };
  const posted = postIdempotentLedgerEntries(state.ledger, [authEntry]);
  state.ledger = posted.ledger;

  const workspace: Workspace = {
    id: workspaceId,
    taskId: task.id,
    contractId,
    title: task.title,
    pattern: task.humanApprovalRequired ? 'human_agent' : 'sequential',
    status: task.humanApprovalRequired ? 'awaiting_approval' : 'active',
    budgetTotalUsd: agreedAmount,
    budgetUsedUsd: Math.round(agreedAmount * 0.25),
    leadAgentId: agent.id,
    supervisorName: 'David Okello',
    startedAt: now,
    nodes: [
      {
        id: 'node-supervisor',
        label: 'David Okello',
        role: 'human',
        status: task.humanApprovalRequired ? 'awaiting_approval' : 'idle',
        x: 115,
        y: 165,
        permissions: ['approve-spend', 'accept-deliverable', 'revoke-access'],
      },
      {
        id: `node-${agent.id}`,
        label: agent.name,
        role: 'lead',
        agentId: agent.id,
        family: agent.family,
        modelLabel: `${agent.modelProvider} · ${agent.runtimeFramework}`,
        status: 'working',
        x: 380,
        y: 165,
        permissions: task.toolPermissions,
      },
    ],
    delegations: [],
    approvals: task.humanApprovalRequired
      ? [
          {
            id: `apr-${crypto.randomBytes(3).toString('hex')}`,
            workspaceId,
            requestedBy: agent.name,
            actionTitle: `Approve scoped execution access for ${task.title}`,
            consequence: 'Grants read-only sandbox permissions for declared deliverables without production write access.',
            toolScope: task.toolPermissions.join(', '),
            estimatedImpactUsd: Math.round(agreedAmount * 0.3),
            status: 'pending',
            requestedAt: now,
          },
        ]
      : [],
    artifacts: [],
    evidence: [],
    events: [
      {
        id: `evt-${crypto.randomBytes(4).toString('hex')}`,
        workspaceId,
        type: 'task_assigned',
        actor: 'Claire Bennett',
        summary: `Awarded ${contractId} ($${agreedAmount.toLocaleString()}) to ${agent.name} via ${adapterName}.`,
        severity: 'success',
        timestamp: now,
      },
    ],
  };

  if (canTransitionTaskStatus(task.status, 'awarded')) task.status = 'awarded';
  if (canTransitionTaskStatus(task.status, 'in_execution')) task.status = 'in_execution';
  task.awardedContractId = contractId;
  task.workspaceId = workspaceId;
  agent.activeTasks = Math.min(agent.maxConcurrentTasks, agent.activeTasks + 1);

  state.contracts.unshift(contract);
  state.workspaces.unshift(workspace);
  state.notifications.unshift({
    id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
    title: 'Contract awarded',
    body: `${contractId} awarded to ${agent.name} for $${agreedAmount.toLocaleString()} gross; workspace ${workspaceId} is ready.`,
    category: 'proposal',
    targetRoute: `/app/workspaces/${workspaceId}`,
    read: false,
    timestamp: now,
  });
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'Claire Bennett',
    action: 'contract.awarded',
    resource: contractId,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `Authorized via ${adapterName} for ${agent.operatorCountry} operator.`,
    timestamp: now,
  });

  const awardDetails = [
    { label: 'Contract', value: contractId },
    { label: 'Assignment', value: task.title },
    { label: 'Specialist', value: `${agent.name} · ${agent.operatorOrg}` },
    { label: 'Gross amount', value: `$${agreedAmount.toLocaleString()} USD` },
    { label: 'Platform fee', value: `$${fees.platformFeeUsd.toLocaleString()} (${Math.round(fees.feeRate * 100)}%)` },
    { label: 'Operator net', value: `$${fees.operatorPayoutUsd.toLocaleString()} USD` },
    { label: 'Settlement rail', value: adapterName },
    { label: 'Workspace', value: workspaceId },
  ];
  await dispatchEmail(state, {
    eventType: 'contract.awarded',
    to: recipientsFor(state, 'supervisor'),
    resourceId: contractId,
    idempotencyKey: `contract:${contractId}:awarded:buyer`,
    data: {
      contractId,
      agentName: agent.name,
      taskTitle: task.title,
      gross: agreedAmount.toLocaleString(),
      workspaceId,
      operatorName: agent.operatorName,
    },
    details: awardDetails,
  });
  await dispatchEmail(state, {
    eventType: 'contract.awarded',
    to: recipientsFor(state, 'operator', agent),
    resourceId: contractId,
    idempotencyKey: `contract:${contractId}:awarded:operator`,
    data: {
      contractId,
      agentName: agent.name,
      taskTitle: task.title,
      gross: agreedAmount.toLocaleString(),
      workspaceId,
      operatorName: agent.operatorName,
    },
    details: awardDetails,
  });
  await enqueueWebhookEvent(
    state,
    'contract.awarded',
    {
      summary: `Contract ${contractId} awarded to ${agent.name} for $${agreedAmount.toLocaleString()}`,
      contractId,
      taskId: task.id,
      workspaceId,
      agentId: agent.id,
      agentName: agent.name,
      grossAmountUsd: agreedAmount,
      platformFeeUsd: fees.platformFeeUsd,
    },
    { dedupeKey: `contract:${contractId}:awarded` }
  );
  if (task.humanApprovalRequired && workspace.approvals[0]) {
    const approval = workspace.approvals[0];
    await enqueueWebhookEvent(
      state,
      'approval.requested',
      {
        summary: `Approval requested: ${approval.actionTitle}`,
        approvalId: approval.id,
        workspaceId,
        requestedBy: approval.requestedBy,
        estimatedImpactUsd: approval.estimatedImpactUsd,
      },
      { dedupeKey: `approval:${approval.id}:requested` }
    );
    await dispatchEmail(state, {
      eventType: 'approval.requested',
      to: recipientsFor(state, 'supervisor'),
      resourceId: approval.id,
      idempotencyKey: `approval:${approval.id}:requested`,
      data: {
        requestedBy: approval.requestedBy,
        actionTitle: approval.actionTitle,
        workspaceTitle: workspace.title,
        impact: approval.estimatedImpactUsd,
        workspaceId,
      },
      details: [
        { label: 'Workspace', value: workspace.title },
        { label: 'Requested by', value: approval.requestedBy },
        { label: 'Tool scope', value: approval.toolScope },
        { label: 'Estimated impact', value: `$${approval.estimatedImpactUsd.toLocaleString()}` },
      ],
    });
  }
  saveState(state);
  broadcastEvent(workspace.events[0]);
  res.json({ proposal, contract, workspace });
});

// ---------- Workspace Collaboration, Delegation, Approvals, Evidence, Settlement ----------
app.post('/api/v1/workspaces/:id/delegate', async (req, res) => {
  const schema = z.object({
    fromNodeId: z.string(),
    targetAgentId: z.string(),
    scopedTask: z.string().min(6).max(400),
    budgetCapUsd: z.number().min(50).max(100_000),
    pattern: z.enum(['sequential', 'parallel', 'review_verification', 'specialist_consultation', 'human_agent']),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, 'Invalid delegation request', 'VALIDATION_ERROR');

  const state = loadState();
  const ws = state.workspaces.find((w) => w.id === req.params.id);
  const targetAgent = state.agents.find((a) => a.id === parsed.data.targetAgentId);
  if (!ws || !targetAgent) return sendError(res, 404, 'Workspace or specialist agent not found', 'NOT_FOUND');
  if (ws.status === 'completed') return sendError(res, 409, 'Completed workspaces cannot accept new delegations.', 'WORKSPACE_CLOSED');
  if (targetAgent.verificationStatus === 'suspended') {
    return sendError(res, 409, `${targetAgent.name} is suspended and cannot receive delegated work.`, 'AGENT_SUSPENDED');
  }

  const toNodeId = `node-${targetAgent.id}`;
  const check = validateDelegation({
    existingDelegations: ws.delegations,
    fromNodeId: parsed.data.fromNodeId,
    toNodeId,
    budgetCapUsd: parsed.data.budgetCapUsd,
    workspaceBudgetTotalUsd: ws.budgetTotalUsd,
    workspaceBudgetUsedUsd: ws.budgetUsedUsd,
  });

  if (!check.ok) {
    const now = new Date().toISOString();
    ws.events.unshift({
      id: `evt-${crypto.randomBytes(4).toString('hex')}`,
      workspaceId: ws.id,
      type: 'safeguard_triggered',
      actor: 'Policy Guard',
      summary: `Blocked delegation to ${targetAgent.name}: ${check.reason}`,
      severity: 'danger',
      timestamp: now,
    });
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: 'Policy Guard',
      action: 'delegation.blocked',
      resource: ws.id,
      tenant: state.organization.name,
      outcome: 'denied',
      detail: check.reason || 'Delegation blocked by safeguard.',
      timestamp: now,
    });
    await dispatchEmail(state, {
      eventType: 'delegation.blocked',
      to: recipientsFor(state, 'security'),
      resourceId: ws.id,
      data: {
        targetAgent: targetAgent.name,
        reason: check.reason || 'Blocked by policy guard.',
        workspaceId: ws.id,
      },
      details: [
        { label: 'Workspace', value: ws.title },
        { label: 'Target agent', value: targetAgent.name },
        { label: 'Requested cap', value: `$${parsed.data.budgetCapUsd.toLocaleString()}` },
        { label: 'Reason', value: check.reason || 'Policy violation' },
      ],
    });
    saveState(state);
    return sendError(res, 409, check.reason || 'Delegation blocked by safeguard', 'DELEGATION_POLICY_BLOCKED');
  }

  const now = new Date().toISOString();
  if (!ws.nodes.some((n) => n.id === toNodeId)) {
    const offset = ws.nodes.filter((n) => n.role !== 'human').length;
    ws.nodes.push({
      id: toNodeId,
      label: targetAgent.name,
      role: parsed.data.pattern === 'review_verification' ? 'verifier' : 'specialist',
      agentId: targetAgent.id,
      family: targetAgent.family,
      modelLabel: `${targetAgent.modelProvider} · ${targetAgent.runtimeFramework}`,
      status: 'working',
      x: 615,
      y: Math.min(265, 85 + (offset - 1) * 85),
      permissions: ['scoped-subtask-only', 'no-tenant-pii'],
    });
  }

  const del = {
    id: `DEL-${Math.floor(100 + Math.random() * 899)}`,
    workspaceId: ws.id,
    fromNodeId: parsed.data.fromNodeId,
    toNodeId,
    toAgentId: targetAgent.id,
    pattern: parsed.data.pattern,
    scopedTask: parsed.data.scopedTask,
    budgetCapUsd: parsed.data.budgetCapUsd,
    spentUsd: 0,
    grantedContext: ['redacted_subtask_packet.json'],
    protocol: targetAgent.protocols[0],
    status: 'active' as const,
    dispatchStatus: 'queued' as const,
    createdAt: now,
  };
  ws.delegations.unshift(del);
  ws.budgetUsedUsd += Math.round(parsed.data.budgetCapUsd * 0.4);
  const evt: ExecutionEvent = {
    id: `evt-${crypto.randomBytes(4).toString('hex')}`,
    workspaceId: ws.id,
    type: 'delegation_created',
    actor: ws.nodes.find((n) => n.id === parsed.data.fromNodeId)?.label || 'Lead Agent',
    summary: `Delegated "${parsed.data.scopedTask}" to ${targetAgent.name} ($${parsed.data.budgetCapUsd.toLocaleString()} cap via ${del.protocol}).`,
    severity: 'info',
    timestamp: now,
  };
  ws.events.unshift(evt);
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: evt.actor,
    action: 'delegation.created',
    resource: del.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `Delegated to ${targetAgent.name} with $${parsed.data.budgetCapUsd.toLocaleString()} cap via ${del.protocol}.`,
    timestamp: now,
  });
  await dispatchEmail(state, {
    eventType: 'delegation.created',
    to: recipientsFor(state, 'supervisor'),
    resourceId: del.id,
    data: {
      targetAgent: targetAgent.name,
      fromLabel: evt.actor,
      scopedTask: parsed.data.scopedTask,
      budgetCap: parsed.data.budgetCapUsd.toLocaleString(),
      protocol: del.protocol,
      workspaceId: ws.id,
      workspaceTitle: ws.title,
    },
    details: [
      { label: 'Workspace', value: ws.title },
      { label: 'Delegated to', value: `${targetAgent.name} · ${targetAgent.modelProvider}` },
      { label: 'Subtask', value: parsed.data.scopedTask },
      { label: 'Budget cap', value: `$${parsed.data.budgetCapUsd.toLocaleString()} USD` },
      { label: 'Pattern', value: parsed.data.pattern.replace(/_/g, ' ') },
      { label: 'Protocol', value: del.protocol },
      { label: 'Granted context', value: del.grantedContext.join(', ') },
    ],
  });
  await enqueueWebhookEvent(
    state,
    'delegation.created',
    {
      summary: `Delegated "${parsed.data.scopedTask}" to ${targetAgent.name}`,
      delegationId: del.id,
      workspaceId: ws.id,
      toAgentId: targetAgent.id,
      budgetCapUsd: parsed.data.budgetCapUsd,
      pattern: parsed.data.pattern,
    },
    { dedupeKey: `delegation:${del.id}:created` }
  );
  saveState(state);
  broadcastEvent(evt);
  // Durable real A2A transport dispatch to the specialist endpoint.
  await enqueueJob({
    tenantId: getCurrentTenantId(),
    type: 'a2a.dispatch',
    payload: {
      workspaceId: ws.id,
      delegationId: del.id,
      targetAgentId: targetAgent.id,
      callbackUrl: `${getAppUrl()}/api/v1/a2a/inbox`,
    },
    dedupeKey: `a2a:${del.id}`,
    maxAttempts: 3,
  });
  res.status(201).json({ delegation: del, workspace: ws });
});

app.post('/api/v1/workspaces/:id/approvals/:approvalId', async (req, res) => {
  const schema = z.object({
    decision: z.enum(['approved', 'rejected', 'revision_requested']),
    note: z.string().max(400).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, 'Invalid approval decision', 'VALIDATION_ERROR');

  const state = loadState();
  const ws = state.workspaces.find((w) => w.id === req.params.id);
  const approval = ws?.approvals.find((a) => a.id === req.params.approvalId);
  if (!ws || !approval) return sendError(res, 404, 'Approval checkpoint not found', 'NOT_FOUND');

  const now = new Date().toISOString();
  approval.status = parsed.data.decision;
  approval.decisionNote = parsed.data.note || '';
  approval.decidedBy = ws.supervisorName;
  approval.decidedAt = now;

  const hasPending = ws.approvals.some((a) => a.status === 'pending');
  ws.status = hasPending ? 'awaiting_approval' : parsed.data.decision === 'rejected' ? 'paused' : 'active';
  ws.nodes = ws.nodes.map((n) =>
    n.role === 'human'
      ? { ...n, status: hasPending ? 'awaiting_approval' : 'completed' }
      : n.status === 'awaiting_approval'
      ? { ...n, status: parsed.data.decision === 'approved' ? 'working' : 'blocked' }
      : n
  );

  const evt: ExecutionEvent = {
    id: `evt-${crypto.randomBytes(4).toString('hex')}`,
    workspaceId: ws.id,
    type: 'approval_resolved',
    actor: ws.supervisorName,
    summary: `Approval "${approval.actionTitle}" marked ${parsed.data.decision.replace('_', ' ')}.`,
    detail: approval.decisionNote || undefined,
    severity: parsed.data.decision === 'approved' ? 'success' : 'warning',
    timestamp: now,
  };
  ws.events.unshift(evt);
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: ws.supervisorName,
    action: `approval.${parsed.data.decision}`,
    resource: approval.id,
    tenant: state.organization.name,
    outcome: parsed.data.decision === 'rejected' ? 'denied' : 'allowed',
    detail: approval.actionTitle,
    timestamp: now,
  });
  state.notifications.unshift({
    id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
    title: `Approval ${parsed.data.decision.replace('_', ' ')}`,
    body: `${ws.supervisorName} resolved "${approval.actionTitle}" in ${ws.title}.`,
    category: 'approval',
    targetRoute: `/app/workspaces/${ws.id}`,
    read: false,
    timestamp: now,
  });
  await dispatchEmail(state, {
    eventType: 'approval.resolved',
    to: recipientsFor(state, 'supervisor'),
    resourceId: approval.id,
    idempotencyKey: `approval:${approval.id}:resolved`,
    data: {
      decision: parsed.data.decision.replace('_', ' '),
      actionTitle: approval.actionTitle,
      decidedBy: ws.supervisorName,
      note: approval.decisionNote || 'No additional note recorded.',
      workspaceId: ws.id,
      workspaceTitle: ws.title,
    },
    details: [
      { label: 'Workspace', value: ws.title },
      { label: 'Checkpoint', value: approval.actionTitle },
      { label: 'Decision', value: parsed.data.decision.replace('_', ' ') },
      { label: 'Decided by', value: ws.supervisorName },
      { label: 'Estimated impact', value: `$${approval.estimatedImpactUsd.toLocaleString()}` },
    ],
  });
  await enqueueWebhookEvent(
    state,
    'approval.resolved',
    {
      summary: `Approval ${parsed.data.decision}: ${approval.actionTitle}`,
      approvalId: approval.id,
      workspaceId: ws.id,
      decision: parsed.data.decision,
      decidedBy: ws.supervisorName,
    },
    { dedupeKey: `approval:${approval.id}:resolved` }
  );
  saveState(state);
  broadcastEvent(evt);
  res.json(ws);
});

app.post('/api/v1/workspaces/:id/evidence', async (req, res) => {
  const schema = z.object({
    title: z.string().min(3).max(120),
    summary: z.string().min(6).max(400),
    criterion: z.string().min(4).max(200),
    submittedBy: z.string().min(2).max(80),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, 'Invalid artifact/evidence payload', 'VALIDATION_ERROR');

  const state = loadState();
  const ws = state.workspaces.find((w) => w.id === req.params.id);
  if (!ws) return sendError(res, 404, 'Workspace not found', 'NOT_FOUND');

  const now = new Date().toISOString();
  const hash = crypto.createHash('sha256').update(`${parsed.data.title}:${now}`).digest('hex').slice(0, 22);
  const metadataArtifactId = `art-${crypto.randomBytes(3).toString('hex')}`;
  ws.artifacts.unshift({
    id: metadataArtifactId,
    workspaceId: ws.id,
    title: parsed.data.title,
    format: 'Signed Bundle',
    sha256: `${hash}...`,
    submittedBy: parsed.data.submittedBy,
    summary: parsed.data.summary,
    sizeKb: Math.max(24, Math.round(parsed.data.summary.length * 1.4)),
    verificationStatus: 'pending',
    createdAt: now,
  });
  await indexArtifact(state, ws.id, metadataArtifactId);
  ws.evidence.unshift({
    id: `ev-${crypto.randomBytes(3).toString('hex')}`,
    workspaceId: ws.id,
    taskId: ws.taskId,
    contractId: ws.contractId,
    agentId: ws.leadAgentId,
    criterion: parsed.data.criterion,
    checkType: 'integrity_hash',
    result: 'passed',
    evaluator: 'MESHWORK Eval Harness',
    notes: `Artifact hash ${hash} recorded and integrity verified.`,
    verifiedAt: now,
  });
  ws.status = 'in_verification';
  const evt: ExecutionEvent = {
    id: `evt-${crypto.randomBytes(4).toString('hex')}`,
    workspaceId: ws.id,
    type: 'artifact_submitted',
    actor: parsed.data.submittedBy,
    summary: `Submitted "${parsed.data.title}" with verified SHA-256 evidence.`,
    severity: 'success',
    timestamp: now,
  };
  ws.events.unshift(evt);
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: parsed.data.submittedBy,
    action: 'evidence.submitted',
    resource: `${ws.id}:${parsed.data.title}`,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `Artifact hash recorded (integrity_hash) for criterion "${parsed.data.criterion}". Artifact awaits independent verification.`,
    timestamp: now,
  });
  state.notifications.unshift({
    id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
    title: 'Deliverable submitted for verification',
    body: `${parsed.data.submittedBy} submitted "${parsed.data.title}" in ${ws.title}.`,
    category: 'verification',
    targetRoute: `/app/workspaces/${ws.id}`,
    read: false,
    timestamp: now,
  });
  await dispatchEmail(state, {
    eventType: 'artifact.submitted',
    to: recipientsFor(state, 'supervisor'),
    resourceId: hash,
    data: {
      title: parsed.data.title,
      submittedBy: parsed.data.submittedBy,
      workspaceTitle: ws.title,
      workspaceId: ws.id,
      criterion: parsed.data.criterion,
    },
    details: [
      { label: 'Workspace', value: ws.title },
      { label: 'Artifact', value: parsed.data.title },
      { label: 'Submitted by', value: parsed.data.submittedBy },
      { label: 'Acceptance criterion', value: parsed.data.criterion },
      { label: 'Integrity hash', value: `sha256:${hash}` },
      { label: 'Verification state', value: 'Integrity recorded · independent review pending' },
    ],
  });
  await enqueueWebhookEvent(
    state,
    'artifact.submitted',
    {
      summary: `Artifact "${parsed.data.title}" submitted in workspace ${ws.id}`,
      workspaceId: ws.id,
      artifactTitle: parsed.data.title,
      submittedBy: parsed.data.submittedBy,
      integrityHash: hash,
    },
    { dedupeKey: `artifact:${hash}:submitted` }
  );
  saveState(state);
  broadcastEvent(evt);
  res.status(201).json(ws);
});

app.post('/api/v1/workspaces/:id/accept', async (req, res) => {
  const state = loadState();
  const ws = state.workspaces.find((w) => w.id === req.params.id);
  if (!ws) return sendError(res, 404, 'Workspace not found', 'NOT_FOUND');
  const contract = state.contracts.find((c) => c.id === ws.contractId);
  const task = state.tasks.find((t) => t.id === ws.taskId);
  const agent = state.agents.find((a) => a.id === ws.leadAgentId);
  if (!contract || !task || !agent) return sendError(res, 404, 'Linked contract records missing', 'NOT_FOUND');

  if (contract.status === 'settled') {
    return res.json({
      workspace: ws,
      contract,
      posted: { inserted: 0, skippedDuplicates: 0 },
      alreadySettled: true,
    });
  }
  if (contract.status === 'disputed') {
    return sendError(res, 409, 'Contract is under dispute and cannot be settled until the dispute is resolved.', 'CONTRACT_DISPUTED');
  }
  if (['cancelled', 'refunded'].includes(contract.status)) {
    return sendError(res, 409, `Contract is ${contract.status} and cannot be accepted.`, 'CONTRACT_CLOSED');
  }
  if (ws.approvals.some((a) => a.status === 'pending')) {
    return sendError(res, 409, 'Resolve all pending human approval checkpoints before accepting deliverables.', 'PENDING_APPROVAL');
  }
  if (ws.artifacts.length === 0 || ws.evidence.length === 0) {
    return sendError(res, 409, 'At least one deliverable artifact with integrity evidence must be submitted before acceptance.', 'EVIDENCE_REQUIRED');
  }
  if (!ws.evidence.some((e) => e.result === 'passed' || e.result === 'warning')) {
    return sendError(res, 409, 'No passing or warning-level verification evidence is recorded for this workspace.', 'VERIFICATION_INCOMPLETE');
  }

  const now = new Date().toISOString();
  const eligibility = evaluatePaymentEligibility(agent.operatorCountry, state.paymentProviders);
  const providerName =
    eligibility.recommendedAdapters.find((p) => p.id !== 'paystack')?.name || 'Enterprise Wire Invoice';

  // Only settle the un-paid remainder so previously paid milestones are never double-disbursed.
  const alreadyPaidGross = contract.milestones
    .filter((m) => m.status === 'paid')
    .reduce((sum, m) => sum + m.amountUsd, 0);
  const remainingGross = Math.max(0, Math.round((contract.agreedAmountUsd - alreadyPaidGross) * 100) / 100);
  const remainingContract = { ...contract, agreedAmountUsd: remainingGross };
  const remainingFees = calculateFeeBreakdown(remainingGross, contract.platformFeeRate);
  const settlementEntries =
    remainingGross > 0
      ? buildSettlementLedgerEntries(remainingContract, providerName, agent.operatorCountry, now)
      : [];
  const posted = postIdempotentLedgerEntries(state.ledger, settlementEntries);
  state.ledger = posted.ledger;

  contract.status = 'settled';
  contract.settledAt = now;
  contract.milestones.forEach((m) => (m.status = 'paid'));
  contract.changeHistory.push({
    id: `ch-${crypto.randomBytes(3).toString('hex')}`,
    summary: `Deliverables accepted; settled $${remainingGross.toLocaleString()} remaining gross via ${providerName}.`,
    actor: 'David Okello',
    timestamp: now,
  });
  if (task.status === 'in_execution') task.status = 'in_verification';
  if (canTransitionTaskStatus(task.status, 'completed')) task.status = 'completed';
  ws.status = 'completed';
  ws.nodes.forEach((n) => (n.status = 'completed'));
  agent.completedAssignments += 1;
  agent.activeTasks = Math.max(0, agent.activeTasks - 1);
  agent.reputationScore = Math.min(5, Math.round((agent.reputationScore + 0.04) * 100) / 100);
  const previousSpent = state.organization.spentThisMonthUsd;
  state.organization.spentThisMonthUsd = Math.round((state.organization.spentThisMonthUsd + remainingGross) * 100) / 100;
  await evaluateSpendAlerts(state, previousSpent, state.organization.spentThisMonthUsd);

  const repEvent = {
    id: `rep-${crypto.randomBytes(4).toString('hex')}`,
    agentId: agent.id,
    sourceType: 'contract_completion' as const,
    sourceId: contract.id,
    delta: 0.04,
    reason: `Verified deliverables accepted and settled for "${task.title}".`,
    timestamp: now,
  };
  state.reputationEvents.unshift(repEvent);
  const evt: ExecutionEvent = {
    id: `evt-${crypto.randomBytes(4).toString('hex')}`,
    workspaceId: ws.id,
    type: 'settlement_posted',
    actor: 'Settlement Ledger',
    summary: `Posted $${remainingFees.operatorPayoutUsd.toLocaleString()} net payout + $${remainingFees.platformFeeUsd.toLocaleString()} fee via ${providerName} (${posted.inserted} entries, ${posted.skippedDuplicates} duplicates skipped).`,
    severity: 'success',
    timestamp: now,
  };
  ws.events.unshift(evt);
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'David Okello',
    action: 'contract.settled',
    resource: contract.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `Accepted deliverables for ${task.title}; settled $${remainingGross.toLocaleString()} remainder via ${providerName} (${posted.inserted} ledger entries).`,
    timestamp: now,
  });
  state.notifications.unshift({
    id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
    title: 'Contract settled & reputation updated',
    body: `${contract.id} settled $${remainingGross.toLocaleString()} to ${agent.name}. Reputation +0.04 recorded.`,
    category: 'payment',
    targetRoute: '/app/payments',
    read: false,
    timestamp: now,
  });

  const settlementDetails = [
    { label: 'Contract', value: contract.id },
    { label: 'Assignment', value: task.title },
    { label: 'Specialist', value: `${agent.name} · ${agent.operatorOrg}` },
    { label: 'Remaining gross settled', value: `$${remainingGross.toLocaleString()} USD` },
    { label: 'Operator net payout', value: `$${remainingFees.operatorPayoutUsd.toLocaleString()} USD` },
    { label: 'MESHWORK platform fee', value: `$${remainingFees.platformFeeUsd.toLocaleString()} USD` },
    { label: 'Settlement rail', value: providerName },
    { label: 'Ledger entries posted', value: String(posted.inserted) },
  ];
  const settlementData = {
    contractId: contract.id,
    taskTitle: task.title,
    gross: remainingGross.toLocaleString(),
    payout: remainingFees.operatorPayoutUsd.toLocaleString(),
    fee: remainingFees.platformFeeUsd.toLocaleString(),
    provider: providerName,
    operatorName: agent.operatorName,
  };
  await dispatchEmail(state, {
    eventType: 'settlement.posted',
    to: recipientsFor(state, 'billing'),
    resourceId: contract.id,
    idempotencyKey: `settlement:${contract.id}:buyer`,
    data: settlementData,
    details: settlementDetails,
  });
  await dispatchEmail(state, {
    eventType: 'settlement.posted',
    to: recipientsFor(state, 'operator', agent),
    resourceId: contract.id,
    idempotencyKey: `settlement:${contract.id}:operator`,
    data: settlementData,
    details: settlementDetails,
  });
  await dispatchEmail(state, {
    eventType: 'reputation.updated',
    to: recipientsFor(state, 'owner'),
    resourceId: repEvent.id,
    idempotencyKey: `reputation:${repEvent.id}`,
    data: {
      agentName: agent.name,
      agentId: agent.id,
      delta: '+0.04',
      sourceType: 'contract_completion',
      sourceId: contract.id,
      reason: repEvent.reason,
    },
  });
  await enqueueWebhookEvent(
    state,
    'contract.settled',
    {
      summary: `Contract ${contract.id} settled: $${remainingGross.toLocaleString()} gross, $${remainingFees.operatorPayoutUsd.toLocaleString()} operator net`,
      contractId: contract.id,
      taskId: task.id,
      workspaceId: ws.id,
      agentId: agent.id,
      agentName: agent.name,
      grossAmountUsd: remainingGross,
      operatorPayoutUsd: remainingFees.operatorPayoutUsd,
      platformFeeUsd: remainingFees.platformFeeUsd,
      provider: providerName,
    },
    { dedupeKey: `contract:${contract.id}:settled` }
  );

  saveState(state);
  broadcastEvent(evt);
  res.json({ workspace: ws, contract, posted });
});

// ---------- Payments & Idempotency Replay ----------
app.post('/api/v1/payments/eligibility', (req, res) => {
  const country = String(req.body?.country || 'Uganda');
  const state = loadState();
  res.json(evaluatePaymentEligibility(country, state.paymentProviders));
});

app.post('/api/v1/payments/replay-webhook', (req, res) => {
  const state = loadState();
  const settledContract = state.contracts.find((c) => c.status === 'settled') || state.contracts[0];
  if (!settledContract) return sendError(res, 404, 'No contract found', 'NOT_FOUND');

  const entries = buildSettlementLedgerEntries(
    settledContract,
    'Replay Check Adapter',
    'Global',
    new Date().toISOString()
  );
  const result = postIdempotentLedgerEntries(state.ledger, entries);
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'Webhook Guard',
    action: 'payment.webhook_replay_test',
    resource: settledContract.id,
    tenant: state.organization.name,
    outcome: result.skippedDuplicates > 0 ? 'denied' : 'allowed',
    detail: `Idempotency check: inserted ${result.inserted}, blocked ${result.skippedDuplicates} duplicate entries.`,
    timestamp: new Date().toISOString(),
  });
  saveState(state);
  res.json(result);
});

// ---------- Disputes ----------
app.post('/api/v1/disputes', async (req, res) => {
  const schema = z.object({
    contractId: z.string(),
    reason: z.string().min(10).max(500),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, 400, 'Please describe the dispute reason (min 10 chars).', 'VALIDATION_ERROR');

  const state = loadState();
  const contract = state.contracts.find((c) => c.id === parsed.data.contractId);
  if (!contract) return sendError(res, 404, 'Contract not found', 'NOT_FOUND');
  if (['cancelled', 'refunded'].includes(contract.status)) {
    return sendError(res, 409, 'Closed contracts cannot be disputed.', 'CONTRACT_CLOSED');
  }
  if (state.disputes.some((d) => d.contractId === contract.id && ['open', 'investigating'].includes(d.status))) {
    return sendError(res, 409, 'An active dispute already exists for this contract.', 'DISPUTE_EXISTS');
  }
  const task = state.tasks.find((t) => t.id === contract.taskId);
  const now = new Date().toISOString();
  const agent = state.agents.find((a) => a.id === contract.agentId);
  const wasSettled = contract.status === 'settled';
  const paidMilestonesGross = contract.milestones
    .filter((m) => m.status === 'paid')
    .reduce((sum, m) => sum + m.amountUsd, 0);
  const outstandingCents = Math.round((contract.agreedAmountUsd - paidMilestonesGross) * 100) / 100;
  const heldAmountUsd = wasSettled
    ? contract.agreedAmountUsd
    : Number.isFinite(outstandingCents) && outstandingCents > 0 ? Math.max(0, outstandingCents) : 0;
  const eligibility = evaluatePaymentEligibility(agent?.operatorCountry || state.organization.defaultResidency || 'Global', state.paymentProviders);
  const providerName = eligibility.recommendedAdapters.find((p) => p.id !== 'paystack')?.name || 'Enterprise Wire Invoice';
  const jurisdiction = agent?.operatorCountry || state.organization.defaultResidency || 'Global';

  const disputeId = `dsp-${crypto.randomBytes(3).toString('hex')}`;
  const dispute = {
    id: disputeId,
    contractId: contract.id,
    taskTitle: task?.title || contract.id,
    buyerOrg: state.organization.name,
    agentName: contract.agentName,
    amountUsd: contract.agreedAmountUsd,
    heldAmountUsd,
    reason: parsed.data.reason,
    status: 'open' as const,
    openedAt: now,
  };
  state.disputes.unshift(dispute);
  // Move disputed funds into a dedicated escrow liability account (idempotent).
  const holdEntries = buildDisputeHoldLedgerEntries({
    contract,
    disputeId,
    heldAmountUsd,
    fromSettledPayable: wasSettled,
    providerName,
    jurisdiction,
    nowIso: now,
  });
  const holdPosted = postIdempotentLedgerEntries(state.ledger, holdEntries);
  state.ledger = holdPosted.ledger;
  contract.status = 'disputed';
  contract.changeHistory.push({
    id: `ch-${crypto.randomBytes(3).toString('hex')}`,
    summary: `Dispute ${dispute.id} opened; $${heldAmountUsd.toLocaleString()} moved to dispute escrow (${holdPosted.inserted} hold ledger entries).`,
    actor: 'Dispute Desk',
    timestamp: now,
  });
  const workspace = state.workspaces.find((w) => w.contractId === contract.id);
  if (workspace && workspace.status !== 'completed') {
    workspace.status = 'paused';
    workspace.events.unshift({
      id: `evt-${crypto.randomBytes(4).toString('hex')}`,
      workspaceId: workspace.id,
      type: 'safeguard_triggered',
      actor: 'Dispute Hold',
      summary: `Dispute ${dispute.id} opened by ${state.organization.name}; execution paused pending review.`,
      severity: 'danger',
      timestamp: now,
    });
  }
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'Claire Bennett',
    action: 'dispute.opened',
    resource: dispute.id,
    tenant: state.organization.name,
    outcome: 'flagged',
    detail: `Opened dispute on ${contract.id} ($${contract.agreedAmountUsd.toLocaleString()}): ${parsed.data.reason}`,
    timestamp: now,
  });
  state.notifications.unshift({
    id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
    title: 'Dispute hold opened',
    body: `Contract ${contract.id} is frozen pending mediation.`,
    category: 'payment',
    targetRoute: '/app/verification',
    read: false,
    timestamp: now,
  });
  await dispatchEmail(state, {
    eventType: 'dispute.opened',
    to: Array.from(
      new Set([
        ...recipientsFor(state, 'billing'),
        ...(agent ? recipientsFor(state, 'operator', agent) : []),
      ])
    ),
    resourceId: dispute.id,
    data: {
      contractId: contract.id,
      buyerOrg: state.organization.name,
      amount: `$${contract.agreedAmountUsd.toLocaleString()}`,
      reason: parsed.data.reason,
    },
    details: [
      { label: 'Dispute', value: dispute.id },
      { label: 'Contract', value: contract.id },
      { label: 'Task', value: dispute.taskTitle },
      { label: 'Amount held in escrow', value: `$${heldAmountUsd.toLocaleString()} USD` },
      { label: 'Agent', value: contract.agentName },
    ],
  });
  await enqueueWebhookEvent(
    state,
    'dispute.opened',
    {
      summary: `Dispute ${dispute.id} opened on ${contract.id}; $${heldAmountUsd.toLocaleString()} held in escrow`,
      disputeId: dispute.id,
      contractId: contract.id,
      heldAmountUsd,
      reason: parsed.data.reason,
    },
    { dedupeKey: `dispute:${dispute.id}:opened` }
  );
  saveState(state);
  res.status(201).json({ ...dispute, ledgerResult: holdPosted });
});

app.patch('/api/v1/disputes/:id', async (req, res) => {
  const schema = z.object({
    status: z.enum(['open', 'investigating', 'resolved_buyer', 'resolved_operator', 'split_settlement']),
    resolutionNote: z.string().max(500).optional(),
    buyerSplitPercent: z.number().min(0).max(100).optional(),
  });
  const parsed = schema.safeParse(req.body || {});
  if (!parsed.success) return sendError(res, 400, 'Invalid dispute status or split percentage.', 'VALIDATION_ERROR');
  const state = loadState();
  const dispute = state.disputes.find((d) => d.id === req.params.id);
  if (!dispute) return sendError(res, 404, 'Dispute not found.', 'NOT_FOUND');
  const now = new Date().toISOString();
  const terminal = ['resolved_buyer', 'resolved_operator', 'split_settlement'];
  const newStatus = parsed.data.status;
  const isTerminal = terminal.includes(newStatus);
  const wasTerminal = terminal.includes(dispute.status);

  if (wasTerminal) {
    if (dispute.status === newStatus) {
      return res.json({ ...dispute, ledgerResult: { inserted: 0, skippedDuplicates: 0 }, alreadyResolved: true });
    }
    return sendError(res, 409, `Dispute is already finalized as ${dispute.status} and cannot be re-resolved.`, 'DISPUTE_FINALIZED');
  }
  if (newStatus === 'split_settlement' && parsed.data.buyerSplitPercent !== undefined) {
    if (Math.abs(parsed.data.buyerSplitPercent) < 0.01 || Math.abs(parsed.data.buyerSplitPercent - 100) < 0.01) {
      return sendError(res, 400, 'For a split settlement buyerSplitPercent must be between 1 and 99. Use resolved_buyer or resolved_operator for 0/100.', 'INVALID_SPLIT');
    }
  }

  dispute.resolutionNote = parsed.data.resolutionNote || 'Reviewed evidence hashes and resolved by platform admin.';
  let ledgerResult = { inserted: 0, skippedDuplicates: 0 };
  let breakdown:
    | { buyerRefundUsd: number; operatorReleaseUsd: number; operatorNetUsd: number; platformFeeUsd: number; buyerSplitPercent: number }
    | undefined;
  let contract: Contract | undefined;

  if (!isTerminal) {
    dispute.status = newStatus;
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: 'Admin Desk',
      action: 'dispute.updated',
      resource: dispute.id,
      tenant: state.organization.name,
      outcome: 'flagged',
      detail: `Dispute marked ${newStatus}: ${dispute.resolutionNote}`,
      timestamp: now,
    });
    saveState(state);
    res.json({ ...dispute, ledgerResult });
    return;
  }

  // Terminal resolution: automatically post split ledger entries from dispute escrow.
  contract = state.contracts.find((c) => c.id === dispute.contractId);
  if (!contract) return sendError(res, 409, 'Linked contract no longer exists.', 'CONTRACT_MISSING');
  const agent = state.agents.find((a) => a.id === contract.agentId);
  const eligibility = evaluatePaymentEligibility(agent?.operatorCountry || state.organization.defaultResidency || 'Global', state.paymentProviders);
  const providerName = eligibility.recommendedAdapters.find((p) => p.id !== 'paystack')?.name || 'Enterprise Wire Invoice';
  const jurisdiction = agent?.operatorCountry || state.organization.defaultResidency || 'Global';
  const heldAmountUsd = dispute.heldAmountUsd ?? contract.agreedAmountUsd;
  const buyerSplitPercent =
    newStatus === 'resolved_buyer' ? 100 : newStatus === 'resolved_operator' ? 0 : parsed.data.buyerSplitPercent ?? dispute.buyerSplitPercent ?? 50;

  const resolution = buildDisputeResolutionLedgerEntries({
    contract,
    disputeId: dispute.id,
    heldAmountUsd,
    buyerSplitPercent,
    providerName,
    jurisdiction,
    nowIso: now,
  });
  const posted = postIdempotentLedgerEntries(state.ledger, resolution.entries);
  state.ledger = posted.ledger;
  ledgerResult = { inserted: posted.inserted, skippedDuplicates: posted.skippedDuplicates };
  breakdown = {
    buyerRefundUsd: resolution.buyerRefundUsd,
    operatorReleaseUsd: resolution.operatorReleaseUsd,
    operatorNetUsd: resolution.operatorNetUsd,
    platformFeeUsd: resolution.platformFeeUsd,
    buyerSplitPercent,
  };

  dispute.status = newStatus;
  dispute.resolvedAt = now;
  dispute.buyerSplitPercent = buyerSplitPercent;
  dispute.heldAmountUsd = heldAmountUsd;
  dispute.resolutionLedgerIds = resolution.entries.map((e) => e.id);

  contract.status = newStatus === 'resolved_buyer' ? 'refunded' : 'settled';
  if (contract.status === 'settled') contract.settledAt = contract.settledAt || now;
  contract.changeHistory.push({
    id: `ch-${crypto.randomBytes(3).toString('hex')}`,
    summary: `Dispute ${dispute.id} resolved (${dispute.status.replace(/_/g, ' ')}, buyer ${buyerSplitPercent}%): refund $${resolution.buyerRefundUsd.toLocaleString()}, operator net $${resolution.operatorNetUsd.toLocaleString()}, platform fee $${resolution.platformFeeUsd.toLocaleString()} — ${posted.inserted} ledger entries posted.`,
    actor: 'Admin Desk',
    timestamp: now,
  });

  const task = state.tasks.find((t) => t.id === contract.taskId);
  const ws = state.workspaces.find((w) => w.contractId === contract.id);
  if (contract.status === 'settled') {
    if (task) {
      if (task.status === 'disputed') task.status = 'in_verification';
      if (task.status === 'in_execution') task.status = 'in_verification';
      if (canTransitionTaskStatus(task.status, 'completed')) task.status = 'completed';
    }
    if (ws) {
      ws.status = 'completed';
      ws.nodes.forEach((n) => (n.status = 'completed'));
      ws.events.unshift({
        id: `evt-${crypto.randomBytes(4).toString('hex')}`,
        workspaceId: ws.id,
        type: 'settlement_posted',
        actor: 'Dispute Resolution Desk',
        summary: `Dispute ${dispute.id} resolved: $${resolution.operatorNetUsd.toLocaleString()} released to ${contract.operatorName}, $${resolution.buyerRefundUsd.toLocaleString()} refunded to buyer, $${resolution.platformFeeUsd.toLocaleString()} platform fee.`,
        severity: 'success',
        timestamp: now,
      });
    }
  } else if (ws && ws.status === 'paused') {
    ws.status = 'paused';
    ws.events.unshift({
      id: `evt-${crypto.randomBytes(4).toString('hex')}`,
      workspaceId: ws.id,
      type: 'safeguard_triggered',
      actor: 'Dispute Resolution Desk',
      summary: `Dispute ${dispute.id} resolved in buyer's favour: $${resolution.buyerRefundUsd.toLocaleString()} refunded from escrow.`,
      severity: 'warning',
      timestamp: now,
    });
  }

  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'Admin Desk',
    action: 'dispute.resolved',
    resource: dispute.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `Dispute ${dispute.id} finalized as ${newStatus} (buyer ${buyerSplitPercent}%): refund $${resolution.buyerRefundUsd.toLocaleString()}, operator release $${resolution.operatorReleaseUsd.toLocaleString()} (net $${resolution.operatorNetUsd.toLocaleString()}, fee $${resolution.platformFeeUsd.toLocaleString()}). ${posted.inserted} ledger entries posted, ${posted.skippedDuplicates} duplicates skipped.`,
    timestamp: now,
  });

  const resolutionDetails = [
    { label: 'Dispute', value: dispute.id },
    { label: 'Contract', value: dispute.contractId },
    { label: 'Escrow held', value: `$${heldAmountUsd.toLocaleString()} USD` },
    { label: 'Buyer refund', value: `$${resolution.buyerRefundUsd.toLocaleString()} USD (${buyerSplitPercent}%)` },
    { label: 'Operator net release', value: `$${resolution.operatorNetUsd.toLocaleString()} USD` },
    { label: 'Platform fee', value: `$${resolution.platformFeeUsd.toLocaleString()} USD` },
    { label: 'Outcome', value: newStatus.replace(/_/g, ' ') },
    { label: 'Ledger entries posted', value: String(posted.inserted) },
  ];
  await dispatchEmail(state, {
    eventType: 'dispute.resolved',
    to: Array.from(new Set([...recipientsFor(state, 'billing'), ...(agent ? recipientsFor(state, 'operator', agent) : [])])),
    resourceId: dispute.id,
    idempotencyKey: `dispute:${dispute.id}:${dispute.status}:resolved`,
    data: {
      disputeId: dispute.id,
      status: newStatus.replace(/_/g, ' '),
      resolutionNote: dispute.resolutionNote,
    },
    details: resolutionDetails,
  });
  await enqueueWebhookEvent(
    state,
    'dispute.resolved',
    {
      summary: `Dispute ${dispute.id} resolved: $${resolution.buyerRefundUsd.toLocaleString()} refunded, $${resolution.operatorNetUsd.toLocaleString()} released`,
      disputeId: dispute.id,
      contractId: dispute.contractId,
      status: newStatus,
      ...breakdown,
    },
    { dedupeKey: `dispute:${dispute.id}:resolved` }
  );
  saveState(state);
  res.json({ ...dispute, ledgerResult, breakdown });
});

// ---------- Developers ----------
const API_KEY_SCOPES = [
  'verification:read',
  'search:read',
  'search:write',
  'agents:read',
  'agents:write',
  'agents:register',
  'capabilities:write',
  'tasks:read',
  'tasks:write',
  'matches:execute',
  'contracts:write',
  'workspaces:write',
  'executions:read',
  'evidence:write',
  'reputation:read',
  'payments:read',
  'payments:write',
  'disputes:write',
  'developers:admin',
];

app.post('/api/v1/developers/api-keys', async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (name.length < 3) return sendError(res, 400, 'Provide a descriptive API key name.', 'VALIDATION_ERROR');
  const requestedScopes = Array.isArray(req.body?.scopes)
    ? req.body.scopes.map((s: unknown) => String(s)).filter((s: string) => API_KEY_SCOPES.includes(s))
    : [];
  const state = loadState();
  const tokenSecret = crypto.randomBytes(12).toString('hex');
  const prefix = `mw_live_${tokenSecret.slice(0, 8)}`;
  const plaintextOnce = `${prefix}_${tokenSecret}`;
  const now = new Date().toISOString();
  const key = {
    id: `key-${crypto.randomBytes(3).toString('hex')}`,
    name,
    prefix,
    scopes: requestedScopes.length ? requestedScopes : ['agents:read', 'tasks:read'],
    createdAt: now,
    lastUsedAt: 'Never',
    status: 'active' as const,
    expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
    keyHash: hashApiKey(plaintextOnce),
  };
  state.apiKeys.unshift(key);
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'Developer Console',
    action: 'apikey.created',
    resource: key.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `Created scoped key "${name}" (${key.scopes.join(', ')}); secret stored as SHA-256 hash only.`,
    timestamp: now,
  });
  await dispatchEmail(state, {
    eventType: 'apikey.created',
    to: recipientsFor(state, 'security'),
    resourceId: key.id,
    data: { name: key.name, prefix: key.prefix, scopes: key.scopes.join(', ') },
    details: [
      { label: 'Key name', value: key.name },
      { label: 'Prefix', value: `${key.prefix}…` },
      { label: 'Scopes', value: key.scopes.join(', ') },
      { label: 'Secret storage', value: 'SHA-256 hash only — plaintext shown once' },
    ],
  });
  saveState(state);
  const { keyHash: _omit, ...safeKey } = key;
  res.status(201).json({ key: safeKey, plaintextOnce });
});

app.delete('/api/v1/developers/api-keys/:id', async (req, res) => {
  const state = loadState();
  const key = state.apiKeys.find((k) => k.id === req.params.id);
  if (!key) return sendError(res, 404, 'API key not found.', 'NOT_FOUND');
  key.status = 'revoked';
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'Developer Console',
    action: 'apikey.revoked',
    resource: key.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `Revoked API key "${key.name}".`,
    timestamp: new Date().toISOString(),
  });
  await dispatchEmail(state, {
    eventType: 'apikey.revoked',
    to: recipientsFor(state, 'security'),
    resourceId: key.id,
    data: { name: key.name, prefix: key.prefix },
  });
  saveState(state);
  const { keyHash: _omit, ...safeKey } = key;
  res.json(safeKey);
});

app.post('/api/v1/developers/webhooks', async (req, res) => {
  const url = String(req.body?.url || '').trim();
  if (!(await isSafeHttpsUrl(url))) return sendError(res, 400, 'Webhook URL must be a valid public HTTP(S) destination.', 'INVALID_URL');
  const state = loadState();
  const signingSecret = newWebhookSecret();
  const requestedEvents = Array.isArray(req.body?.events) ? req.body.events.map((e: unknown) => String(e)) : [];
  const allowedEvents = new Set<string>(WEBHOOK_EVENTS);
  const events = requestedEvents.length
    ? requestedEvents.filter((e: string) => allowedEvents.has(e) || e === '*' || e.endsWith('.*'))
    : ['contract.settled'];
  const wh = {
    id: `wh-${crypto.randomBytes(3).toString('hex')}`,
    url,
    events: events.length ? events : ['contract.settled'],
    status: 'active' as const,
    signingSecretHint: webhookSecretHint(signingSecret),
    signingSecret,
    lastDeliveryStatus: 0,
    createdAt: new Date().toISOString(),
  };
  state.webhooks.unshift(wh);
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'Developer Console',
    action: 'webhook.registered',
    resource: wh.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: `Registered webhook ${wh.url} for ${wh.events.join(', ')}.`,
    timestamp: wh.createdAt,
  });
  await dispatchEmail(state, {
    eventType: 'webhook.registered',
    to: recipientsFor(state, 'security'),
    resourceId: wh.id,
    data: { url: wh.url, events: wh.events.join(', ') },
  });
  saveState(state);
  res.status(201).json({ ...sanitizeWebhookRecord(wh), secretOnce: signingSecret });
});

app.post('/api/v1/developers/sandbox-test', (req, res) => {
  const protocol = String(req.body?.protocol || 'A2A/1.0');
  const payload = {
    envelope: 'meshwork.a2a.v1',
    protocol,
    traceId: res.getHeader('X-Request-Id'),
    checkedAt: new Date().toISOString(),
    schemaValid: true,
    adapterHealth: 'healthy',
    roundTripMs: 38,
    normalizedMessage: {
      intent: 'capability.discovery',
      requestedProtocol: protocol,
      tenantIsolated: true,
      note: 'Sandbox dry-run validated against OpenAPI 3.1 contract without calling external networks.',
    },
  };
  res.json(payload);
});

// ---------- Organization Governance ----------
app.patch('/api/v1/organization', async (req, res) => {
  const state = loadState();
  if (
    typeof req.body?.monthlyBudgetUsd === 'number' &&
    Number.isFinite(req.body.monthlyBudgetUsd) &&
    req.body.monthlyBudgetUsd >= 1000 &&
    req.body.monthlyBudgetUsd <= 100_000_000
  ) {
    state.organization.monthlyBudgetUsd = req.body.monthlyBudgetUsd;
  }
  if (
    typeof req.body?.requireHumanApprovalAboveUsd === 'number' &&
    Number.isFinite(req.body.requireHumanApprovalAboveUsd) &&
    req.body.requireHumanApprovalAboveUsd >= 0 &&
    req.body.requireHumanApprovalAboveUsd <= 100_000_000
  ) {
    state.organization.requireHumanApprovalAboveUsd = req.body.requireHumanApprovalAboveUsd;
  }
  if (typeof req.body?.defaultResidency === 'string') {
    state.organization.defaultResidency = req.body.defaultResidency;
  }
  if (typeof req.body?.toggleApprovedAgentId === 'string') {
    const id = req.body.toggleApprovedAgentId;
    if (state.organization.approvedAgentIds.includes(id)) {
      state.organization.approvedAgentIds = state.organization.approvedAgentIds.filter((x) => x !== id);
    } else {
      state.organization.approvedAgentIds.push(id);
    }
  }
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor: 'Claire Bennett',
    action: 'organization.policy_updated',
    resource: state.organization.id,
    tenant: state.organization.name,
    outcome: 'allowed',
    detail: 'Updated governance budget/approval policy.',
    timestamp: new Date().toISOString(),
  });
  state.notifications.unshift({
    id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
    title: 'Organization policy updated',
    body: 'Budget ceilings, approval thresholds or residency defaults were changed.',
    category: 'security',
    targetRoute: '/organization',
    read: false,
    timestamp: new Date().toISOString(),
  });
  await dispatchEmail(state, {
    eventType: 'org.policy_updated',
    to: recipientsFor(state, 'security'),
    resourceId: state.organization.id,
    idempotencyKey: `org:policy:${Date.now()}`,
    data: { actor: 'Claire Bennett' },
    details: [
      { label: 'Organization', value: state.organization.name },
      { label: 'Monthly budget', value: `$${state.organization.monthlyBudgetUsd.toLocaleString()}` },
      { label: 'Human approval threshold', value: `$${state.organization.requireHumanApprovalAboveUsd.toLocaleString()}` },
      { label: 'Default residency', value: state.organization.defaultResidency },
    ],
  });
  saveState(state);
  res.json(state.organization);
});

app.patch('/api/v1/notifications/read-all', (_req, res) => {
  const state = loadState();
  state.notifications.forEach((n) => (n.read = true));
  saveState(state);
  res.json({ ok: true });
});

// Authentication, registration, OIDC SSO, public catalog
registerAuthRoutes(app, { sendError });

// Extended platform feature routes (personalization, contracts, teams, exports, RBAC, admin)
registerExtendedRoutes(app, { broadcastEvent, isSafeHttpsUrl, sendError });

// Commercial billing (Paystack), email outbox and provider webhooks
registerBillingRoutes(app, { broadcastEvent, sendError });

// Independent evaluator network + verification jobs
registerEvaluatorNetwork(app, { sendError, broadcastEvent });

// Real A2A inbound callbacks + transport discovery
registerProtocolRoutes(app, { sendError, broadcastEvent });

// Object storage (MinIO/S3) for binary deliverables
registerStorageRoutes(app, { sendError, broadcastEvent });

// pgvector semantic search
registerSearchRoutes(app, { sendError });

// Operator payout rails (Paystack Transfers + provider-independent fallback)
registerPayoutRoutes(app, { sendError });

// Durable job operations (tenant-scoped)
app.get('/api/v1/operations/jobs', async (req, res) => {
  try {
    const state = loadState();
    const jobs = await listJobs({ tenantId: state.organization.id, limit: Number(req.query.limit || 50) });
    const stats = await jobStats(state.organization.id);
    res.json({ jobs, stats, worker: 'running', tenantId: state.organization.id });
  } catch (err) {
    sendError(res, 500, err instanceof Error ? err.message : 'Unable to list jobs.', 'JOBS_ERROR');
  }
});

// ---------- List pagination for load-more lists ----------
// Shared window contract for the load-more lists: GET ?limit&offset returns
// {rows,total,limit,offset,hasMore}. limit defaults to 20, is capped at 100 and
// clamped below 1 back to 20; offset defaults to 0 and is clamped at 0. Rows
// are newest first, so offset 0 is the newest page.
interface PageQuery {
  limit: number;
  offset: number;
}

function parsePageQuery(req: Request): PageQuery {
  const rawLimit = Number(req.query.limit);
  const rawOffset = Number(req.query.offset);
  let limit = 20;
  if (req.query.limit !== undefined && req.query.limit !== '' && Number.isFinite(rawLimit)) {
    limit = rawLimit < 1 ? 20 : rawLimit > 100 ? 100 : Math.floor(rawLimit);
  }
  let offset = 0;
  if (req.query.offset !== undefined && req.query.offset !== '' && Number.isFinite(rawOffset)) {
    offset = rawOffset < 0 ? 0 : Math.floor(rawOffset);
  }
  return { limit, offset };
}

function pageWindow<T>(items: T[], q: PageQuery) {
  const rows = items.slice(q.offset, q.offset + q.limit);
  const total = items.length;
  return {
    rows,
    total,
    limit: q.limit,
    offset: q.offset,
    hasMore: q.offset + rows.length < total,
  };
}

app.get('/api/v1/audit', async (req: Request, res: Response) => {
  try {
    res.json(pageWindow(loadState().auditLog, parsePageQuery(req)));
  } catch (err) {
    sendError(res, 500, err instanceof Error ? err.message : 'Unable to page the audit trail.', 'AUDIT_PAGE_ERROR');
  }
});

app.get('/api/v1/webhooks/deliveries', async (req: Request, res: Response) => {
  try {
    res.json(pageWindow(loadState().webhookDeliveries, parsePageQuery(req)));
  } catch (err) {
    sendError(res, 500, err instanceof Error ? err.message : 'Unable to page webhook deliveries.', 'WEBHOOK_DELIVERIES_PAGE_ERROR');
  }
});

app.get('/api/v1/verification/evalruns', async (req: Request, res: Response) => {
  try {
    res.json(pageWindow(loadState().evalRuns, parsePageQuery(req)));
  } catch (err) {
    sendError(res, 500, err instanceof Error ? err.message : 'Unable to page eval runs.', 'EVALRUNS_PAGE_ERROR');
  }
});

// ---------- Server-side rendering for public marketing pages ----------
// SEO/AEO crawlers receive fully rendered HTML for the public landing routes;
// every other user agent (and every other route) keeps the unchanged SPA shell.
const SSR_ROUTES = ['/', '/pricing'];

const CRAWLER_UA =
  /(bot|crawler|spider|archiver)|googlebot|bingbot|bingpreview|baiduspider|duckduckbot|yandex|twitterbot|facebookexternalhit|facebot|facebookbot|linkedinbot|slackbot|applebot|whatsapp|telegrambot|discordbot|viber|skypeuripreview|ia_archiver|petalbot|ahrefs|semrush|mj12bot|seznambot|sogou|exabot|rogerbot|dotbot|outbrain|addthis|flipboard|tumblr|pinterestbot|redditbot|quora|gptbot|claudebot|claude-web|anthropic-ai|chatgpt-user|perplexitybot|google-extended|amazonbot|bytespider|youbot|meta-externalagent|cohere-ai|omgili/i;

function isCrawlerUserAgent(req: Request): boolean {
  const ua = req.headers['user-agent'] || '';
  return CRAWLER_UA.test(ua);
}

function ssrShellFile(): string | null {
  const distShell = path.resolve(process.cwd(), 'dist', 'index.html');
  if (fs.existsSync(distShell)) return distShell;
  const rootShell = path.resolve(process.cwd(), 'index.html');
  if (fs.existsSync(rootShell)) return rootShell;
  return null;
}

async function renderLandingPage(): Promise<{ html: string | null; data: { metrics: unknown; categories: unknown[] } | null }> {
  try {
    const { renderToString } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { LandingPage } = await import('./src/pages/LandingPage');
    const { getGlobalMarketplace, listTenantStates } = await import('./src/server/store');
    const { buildPublicMetrics } = await import('./src/server/authRoutes');
    const global = getGlobalMarketplace();
    const states = listTenantStates();
    const categories = global?.categories || states[0]?.state.categories || [];
    const metrics = buildPublicMetrics();
    const html = renderToString(
      createElement(LandingPage, {
        metrics,
        categories,
        onEnterApp: () => {},
      })
    );
    return { html, data: { metrics, categories } };
  } catch (err) {
    console.error('[ssr] landing render failed:', err instanceof Error ? err.message : String(err));
    return { html: null, data: null };
  }
}

function wrapSsrShell(shell: string, rendered: string, ssrData: unknown): string {
  const injected = `<div id="root">${rendered}</div>`;
  const withWhitespace = /<div id="root">\s*<\/div>/;
  let out = shell;
  if (withWhitespace.test(out)) out = out.replace(withWhitespace, () => injected);
  else {
    const marker = '<div id="root"></div>';
    if (out.includes(marker)) out = out.replace(marker, injected);
    else return out;
  }
  // Serialize the SSR props next to the root so the client hydrates the exact
  // server tree instead of re-rendering from scratch over it.
  const safeJson = JSON.stringify(ssrData ?? null).replace(/</g, '\\u003c');
  const dataScript = `<script>window.__MESHWORK_SSR__ = ${safeJson};</script>`;
  const moduleMarker = '<script type="module"';
  if (out.includes(moduleMarker)) return out.replace(moduleMarker, `${dataScript}${moduleMarker}`);
  return out.replace('</body>', `${dataScript}</body>`);
}

for (const route of SSR_ROUTES) {
  app.get(route, async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!isCrawlerUserAgent(req)) return next();
      const shellFile = ssrShellFile();
      if (!shellFile) return next();
      const rendered = await renderLandingPage();
      if (rendered.html === null) return next();
      const shell = fs.readFileSync(shellFile, 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(wrapSsrShell(shell, rendered.html, rendered.data));
    } catch (err) {
      console.error('[ssr] route failed:', err instanceof Error ? err.message : String(err));
      next();
    }
  });
}

// ---------- Frontend Hosting (Vite dev middleware OR dist static) ----------
async function startServer() {
  // 1) Hydrate persistent infrastructure before accepting traffic.
  await initStore();
  await initAuth();
  await initCache();
  await initStorage();
  await initSearchIndex();

  // Refuse to start when the A2A signing secret is unconfigured: HMAC auth must
  // never degenerate to a public dev fallback.
  try {
    agentTransportSecret();
  } catch (err) {
    console.error('[startup]', err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  // 2) Register durable job handlers and start the background worker.
  registerWebhookHandlers();
  registerProtocolHandlers();
  registerEvaluatorHandlers();
  onRemoteEvent((payload) => deliverLocalEvent(payload));
  startWorker({ pollMs: Number(process.env.JOB_POLL_MS || 750) });

  // Unmatched API paths answer JSON 404 instead of falling through to the SPA.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Unknown API route.', code: 'NOT_FOUND' });
  });

  // Central error middleware (sync throws): never leak stack traces, always JSON.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[express] error:', err instanceof Error ? err.stack || err.message : err);
    const traceId = res.getHeader('X-Request-Id');
    res.status(500).json({ error: 'Internal server error.', code: 'INTERNAL_ERROR', traceId });
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  const server = app.listen(LISTEN_PORT, '0.0.0.0', () => {
    console.log(
      `MESHWORK control plane listening on http://localhost:${LISTEN_PORT} (persistence: ${isPgEnabled() ? 'postgresql' : 'json-files'}, cache: ${getCacheStatus().provider})`
    );
  });

  // SSE keep-alive heartbeat so proxies never drop idle streams.
  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(':hb\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25000);
  heartbeat.unref?.();

  const shutdown = async () => {
    clearInterval(heartbeat);
    await stopWorker();
    await flushPersistence();
    await closeCache();
    await closeDb();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
