#!/usr/bin/env node
/**
 * Platform smoke test for:
 *  - pgvector semantic search (real PostgreSQL vector extension)
 *  - MinIO/S3 object storage upload + authenticated download + indexing
 *  - Operator payouts via Paystack Transfers (mock Paystack API) + fallback rail
 *
 * Server prerequisites:
 *   PostgreSQL with pgvector, Redis, MinIO running.
 *   PAYSTACK_BASE_URL=http://127.0.0.1:47998
 *   PAYSTACK_SECRET_KEY=sk_test_mock_paystack_payouts
 *   PAYSTACK_PAYOUTS_ENABLED=true
 *   PAYSTACK_FX_RATES={"KES":129}
 *   PAYSTACK_WEBHOOK_SECRET=whsec_payout_test
 *   S3_ENDPOINT / S3_ACCESS_KEY / S3_SECRET_KEY / S3_BUCKET
 */

import http from 'node:http';
import crypto from 'node:crypto';

const BASE = (process.env.SMOKE_BASE_URL || 'http://localhost:4331').replace(/\/+$/, '');
const MOCK_PORT = Number(process.env.SMOKE_PAYSTACK_PORT || 47998);
const WEBHOOK_SECRET = process.env.SMOKE_PAYSTACK_WEBHOOK_SECRET || 'whsec_payout_test';
const stamp = Date.now().toString(36).toUpperCase();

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- mock Paystack API (transfer recipient + transfer) ----------
const paystackCalls = { recipients: [], transfers: [] };
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}
let transferCounter = 0;
const mockPaystack = http.createServer(async (req, res) => {
  const raw = await readBody(req);
  const body = raw ? JSON.parse(raw) : {};
  const json = (status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  if (req.method === 'POST' && req.url === '/transferrecipient') {
    paystackCalls.recipients.push(body);
    return json(200, {
      status: true,
      message: 'Recipient created',
      data: {
        recipient_code: `RCP_mock_${paystackCalls.recipients.length}`,
        type: body.type,
        name: body.name,
        currency: body.currency,
        details: { account_number: body.account_number, bank_code: body.bank_code || null },
      },
    });
  }
  if (req.method === 'POST' && req.url === '/transfer') {
    paystackCalls.transfers.push(body);
    transferCounter += 1;
    return json(200, {
      status: true,
      message: 'Transfer has been queued',
      data: {
        transfer_code: `TRF_mock_${transferCounter}`,
        reference: body.reference,
        amount: body.amount,
        currency: 'KES',
        status: 'pending',
        id: 9000 + transferCounter,
      },
    });
  }
  if (req.method === 'POST' && req.url === '/plan') {
    return json(200, { status: true, data: { plan_code: 'PLN_mock' } });
  }
  json(404, { status: false, message: `Mock Paystack: unhandled ${req.method} ${req.url}` });
});
await new Promise((resolve) => mockPaystack.listen(MOCK_PORT, '127.0.0.1', resolve));

async function api(path, { method = 'GET', body, headers = {}, rawBody } = {}) {
  const useCookie = sessionCookie && !headers['X-API-Key'] && !headers['x-api-key'] && !headers['X-Test-No-Cookie'];
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method).toUpperCase());
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined && !headers['Content-Type'] ? { 'Content-Type': 'application/json' } : {}),
      ...(useCookie ? { Cookie: csrfToken ? `${sessionCookie}; csrf_token=${csrfToken}` : sessionCookie } : {}),
      ...(mutating && useCookie && csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...headers,
    },
    body: rawBody !== undefined ? rawBody : body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const m = raw.match(/mw_session=([^;]+)/);
    if (m && m[1]) sessionCookie = `mw_session=${m[1]}`;
    const c = raw.match(/csrf_token=([^;]+)/);
    if (c && c[1]) csrfToken = decodeURIComponent(c[1]);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  let parsed = null;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, buffer, headers: res.headers };
}

async function waitFor(fn, { timeoutMs = 6000, intervalMs = 120, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await fn();
    if (r) return r;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function paystackV2Signature(raw, secret, now = Math.floor(Date.now() / 1000)) {
  const hex = crypto.createHmac('sha512', secret).update(`${now}.`).update(raw).digest('hex');
  return `t=${now},v1=whk_smoke:${hex}`;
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

let wsForUpload = null;
let uploadedArtifact = null;
let uploadedBytes = null;

await step('Infrastructure health & authentication', async () => {
  const health = await api('/api/v1/health');
  check(health.status === 200, 'health endpoint reachable');
  check(health.body.infrastructure?.persistence === 'postgresql', 'persistence is PostgreSQL');
  check(health.body.infrastructure?.cache?.provider === 'redis' && health.body.infrastructure?.cache?.connected === true, 'cache/rate-limit is Redis');
  check(health.body.infrastructure?.search?.engine === 'pgvector' && health.body.infrastructure?.search?.pgvectorExtension === true, 'semantic search engine is pgvector', JSON.stringify(health.body.infrastructure?.search));
  check(health.body.infrastructure?.storage?.provider === 'minio' && health.body.infrastructure?.storage?.connected === true, 'object storage is MinIO and connected', JSON.stringify(health.body.infrastructure?.storage));
  const demo = await api('/api/v1/auth/demo', { method: 'POST', body: {} });
  check(demo.status === 200 && Boolean(sessionCookie), 'demo session established');
  const state = (await api('/api/v1/state')).body;
  wsForUpload = state.workspaces.find((w) => w.status !== 'completed') || state.workspaces[0];
  check(Boolean(wsForUpload), 'workspace available for deliverable upload');
});

await step('pgvector semantic search: indexing & relevance', async () => {
  const status = await api('/api/v1/search/status');
  check(status.status === 200 && status.body.engine === 'pgvector' && status.body.embeddingDimensions === 256, 'search status reports pgvector + 256 dims');

  const reindex = await api('/api/v1/search/reindex', { method: 'POST', body: {} });
  check(reindex.status === 200 && reindex.body.engine === 'pgvector' && reindex.body.tasks >= 3 && reindex.body.agentsIndexed >= 7, 'reindex built pgvector embeddings for agents, tasks and artifacts', JSON.stringify(reindex.body));

  const agentSearch = await api('/api/v1/search?q=quantitative%20statistical%20model%20monte%20carlo&type=agent&limit=5');
  check(agentSearch.status === 200 && agentSearch.body.engine === 'pgvector', 'agent search executed via pgvector');
  check(agentSearch.body.results?.length > 0 && agentSearch.body.results.every((r) => r.entityType === 'agent'), 'agent search returns only agents');
  check(agentSearch.body.results?.some((r) => r.title.toLowerCase().includes('nile')), 'statistical query ranks Nile Quant highly', JSON.stringify(agentSearch.body.results?.map((r) => [r.title, r.similarity])));
  check(agentSearch.body.results?.[0]?.similarity > 0.05, 'similarity score is positive');

  const taskSearch = await api('/api/v1/search?q=webhook%20replay%20security%20audit%20payment%20api&type=task&limit=5');
  check(taskSearch.status === 200 && taskSearch.body.results?.length > 0, 'task semantic search returns results');
  check(taskSearch.body.results?.some((r) => r.entityType === 'task' && r.route.startsWith('/app/tasks/')), 'task results include navigable task route');
});

await step('MinIO object storage: multipart deliverable upload, SHA-256 evidence & download', async () => {
  const content = Buffer.from(
    `MESHWORK binary deliverable smoke test ${stamp}\nLiquidity stress test workbook with scenario tables and reproducibility notes.\n`
  );
  uploadedBytes = content;
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/plain' }), 'liquidity-stress-workbook.txt');
  form.append('title', `Liquidity Stress Workbook ${stamp}`);
  form.append('summary', 'Liquidity stress test workbook with scenario outputs and reproducibility notes.');
  form.append('criterion', 'Deliverable bytes match recorded SHA-256');
  form.append('submittedBy', 'Smoke Operator');
  const res = await fetch(`${BASE}/api/v1/workspaces/${wsForUpload.id}/artifacts`, {
    method: 'POST',
    headers: { Cookie: csrfToken ? `${sessionCookie}; csrf_token=${csrfToken}` : sessionCookie, ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}) },
    body: form,
  });
  const body = await res.json().catch(() => ({}));
  check(res.status === 201, 'multipart upload accepted', `${res.status}: ${JSON.stringify(body)}`);
  uploadedArtifact = body.artifact;
  const expectedSha = crypto.createHash('sha256').update(content).digest('hex');
  check(uploadedArtifact?.storageProvider === 'minio' && typeof uploadedArtifact?.storageKey === 'string' && uploadedArtifact.storageKey.startsWith('tenants/'), 'artifact stored in MinIO with tenant-scoped key');
  check(uploadedArtifact?.sizeBytes === content.length && body.storage?.sha256 === expectedSha, 'stored byte length and SHA-256 match uploaded content');
  check(body.evidence?.checkType === 'integrity_hash' && body.evidence?.result === 'passed' && body.evidence?.notes.includes(expectedSha), 'integrity evidence records full SHA-256');
  check(body.workspace?.status === 'in_verification', 'workspace moved to in_verification');

  const stateAfter = (await api('/api/v1/state')).body;
  const ws = stateAfter.workspaces.find((w) => w.id === wsForUpload.id);
  check(ws?.artifacts.some((a) => a.id === uploadedArtifact.id && a.storageKey === uploadedArtifact.storageKey), 'artifact metadata persisted in tenant state');

  const dl = await api(`/api/v1/workspaces/${wsForUpload.id}/artifacts/${uploadedArtifact.id}/download`);
  check(dl.status === 200 && dl.buffer.equals(content), 'authenticated download returns exact stored bytes');
  check((dl.headers.get('content-disposition') || '').includes('attachment'), 'download sets attachment disposition');

  // Artifact becomes searchable via pgvector
  const artSearch = await api(`/api/v1/search?q=liquidity%20stress%20workbook%20${encodeURIComponent(stamp.toLowerCase())}&type=artifact&limit=5`);
  check(artSearch.status === 200 && artSearch.body.results?.some((r) => r.entityType === 'artifact' && r.entityId === `${wsForUpload.id}:${uploadedArtifact.id}`), 'uploaded artifact indexed and found via pgvector', JSON.stringify(artSearch.body.results?.map((r) => [r.title, r.similarity])));
  check(artSearch.body.results?.[0]?.route === `/app/workspaces/${wsForUpload.id}`, 'artifact result routes to its workspace');
});

await step('Multi-tenant semantic isolation', async () => {
  const reg = await api('/api/v1/auth/register', {
    method: 'POST',
    body: {
      name: 'Vector Isolation Owner',
      email: `vector-${stamp}@second-org.example`,
      password: 'VectorPassword123',
      organizationName: `Vector Second Org ${stamp}`,
    },
  });
  check(reg.status === 201, 'second tenant session created');
  const tenantTaskSearch = await api('/api/v1/search?q=webhook%20replay%20security%20audit&type=task&limit=5');
  check(tenantTaskSearch.status === 200 && tenantTaskSearch.body.results?.length === 0, 'tenant B cannot semantically retrieve tenant A tasks');
  const tenantArtSearch = await api('/api/v1/search?q=liquidity%20stress%20workbook&type=artifact&limit=5');
  check(tenantArtSearch.status === 200 && tenantArtSearch.body.results?.length === 0, 'tenant B cannot semantically retrieve tenant A artifacts');
  const agentSearch = await api('/api/v1/search?q=security%20audit&type=agent&limit=5');
  check(agentSearch.body.results?.length > 0, 'global agent marketplace remains searchable across tenants');
  const demo = await api('/api/v1/auth/demo', { method: 'POST', body: {} });
  check(demo.status === 200, 'demo session restored');
});

let paystackAccountId = '';
let paystackPayoutId = '';
let mockedTransfer = null;

await step('Paystack operator payout: recipient, transfer initiation & signed transfer.success ledger', async () => {
  const state = (await api('/api/v1/state')).body;
  const settled = state.contracts.filter((c) => c.status === 'settled');
  check(settled.length >= 2, 'at least two settled contracts available in seed');
  const contractPaystack = settled[0];
  const contractFallback = settled[1];

  const acct = await api('/api/v1/payouts/accounts', {
    method: 'POST',
    body: {
      operatorName: contractPaystack.operatorName,
      country: 'Kenya',
      recipientType: 'kepss',
      accountName: `${contractPaystack.operatorName} Payout`,
      accountNumber: '1234567890',
      bankCode: '01',
    },
  });
  check(acct.status === 201 && acct.body.account?.provider === 'paystack' && acct.body.account?.status === 'active' && acct.body.account?.recipientCode === 'RCP_mock_1', 'Paystack transfer recipient created via mock API (KES kepss)', JSON.stringify(acct.body));
  paystackAccountId = acct.body.account.id;
  check(paystackCalls.recipients.length === 1 && paystackCalls.recipients[0].currency === 'KES' && paystackCalls.recipients[0].type === 'kepss', 'recipient request used KES/kepss');

  // Fallback corridor (Uganda) → provider-independent rail, no Paystack call.
  const fallbackAcct = await api('/api/v1/payouts/accounts', {
    method: 'POST',
    body: {
      operatorName: contractFallback.operatorName,
      country: 'Uganda',
      recipientType: 'bank_wire',
      accountName: `${contractFallback.operatorName} Uganda`,
      accountNumber: 'UG123456789',
      currency: 'USD',
    },
  });
  check(fallbackAcct.status === 201 && fallbackAcct.body.account?.provider === 'regional_partner' && fallbackAcct.body.account?.status === 'manual_required', 'Uganda operator account routes to provider-independent regional partner');
  check(paystackCalls.recipients.length === 1, 'unsupported corridor never calls Paystack recipient API');

  const payoutRes = await api('/api/v1/payouts', {
    method: 'POST',
    body: { contractId: contractPaystack.id, payoutAccountId: paystackAccountId },
  });
  check(payoutRes.status === 201 && payoutRes.body.payout?.status === 'processing', 'Paystack payout initiated and awaiting webhook', `${payoutRes.status}: ${JSON.stringify(payoutRes.body)}`);
  paystackPayoutId = payoutRes.body.payout.id;
  mockedTransfer = paystackCalls.transfers[0];
  const expectedMinor = Math.round(contractPaystack.operatorPayoutUsd * 129 * 100);
  check(mockedTransfer?.amount === expectedMinor && payoutRes.body.payout?.amountMinor === expectedMinor, 'USD→KES conversion uses PAYSTACK_FX_RATES and minor units', `${mockedTransfer?.amount} vs ${expectedMinor}`);
  check(mockedTransfer?.recipient === 'RCP_mock_1' && mockedTransfer?.reference === paystackPayoutId, 'transfer request uses recipient code + payout reference');
  check(payoutRes.body.paystack?.transferCode === 'TRF_mock_1', 'Paystack transfer code stored');

  const beforeWebhook = (await api('/api/v1/state')).body;
  check(beforeWebhook.payoutRecords.find((p) => p.id === paystackPayoutId)?.status === 'processing', 'payout is processing before webhook');
  check(!beforeWebhook.ledger.some((e) => e.idempotencyKey === `payout:${paystackPayoutId}:paid`), 'payout ledger entry not posted before confirmation');

  const raw = JSON.stringify({
    event: 'transfer.success',
    data: {
      id: 9001,
      transfer_code: 'TRF_mock_1',
      reference: paystackPayoutId,
      amount: expectedMinor,
      currency: 'KES',
      status: 'success',
      reason: 'successful',
    },
  });
  const hook = await api('/api/v1/webhooks/paystack', {
    method: 'POST',
    body: raw,
    headers: { 'Content-Type': 'application/json', 'Paystack-Signature': paystackV2Signature(raw, WEBHOOK_SECRET) },
  });
  check(hook.status === 200 && hook.body.status === 'processed', 'signed transfer.success webhook processed', JSON.stringify(hook.body));
  const after = (await api('/api/v1/state')).body;
  const paidPayout = after.payoutRecords.find((p) => p.id === paystackPayoutId);
  check(paidPayout?.status === 'paid' && Boolean(paidPayout?.completedAt), 'payout marked paid');
  const ledgerEntry = after.ledger.find((e) => e.idempotencyKey === `payout:${paystackPayoutId}:paid`);
  check(ledgerEntry && ledgerEntry.txType === 'payout' && ledgerEntry.amountUsd === contractPaystack.operatorPayoutUsd && ledgerEntry.debitAccount.startsWith('payable:operator:') && ledgerEntry.creditAccount === 'asset:paystack_clearing', 'payout ledger entry posted (payable → Paystack clearing)');
  check(after.emailOutbox.some((e) => e.eventType === 'payout.paid' && e.resourceId === paystackPayoutId), 'payout.paid email emitted');
  const duplicateHook = await api('/api/v1/webhooks/paystack', {
    method: 'POST',
    body: raw,
    headers: { 'Content-Type': 'application/json', 'Paystack-Signature': paystackV2Signature(raw, WEBHOOK_SECRET) },
  });
  check(duplicateHook.status === 200 && duplicateHook.body.status === 'duplicate', 'duplicate transfer webhook acknowledged without mutation');
  const afterDup = (await api('/api/v1/state')).body;
  check(afterDup.ledger.filter((e) => e.idempotencyKey === `payout:${paystackPayoutId}:paid`).length === 1, 'payout ledger entry posted exactly once');

  const again = await api('/api/v1/payouts', { method: 'POST', body: { contractId: contractPaystack.id, payoutAccountId: paystackAccountId } });
  check(again.status === 409 && again.body.code === 'ALREADY_PAID_OUT', 'repeat payout for fully paid contract blocked');

  // Fallback corridor payout record (manual rail)
  const fallbackPayout = await api('/api/v1/payouts', {
    method: 'POST',
    body: { contractId: contractFallback.id, payoutAccountId: fallbackAcct.body.account.id },
  });
  check(fallbackPayout.status === 201 && fallbackPayout.body.payout?.status === 'manual_required' && fallbackPayout.body.payout?.provider === 'regional_partner', 'unupported corridor payout queued as manual_required (no auto transfer)');
  check(paystackCalls.transfers.length === 1, 'fallback payout never calls Paystack transfers');
  const stateAfterFallback = (await api('/api/v1/state')).body;
  check(stateAfterFallback.emailOutbox.some((e) => e.eventType === 'payout.manual_required' && e.resourceId === fallbackPayout.body.payout.id), 'payout.manual_required email emitted');
});

mockPaystack.close();
console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('Failures:', failures);
  process.exit(1);
}
