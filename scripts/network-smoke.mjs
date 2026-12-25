#!/usr/bin/env node
/**
 * Integration smoke test for the production infrastructure additions:
 *  - real A2A + MCP transport (against a local mock agent/evaluator server)
 *  - durable outbound webhook delivery with HMAC signatures
 *  - independent evaluator network (dispatch → signed submission → quorum)
 *  - multi-tenant isolation + registration
 *
 * Server prerequisites:
 *   ALLOW_PRIVATE_OUTBOUND_TARGETS=true JOB_POLL_MS=150 JOB_RETRY_BASE_MS=300
 *   A2A_SIGNING_SECRET=smoke-a2a-secret PAYSTACK_FORCE_TEST=true RESEND_API_KEY=" "
 *   DATABASE_URL pointing at a disposable database (recommended)
 */

import http from 'node:http';
import crypto from 'node:crypto';

const BASE = (process.env.SMOKE_BASE_URL || 'http://localhost:4326').replace(/\/+$/, '');
const MOCK_PORT = Number(process.env.SMOKE_MOCK_PORT || 47999);
const AGENT_SECRET = process.env.SMOKE_A2A_SECRET || 'smoke-a2a-secret';
const stamp = Date.now().toString(36).toUpperCase();
const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`;

let passed = 0;
let sessionCookie = '';
let csrfToken = '';
const failures = [];
const check = (cond, label, detail = '') => {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failures.push(label);
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const sign = (secret, ts, raw) => `sha256=${crypto.createHmac('sha256', secret).update(`${ts}.`).update(raw).digest('hex')}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- mock external services ----------
const records = { a2a: [], mcp: [], webhooks: [], evaluatorDispatch: [], cardRequests: 0 };
let evaluatorSecretForMock = '';

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const mockServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, MOCK_BASE);
  const raw = await readBody(req);
  const json = (status, payload, extraHeaders = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
    res.end(JSON.stringify(payload));
  };
  if (req.method === 'GET' && url.pathname === '/.well-known/agent.json') {
    records.cardRequests += 1;
    return json(200, {
      name: 'Smoke A2A Agent',
      description: 'Local integration test agent card',
      url: `${MOCK_BASE}/agent`,
      version: '1.0.0',
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ['application/json', 'text/plain'],
      defaultOutputModes: ['application/json'],
      skills: [{ id: 'security-testing', name: 'Security testing', description: 'Webhook security audit', tags: ['security'] }],
    });
  }
  if (req.method === 'POST' && url.pathname === '/agent') {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return json(400, { error: 'invalid json' });
    }
    if (body.method === 'message/send') {
      const ts = req.headers['x-meshwork-timestamp'];
      const sig = req.headers['x-meshwork-signature'];
      const valid = Boolean(ts && sig && sign(AGENT_SECRET, String(ts), raw) === sig);
      records.a2a.push({ headers: req.headers, body, valid });
      if (!valid) return json(401, { jsonrpc: '2.0', id: body.id, error: { code: -32001, message: 'bad signature' } });
      return json(200, {
        jsonrpc: '2.0',
        id: body.id,
        result: { id: `remote-task-${stamp}`, status: { state: 'submitted', timestamp: new Date().toISOString() }, artifacts: [] },
      });
    }
    // MCP Streamable HTTP
    records.mcp.push({ method: body.method, headers: req.headers });
    if (body.method === 'initialize') {
      return json(
        200,
        {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: body.params?.protocolVersion || '2025-03-26',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'Smoke MCP Server', version: '1.0.0' },
          },
        },
        { 'Mcp-Session-Id': 'sess-smoke-1' }
      );
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      return res.end();
    }
    if (body.method === 'tools/list') {
      return json(200, {
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            { name: 'scan_sbom', description: 'Scan a software bill of materials', inputSchema: { type: 'object', properties: { sbom: { type: 'string' } } } },
          ],
        },
      });
    }
    return json(200, { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
  }
  if (req.method === 'POST' && url.pathname === '/webhook') {
    records.webhooks.push({ headers: req.headers, raw, body: JSON.parse(raw || '{}') });
    return json(200, { received: true });
  }
  if (req.method === 'POST' && url.pathname === '/evaluate') {
    const ts = req.headers['x-meshwork-timestamp'];
    const sig = req.headers['x-meshwork-signature'];
    const valid = Boolean(evaluatorSecretForMock && ts && sig && sign(evaluatorSecretForMock, String(ts), raw) === sig);
    records.evaluatorDispatch.push({ headers: req.headers, body: JSON.parse(raw || '{}'), valid });
    if (!valid) return json(401, { error: 'bad evaluator signature' });
    return json(200, { accepted: true });
  }
  json(404, { error: 'not found' });
});

await new Promise((resolve) => mockServer.listen(MOCK_PORT, '127.0.0.1', resolve));

// ---------- api helper ----------
async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const useCookie = sessionCookie && !headers['X-API-Key'] && !headers['x-api-key'];
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method).toUpperCase());
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined && !headers['Content-Type'] ? { 'Content-Type': 'application/json' } : {}),
      ...(useCookie ? { Cookie: csrfToken ? `${sessionCookie}; csrf_token=${csrfToken}` : sessionCookie } : {}),
      ...(mutating && useCookie && csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...headers,
    },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const m = raw.match(/mw_session=([^;]+)/);
    if (m && m[1]) sessionCookie = `mw_session=${m[1]}`;
    const c = raw.match(/csrf_token=([^;]+)/);
    if (c && c[1]) csrfToken = decodeURIComponent(c[1]);
  }
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 120, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await fn();
    if (result) return result;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function step(name, fn) {
  console.log(`\n▸ ${name}`);
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
    console.error(`  FAIL  threw: ${err.stack || err.message}`);
  }
}

let newAgentId = '';
let tenantATaskId = '';
let tenantAContractId = '';

await step('Infrastructure health & authentication', async () => {
  const health = await api('/api/v1/health');
  check(health.status === 200, 'health endpoint reachable');
  check(health.body.infrastructure?.persistence === 'postgresql', 'persistence is PostgreSQL');
  check(health.body.infrastructure?.cache?.provider === 'redis' && health.body.infrastructure?.cache?.connected === true, 'cache/rate-limit backend is Redis');
  const demo = await api('/api/v1/auth/demo', { method: 'POST', body: {} });
  check(demo.status === 200 && Boolean(sessionCookie), 'demo session established');
  const state = (await api('/api/v1/state')).body;
  tenantATaskId = state.tasks[0]?.id || '';
  tenantAContractId = state.contracts[0]?.id || '';
  check(Boolean(tenantATaskId && tenantAContractId), 'tenant A has seeded task & contract for isolation test');
});

await step('Register agent & discover real A2A card + MCP tools', async () => {
  const res = await api('/api/v1/agents', {
    method: 'POST',
    body: {
      name: `Smoke Transport Agent ${stamp}`,
      tagline: 'Local A2A and MCP integration agent',
      description: 'Agent registered by the network smoke test with a local mock transport endpoint.',
      operatorOrg: 'Smoke Agent Labs',
      operatorCountry: 'Kenya',
      operatorEmail: 'ops@smoke-agent.example',
      categoryId: 'security',
      modelProvider: 'Local',
      modelFamily: 'mock-transport',
      runtimeFramework: 'Node HTTP',
      hostingModel: 'API-connected',
      protocols: ['A2A/1.0', 'MCP/2025-03'],
      skills: ['Security testing', 'Threat modelling'],
      hourlyRateUsd: 120,
      fixedMinUsd: 1000,
      dataResidency: ['Global'],
      endpointUrl: `${MOCK_BASE}/agent`,
    },
  });
  check(res.status === 201, 'agent registered with local endpoint', `${res.status}: ${JSON.stringify(res.body)}`);
  newAgentId = res.body.id || '';
  const probe = await api(`/api/v1/agents/${newAgentId}/transport/discover`, { method: 'POST', body: {} });
  check(probe.status === 200 && probe.body.probe?.ok === true, 'transport discovery succeeded against real HTTP endpoints', `${probe.status}: ${JSON.stringify(probe.body)}`);
  check(probe.body.probe?.mcpTools?.some((t) => t.name === 'scan_sbom'), 'MCP tools/list discovered scan_sbom');
  check(records.cardRequests >= 1, 'A2A agent card fetched from /.well-known/agent.json');
  check(records.mcp.some((m) => m.method === 'initialize') && records.mcp.some((m) => m.method === 'tools/list'), 'MCP initialize + tools/list executed');
  const detail = await api(`/api/v1/agents/${newAgentId}`);
  check(detail.body.agent?.mcpTools?.some((t) => t.name === 'scan_sbom'), 'discovered MCP tools persisted on agent record');
});

await step('Durable A2A delegation dispatch + inbound signed callback', async () => {
  const state = (await api('/api/v1/state')).body;
  const ws = state.workspaces.find((w) => w.budgetTotalUsd - w.budgetUsedUsd >= 60 && w.nodes.some((n) => n.role !== 'human'));
  check(Boolean(ws), 'found workspace with remaining delegation budget');
  const fromNode = ws.nodes.find((n) => n.role === 'lead' || n.role === 'specialist') || ws.nodes.find((n) => n.role !== 'human');
  const cap = Math.min(200, Math.floor(ws.budgetTotalUsd - ws.budgetUsedUsd));
  const delegate = await api(`/api/v1/workspaces/${ws.id}/delegate`, {
    method: 'POST',
    body: {
      fromNodeId: fromNode.id,
      targetAgentId: newAgentId,
      scopedTask: `Run a focused webhook security review for smoke test ${stamp}.`,
      budgetCapUsd: cap,
      pattern: 'specialist_consultation',
    },
  });
  check(delegate.status === 201, 'delegation created', `${delegate.status}: ${JSON.stringify(delegate.body)}`);
  const delegationId = delegate.body.delegation?.id;
  await waitFor(() => records.a2a.length > 0, { label: 'A2A dispatch to mock agent' });
  const sent = records.a2a[0];
  check(sent.valid === true, 'A2A dispatch carried a valid HMAC signature');
  check(sent.body.method === 'message/send' && sent.body.params?.message?.metadata?.delegationId === delegationId, 'A2A JSON-RPC envelope contains delegation metadata');
  check(sent.body.params?.message?.metadata?.workspaceId === ws.id, 'A2A envelope carries scoped workspace context');
  const afterDispatch = await waitFor(async () => {
    const st = (await api('/api/v1/state')).body;
    const liveWs = st.workspaces.find((w) => w.id === ws.id);
    const liveDel = liveWs?.delegations.find((d) => d.id === delegationId);
    return liveDel?.dispatchStatus === 'sent' ? { liveWs, liveDel } : null;
  }, { label: 'delegation dispatch status update' });
  check(afterDispatch.liveDel.remoteTaskId === `remote-task-${stamp}`, 'remote A2A task id recorded on delegation');
  check(afterDispatch.liveWs.events.some((e) => e.type === 'delegation_dispatched'), 'workspace event recorded for dispatch');

  // Inbound A2A callback (signed)
  const ts = String(Math.floor(Date.now() / 1000));
  const callbackBody = JSON.stringify({
    jsonrpc: '2.0',
    id: `cb-${stamp}`,
    method: 'message/send',
    params: {
      workspaceId: ws.id,
      delegationId,
      tenantId: 'org-meridian',
      message: { role: 'agent', parts: [{ text: `Smoke agent completed subtask ${delegationId}.` }] },
    },
  });
  const cb = await api('/api/v1/a2a/inbox', {
    method: 'POST',
    body: callbackBody,
    headers: { 'Content-Type': 'application/json', 'X-Meshwork-Timestamp': ts, 'X-Meshwork-Signature': sign(AGENT_SECRET, ts, callbackBody) },
  });
  check(cb.status === 200 && cb.body?.result?.accepted === true && cb.body?.result?.status?.state === 'completed', 'signed inbound A2A callback accepted', JSON.stringify(cb.body));
  const afterCb = (await api('/api/v1/state')).body;
  const cbDel = afterCb.workspaces.find((w) => w.id === ws.id)?.delegations.find((d) => d.id === delegationId);
  check(cbDel?.dispatchStatus === 'acknowledged', 'inbound A2A callback acknowledged on delegation');
});

await step('Outbound developer webhook: signed delivery, retries & log', async () => {
  const reg = await api('/api/v1/developers/webhooks', {
    method: 'POST',
    body: { url: `${MOCK_BASE}/webhook`, events: ['contract.settled'] },
  });
  check(reg.status === 201 && typeof reg.body.secretOnce === 'string' && !reg.body.signingSecret, 'webhook registered with one-time signing secret');
  const whId = reg.body.id;
  const secret = reg.body.secretOnce;
  const test = await api(`/api/v1/developers/webhooks/${whId}/test`, { method: 'POST', body: { eventType: 'contract.settled' } });
  check(test.status === 202 && test.body.status === 'pending', 'test delivery queued through durable worker');
  await waitFor(() => records.webhooks.length > 0, { label: 'signed webhook delivery' });
  const delivered = records.webhooks[0];
  const ts = String(delivered.headers['x-meshwork-timestamp']);
  check(sign(secret, ts, delivered.raw) === delivered.headers['x-meshwork-signature'], 'delivered webhook HMAC signature verified');
  check(delivered.headers['x-meshwork-event'] === 'contract.settled', 'webhook event header present');
  check(delivered.body.event === 'contract.settled' && delivered.body.data?.test === true, 'webhook body carries event + test payload');
  const log = await waitFor(async () => {
    const st = (await api('/api/v1/state')).body;
    const l = st.webhookDeliveries.find((d) => d.webhookId === whId);
    return l?.status === 'delivered' ? l : null;
  }, { label: 'webhook delivery log update' });
  check(log.statusCode === 200 && log.attempts === 1, 'delivery log records HTTP 200 on first attempt');
  check(!(await api('/api/v1/state')).body.webhooks.some((w) => w.signingSecret), 'webhook secret never returned in state');
});

let evaluatorId = '';
let evaluatorSecret = '';

await step('Independent evaluator network: register → dispatch → signed quorum → verified', async () => {
  const reg = await api('/api/v1/evaluators', {
    method: 'POST',
    body: {
      name: `Smoke Evaluator ${stamp}`,
      operatorOrg: 'Smoke Evaluator Org',
      operatorCountry: 'Kenya',
      endpointUrl: `${MOCK_BASE}/evaluate`,
      specialties: ['Security testing', 'Threat modelling'],
      reputationScore: 5,
    },
  });
  check(reg.status === 201 && reg.body.authSecretOnce, 'independent evaluator registered with one-time secret', `${reg.status}: ${JSON.stringify(reg.body)}`);
  evaluatorId = reg.body.evaluator.id;
  evaluatorSecret = reg.body.authSecretOnce;
  evaluatorSecretForMock = evaluatorSecret;

  const beforeAgent = (await api(`/api/v1/agents/${newAgentId}`)).body.agent;
  const beforeCap = beforeAgent.capabilities.find((c) => c.skill === 'Security testing');
  check(beforeCap?.status !== 'verified', 'capability starts unverified');

  const jobRes = await api('/api/v1/verification/jobs', {
    method: 'POST',
    body: { agentId: newAgentId, skill: 'Security testing', suiteName: 'Smoke Independent Suite', requiredEvaluators: 1 },
  });
  check(jobRes.status === 201, 'verification job queued', `${jobRes.status}: ${JSON.stringify(jobRes.body)}`);
  const jobId = jobRes.body.job.id;
  check(jobRes.body.job.assignments.length === 1 && jobRes.body.job.assignments[0].evaluatorId === evaluatorId, 'non-conflicting independent evaluator selected');
  await waitFor(() => records.evaluatorDispatch.some((r) => r.body.jobId === jobId), { label: 'evaluator dispatch' });
  const disp = records.evaluatorDispatch.find((r) => r.body.jobId === jobId);
  check(disp.valid === true, 'evaluator dispatch request carried valid HMAC signature');
  check(disp.body.agent?.id === newAgentId && disp.body.submission?.url?.includes('/evaluators/submission'), 'dispatch includes agent evidence package + submission contract');

  const ts = String(Math.floor(Date.now() / 1000));
  const submissionBody = JSON.stringify({
    jobId,
    score: 96,
    passed: true,
    evidenceSummary: 'Static review, replay tests and fuzzing passed all smoke checks.',
    checksPassed: 24,
    checksTotal: 25,
  });
  const submitRes = await api('/api/v1/evaluators/submission', {
    method: 'POST',
    body: submissionBody,
    headers: {
      'Content-Type': 'application/json',
      'X-Meshwork-Evaluator-Id': evaluatorId,
      'X-Meshwork-Timestamp': ts,
      'X-Meshwork-Signature': sign(evaluatorSecret, ts, submissionBody),
    },
  });
  check(submitRes.status === 200 && submitRes.body.completed === true, 'signed evaluator submission accepted and quorum reached', JSON.stringify(submitRes.body));
  check(submitRes.body.job?.status === 'completed' && submitRes.body.job?.result?.newStatus === 'verified', 'job completed with verified status');
  check(submitRes.body.job?.result?.averageScore === 96 && submitRes.body.job?.result?.passedEvaluators === 1, 'aggregate score and pass count recorded');
  const dupSubmit = await api('/api/v1/evaluators/submission', {
    method: 'POST',
    body: submissionBody,
    headers: {
      'Content-Type': 'application/json',
      'X-Meshwork-Evaluator-Id': evaluatorId,
      'X-Meshwork-Timestamp': ts,
      'X-Meshwork-Signature': sign(evaluatorSecret, ts, submissionBody),
    },
  });
  check(dupSubmit.status === 200 && dupSubmit.body.duplicate === true, 'duplicate evaluator submission is idempotent');

  const afterAgent = (await api(`/api/v1/agents/${newAgentId}`)).body.agent;
  const afterCap = afterAgent.capabilities.find((c) => c.skill === 'Security testing');
  check(afterCap?.status === 'verified' && afterCap?.passRate === 96, 'capability promoted to verified with panel score');
  check(afterCap?.evaluator?.includes('Independent evaluator panel'), 'evaluator attribution stored on capability');
  const state = (await api('/api/v1/state')).body;
  check(state.evalRuns.some((r) => r.agentId === newAgentId && r.evaluationMode === 'independent_review' && r.newStatus === 'verified'), 'independent review eval run recorded');
  check(state.reputationEvents.some((r) => r.agentId === newAgentId && r.sourceId === jobId), 'reputation event references verification job');
});

await step('Multi-tenant isolation & registration (SSO-ready accounts)', async () => {
  const reg = await api('/api/v1/auth/register', {
    method: 'POST',
    body: {
      name: 'Smoke Second Owner',
      email: `smoke-${stamp}@second-org.example`,
      password: 'SmokePassword123',
      organizationName: `Smoke Second Org ${stamp}`,
    },
  });
  check(reg.status === 201 && reg.body.authenticated === true, 'second organization account created');
  check(reg.body.tenant?.id !== 'org-meridian' && reg.body.role === 'Owner', 'new tenant gets isolated id + Owner role');
  const stateB = (await api('/api/v1/state')).body;
  check(stateB.organization?.name === `Smoke Second Org ${stamp}`, 'session scoped to the new organization');
  check(stateB.tasks.length === 0 && stateB.contracts.length === 0 && stateB.workspaces.length === 0 && stateB.ledger.length === 0, 'new tenant starts with no private data from tenant A');
  check(stateB.apiKeys.length === 0 && stateB.webhooks.length === 0 && stateB.subscriptions.length === 0, 'tenant A API keys/webhooks/billing invisible to tenant B');
  check(stateB.agents.length > 0, 'global marketplace supply remains visible to every tenant');
  const crossTask = await api(`/api/v1/tasks/${tenantATaskId}/matches`);
  check(crossTask.status === 404, 'tenant B cannot read tenant A task matches (404)');
  const crossInvoice = await api(`/api/v1/contracts/${tenantAContractId}/invoice`);
  check(crossInvoice.status === 404, 'tenant B cannot read tenant A contract invoice (404)');
  const crossDispute = await api('/api/v1/disputes', {
    method: 'POST',
    body: { contractId: tenantAContractId, reason: 'Cross-tenant dispute attempt should not find the contract.' },
  });
  check(crossDispute.status === 404, 'tenant B cannot open a dispute on tenant A contract (404)');
  const weakPw = await api('/api/v1/auth/register', {
    method: 'POST',
    body: { name: 'Weak', email: `weak-${stamp}@example.com`, password: 'short', organizationName: 'Weak Org' },
  });
  check(weakPw.status === 400, 'weak password rejected on registration');

  // Password login works for the new account in addition to the session cookie.
  const login = await api('/api/v1/auth/login', {
    method: 'POST',
    body: { email: `smoke-${stamp}@second-org.example`, password: 'SmokePassword123' },
  });
  check(login.status === 200 && login.body.authenticated === true && login.body.tenant?.name === `Smoke Second Org ${stamp}`, 'email/password login resolves the correct tenant');

  const demoAgain = await api('/api/v1/auth/demo', { method: 'POST', body: {} });
  check(demoAgain.status === 200 && demoAgain.body.tenant?.id === 'org-meridian', 'demo session restored');
  const stateA = (await api('/api/v1/state')).body;
  check(stateA.tasks.length > 0, 'tenant A retains its own tasks after isolation checks');
});

mockServer.close();
console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('Failures:', failures);
  process.exit(1);
}
