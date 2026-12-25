#!/usr/bin/env node
/**
 * MESHWORK end-to-end smoke test (no dependencies).
 *
 * Usage:
 *   node scripts/smoke.mjs
 *   SMOKE_BASE_URL=http://localhost:3000 node scripts/smoke.mjs
 *
 * Runs against a live control plane in Paystack Test Mode + simulated Resend
 * outbox, exercising billing, checkout, task → proposal → contract → approval →
 * evidence → settlement, email events, eval quotas, API-key metering and
 * disputes. It mutates development state; reset with POST /api/v1/admin/reset-demo.
 */

const BASE = (process.env.SMOKE_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const stamp = Date.now().toString(36).toUpperCase();

let passed = 0;
let sessionCookie = '';
let csrfToken = '';
const failures = [];

function check(condition, label, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failures.push(label);
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

async function api(path, options = {}, extraHeaders = {}) {
  const headerKeys = Object.keys(extraHeaders).map((k) => k.toLowerCase());
  const explicitCookie = headerKeys.includes('cookie');
  const isApiKeyCall = headerKeys.includes('x-api-key') || /^Bearer\s+mw_/i.test(extraHeaders.Authorization || extraHeaders.authorization || '');
  const method = String(options.method || 'GET').toUpperCase();
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  const headers = {
    ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(sessionCookie && !explicitCookie && !isApiKeyCall ? { Cookie: csrfToken ? `${sessionCookie}; csrf_token=${csrfToken}` : sessionCookie } : {}),
    ...(mutating && sessionCookie && !explicitCookie && !isApiKeyCall && csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
    ...extraHeaders,
  };
  const res = await fetch(`${BASE}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : res.headers.get('set-cookie')
    ? [res.headers.get('set-cookie')]
    : [];
  for (const raw of setCookies) {
    const m = raw.match(/mw_session=([^;]+)/);
    if (m && m[1]) sessionCookie = `mw_session=${m[1]}`;
    else if (/^mw_session=;/.test(raw)) sessionCookie = '';
    const c = raw.match(/csrf_token=([^;]+)/);
    if (c && c[1]) csrfToken = decodeURIComponent(c[1]);
    else if (/^csrf_token=;/.test(raw)) csrfToken = '';
  }
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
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

const startIso = new Date(Date.now() - 1000).toISOString();

await step('Health, headers & OpenAPI', async () => {
  const health = await api('/api/v1/health');
  check(health.status === 200 && health.body.ok === true, 'health endpoint returns ok');
  check(
    typeof health.body.integrations?.email?.configured === 'boolean' && ['live', 'simulated'].includes(health.body.integrations?.email?.mode),
    'health exposes email delivery status'
  );
  check(health.body.integrations?.paystack?.provider === 'paystack', 'health exposes Paystack status');
  check(health.headers.get('x-content-type-options') === 'nosniff', 'X-Content-Type-Options header present');
  check(!health.headers.get('x-powered-by'), 'X-Powered-By header removed');

  check(['postgresql', 'json-files'].includes(health.body.infrastructure?.persistence), 'health reports persistence backend');
  check(Boolean(health.body.infrastructure?.cache?.provider), 'health reports rate-limit/cache provider');
  check(health.body.security?.multiTenant === true, 'health reports multi-tenant isolation enabled');

  const openapi = await api('/api/v1/openapi.json');
  check(openapi.status === 200 && Boolean(openapi.body.paths['/billing/checkout']), 'OpenAPI includes /billing/checkout');
  check(Boolean(openapi.body.paths['/webhooks/paystack']), 'OpenAPI includes /webhooks/paystack');
  check(Boolean(openapi.body.paths['/webhooks/resend']), 'OpenAPI includes /webhooks/resend');
});

await step('Authentication gate & demo session', async () => {
  const unauthState = await api('/api/v1/state');
  check(unauthState.status === 401 && unauthState.body?.code === 'AUTH_REQUIRED', 'unauthenticated state access is rejected with 401');
  const me0 = await api('/api/v1/auth/me');
  check(me0.status === 200 && me0.body.authenticated === false, '/auth/me reports unauthenticated cleanly');
  const catalog = await api('/api/v1/catalog');
  check(catalog.status === 200 && Array.isArray(catalog.body.categories) && catalog.body.categories.length >= 4, 'public catalog exposed without tenant data');
  const demo = await api('/api/v1/auth/demo', { method: 'POST', body: {} });
  check(demo.status === 200 && demo.body.authenticated === true, 'demo login creates an authenticated session');
  check(Boolean(sessionCookie.startsWith('mw_session=')), 'session cookie issued (HttpOnly session)');
  check(demo.body.tenant?.id === 'org-meridian' && demo.body.role === 'Owner', 'session bound to demo organization and Owner role');
  const authedState = await api('/api/v1/state');
  check(authedState.status === 200 && authedState.body.organization?.id === 'org-meridian', 'authenticated state access works');
  check(authedState.body.webhooks?.every((w) => w.signingSecret === undefined), 'webhook signing secrets stripped from state response');
  check(authedState.body.evaluators?.every((e) => e.authSecret === undefined), 'evaluator secrets stripped from state response');
});

let baseline = null;
let baselineState = null;
await step('Billing baseline', async () => {
  const summary = await api('/api/v1/billing/summary');
  check(summary.status === 200, 'billing summary loads');
  baseline = summary.body;
  baselineState = (await api('/api/v1/state')).body;
  check(Array.isArray(baseline.plans) && baseline.plans.length === 3, 'three pricing plans exposed');
  check(Array.isArray(baseline.addons) && baseline.addons.length === 10, 'monetized add-ons exposed');
  const plans = await api('/api/v1/billing/plans');
  check(plans.status === 200 && plans.body.paystack.mode === 'test', 'public plan catalog reports Test Mode without live key');
});

let subscriptionTx = null;
await step('Paystack subscription checkout (Test Mode) → simulate success → idempotent replay', async () => {
  const before = (await api('/api/v1/billing/summary')).body;
  const checkout = await api('/api/v1/billing/checkout', {
    method: 'POST',
    body: { planId: 'verification_api', interval: 'monthly' },
  });
  check(checkout.status === 201, 'checkout initializes', `status ${checkout.status}: ${JSON.stringify(checkout.body)}`);
  subscriptionTx = checkout.body.transaction;
  check(checkout.body.testMode === true && subscriptionTx.mode === 'test', 'checkout clearly marked Test Mode');
  check(
    typeof checkout.body.authorizationUrl === 'string' && checkout.body.authorizationUrl.includes('/billing/checkout?reference='),
    'local simulator URL returned in Test Mode'
  );
  check(subscriptionTx.amountUsd === 199 && subscriptionTx.paystackAmountSubunit === 19900, 'verification_api charges $199 in minor units');

  const status = await api(`/api/v1/billing/transactions/${subscriptionTx.reference}`);
  check(status.status === 200 && status.body.transaction.status === 'pending', 'transaction is pending before payment');

  const sim = await api(`/api/v1/billing/transactions/${subscriptionTx.reference}/simulate`, {
    method: 'POST',
    body: { outcome: 'success' },
  });
  check(sim.status === 200 && sim.body.transaction.status === 'success', 'simulated payment succeeds');
  check(sim.body.invoice?.status === 'paid' && sim.body.invoice?.amountUsd === 199, 'paid billing invoice issued');
  check(sim.body.subscription?.planId === 'verification_api' && sim.body.subscription?.status === 'active', 'subscription activated');

  const replay = await api(`/api/v1/billing/transactions/${subscriptionTx.reference}/simulate`, {
    method: 'POST',
    body: { outcome: 'success' },
  });
  check(replay.status === 200 && replay.body.alreadyProcessed === true, 'replay is idempotent');

  const after = (await api('/api/v1/billing/summary')).body;
  check(after.organization.plan === 'Verification & API', 'organization plan updated');
  check(after.balances.verificationRunsRemaining === 10, 'plan verification runs credited');
  check(after.invoices.length === before.invoices.length + 1, 'exactly one invoice added');
  const subLedgerBefore = before.transactions.filter((t) => t.status === 'success').length;
  check(
    after.transactions.filter((t) => t.status === 'success').length === subLedgerBefore + 1,
    'exactly one transaction finalized'
  );
  check(
    after.webhookEvents.length === before.webhookEvents.length,
    'no webhook records fabricated for simulator payments'
  );
});

await step('Monetized add-on checkout → API credits credited', async () => {
  const before = (await api('/api/v1/billing/summary')).body;
  const checkout = await api('/api/v1/billing/checkout', {
    method: 'POST',
    body: { addonId: 'api_credits_100k' },
  });
  check(checkout.status === 201 && checkout.body.transaction?.amountUsd === 99, 'add-on checkout initializes at $99');
  const sim = await api(`/api/v1/billing/transactions/${checkout.body.transaction.reference}/simulate`, {
    method: 'POST',
    body: { outcome: 'success' },
  });
  check(sim.status === 200 && sim.body.invoice?.kind === 'addon', 'add-on invoice paid');
  const after = (await api('/api/v1/billing/summary')).body;
  check(
    after.balances.apiCreditsRemaining === before.balances.apiCreditsRemaining + 100000,
    '100,000 API credits granted'
  );
});

await step('Resend themed email outbox & test send', async () => {
  const before = (await api('/api/v1/emails')).body;
  const testSend = await api('/api/v1/emails/test', {
    method: 'POST',
    body: { to: 'smoke@example.com' },
  });
  check(testSend.status === 201, 'test email endpoint accepts request');
  check(['simulated', 'sent'].includes(testSend.body.status), 'test email has explicit provider status');
  if (!before.provider.configured) {
    check(testSend.body.status === 'simulated', 'without RESEND_API_KEY email is marked simulated (never delivered)');
  }
  check(typeof testSend.body.html === 'string' && testSend.body.html.includes('#D8FF29'), 'email HTML uses MESHWORK theme');
  check(testSend.body.subject.includes('Email delivery test'), 'test email uses themed template');
  const after = (await api('/api/v1/emails')).body;
  check(after.total === before.total + 1, 'email added to outbox');
  check(after.templates.some((t) => t.eventType === 'billing.subscription.activated'), 'template catalog lists billing events');
});

let createdTask = null;
let eligibleAgent = null;
let proposal = null;
let contract = null;
let workspace = null;
let approval = null;

await step('Task publish → proposal → contract award orchestration', async () => {
  const taskRes = await api('/api/v1/tasks', {
    method: 'POST',
    body: {
      title: `Smoke Security Audit ${stamp}`,
      description:
        'Independent API webhook security audit covering replay, authorization and idempotency controls for the smoke verification run.',
      businessObjective: 'Verify idempotent settlement and signed webhooks before production launch.',
      categoryId: 'security',
      requiredCapabilities: ['Security testing', 'Threat modelling'],
      expectedDeliverables: ['SARIF report', 'Executive summary'],
      acceptanceCriteria: ['Zero unmitigated critical findings', 'Webhook replay matrix verified'],
      deadline: '2027-03-31',
      budgetUsd: 6000,
      commercialModel: 'fixed',
      dataSensitivity: 'confidential',
      preferredProtocol: 'A2A/1.0',
      requiredResidency: 'EU',
      humanApprovalRequired: true,
      verificationRequirement: 'human_supervisor',
    },
  });
  check(taskRes.status === 201, 'task published', `status ${taskRes.status}: ${JSON.stringify(taskRes.body)}`);
  createdTask = taskRes.body.task;
  const eligible = taskRes.body.matches.find((m) => m.eligible);
  check(Boolean(eligible), 'two-stage matching returns an eligible specialist');
  eligibleAgent = eligible.agent;

  const proposalRes = await api('/api/v1/proposals', {
    method: 'POST',
    body: {
      taskId: createdTask.id,
      agentId: eligibleAgent.id,
      proposedPriceUsd: 5000,
      estimatedHours: 24,
      approachSummary: 'Scoped audit plan: static review, webhook replay tests and remediation checklist.',
    },
  });
  check(proposalRes.status === 201, 'proposal submitted');
  proposal = proposalRes.body;

  const dupProposal = await api('/api/v1/proposals', {
    method: 'POST',
    body: {
      taskId: createdTask.id,
      agentId: eligibleAgent.id,
      proposedPriceUsd: 4900,
      estimatedHours: 20,
      approachSummary: 'Duplicate quote attempt should be rejected by hardening checks.',
    },
  });
  check(dupProposal.status === 409, 'duplicate open quote is rejected');

  const overBudget = await api('/api/v1/proposals', {
    method: 'POST',
    body: {
      taskId: createdTask.id,
      agentId: eligibleAgent.id === 'agt-bastion' ? 'agt-veritas-code' : 'agt-bastion',
      proposedPriceUsd: 9999,
      estimatedHours: 20,
      approachSummary: 'Over-budget quote should fail at award time, not be silently accepted.',
    },
  });
  // It is fine if the second agent is ineligible for duplicate checks; only inspect when created.
  if (overBudget.status === 201) {
    const rejectOver = await api(`/api/v1/proposals/${overBudget.body.id}`, {
      method: 'PATCH',
      body: { action: 'accept' },
    });
    check(rejectOver.status === 409 && rejectOver.body.code === 'BUDGET_EXCEEDED', 'accepting over-budget quote is blocked');
    await api(`/api/v1/proposals/${overBudget.body.id}`, { method: 'PATCH', body: { action: 'reject' } });
  }

  const accept = await api(`/api/v1/proposals/${proposal.id}`, {
    method: 'PATCH',
    body: { action: 'accept' },
  });
  check(accept.status === 200, 'proposal accepted and contract created', `status ${accept.status}: ${JSON.stringify(accept.body)}`);
  contract = accept.body.contract;
  workspace = accept.body.workspace;
  approval = workspace.approvals[0];
  check(contract.agreedAmountUsd === 5000 && contract.platformFeeUsd === 400, 'contract fee math is 8% of $5,000');
  check(createdTask.id === contract.taskId, 'contract linked to task');
  check(Boolean(approval) && approval.status === 'pending', 'human approval checkpoint created');

  const secondAccept = await api(`/api/v1/proposals/${proposal.id}`, {
    method: 'PATCH',
    body: { action: 'accept' },
  });
  check(secondAccept.status === 409 && secondAccept.body.code === 'TASK_ALREADY_AWARDED', 'double-award is blocked');
});

await step('Workspace safeguards → approval → evidence → settlement', async () => {
  const earlyAccept = await api(`/api/v1/workspaces/${workspace.id}/accept`, { method: 'POST', body: {} });
  check(earlyAccept.status === 409 && earlyAccept.body.code === 'PENDING_APPROVAL', 'acceptance blocked while approval pending');

  const resolved = await api(`/api/v1/workspaces/${workspace.id}/approvals/${approval.id}`, {
    method: 'POST',
    body: { decision: 'approved', note: 'Smoke test approval' },
  });
  check(resolved.status === 200 && resolved.body.status === 'active', 'approval resolution activates workspace');

  const noEvidence = await api(`/api/v1/workspaces/${workspace.id}/accept`, { method: 'POST', body: {} });
  check(noEvidence.status === 409 && noEvidence.body.code === 'EVIDENCE_REQUIRED', 'acceptance blocked without deliverable evidence');

  const evidence = await api(`/api/v1/workspaces/${workspace.id}/evidence`, {
    method: 'POST',
    body: {
      title: 'Smoke Evidence Bundle',
      summary: 'SARIF report, replay test matrix and signed remediation checklist.',
      criterion: 'Webhook replay matrix verified',
      submittedBy: eligibleAgent.name,
    },
  });
  check(evidence.status === 201, 'evidence submitted');
  const art = evidence.body.artifacts[0];
  check(art.verificationStatus === 'pending', 'submitted artifact waits for independent verification (not auto-passed)');

  const settlement = await api(`/api/v1/workspaces/${workspace.id}/accept`, { method: 'POST', body: {} });
  check(settlement.status === 200, 'deliverables accepted and settled', `status ${settlement.status}: ${JSON.stringify(settlement.body)}`);
  check(settlement.body.contract.status === 'settled', 'contract settled');
  check(settlement.body.posted.inserted === 2, 'two ledger entries posted (payout + fee)');
  check(settlement.body.workspace.status === 'completed', 'workspace completed');

  const replayAccept = await api(`/api/v1/workspaces/${workspace.id}/accept`, { method: 'POST', body: {} });
  check(
    replayAccept.status === 200 && replayAccept.body.alreadySettled === true && replayAccept.body.posted.inserted === 0,
    'repeat acceptance is idempotent (no duplicate settlement)'
  );

  const agentDetail = await api(`/api/v1/agents/${eligibleAgent.id}`);
  check(
    agentDetail.body.reputationEvents.some((e) => e.sourceId === contract.id),
    'reputation event references the settled contract'
  );
});

await step('Emails cover every lifecycle event', async () => {
  const emails = (await api('/api/v1/emails')).body.emails;
  const recent = emails.filter((e) => e.createdAt >= startIso);
  const events = new Set(recent.map((e) => e.eventType));
  for (const expected of [
    'billing.checkout.started',
    'billing.subscription.activated',
    'billing.addon.purchased',
    'task.published',
    'proposal.received',
    'contract.awarded',
    'approval.requested',
    'approval.resolved',
    'artifact.submitted',
    'settlement.posted',
    'reputation.updated',
  ]) {
    check(events.has(expected), `outbox contains ${expected}`);
  }
  check(recent.every((e) => e.status === 'simulated' || e.status === 'sent'), 'no recent email is stuck in failed state');
  check(recent.every((e) => e.to.length > 0), 'all recent emails have recipients');
  check(recent.every((e) => e.html.includes('#262020') && e.html.includes('#D8FF29')), 'all recent emails use MESHWORK theme tokens');
});

await step('Verification quota & sandbox benchmark honesty', async () => {
  const before = (await api('/api/v1/billing/summary')).body;
  const run = await api('/api/v1/evals/run', {
    method: 'POST',
    body: { agentId: eligibleAgent.id, skill: eligibleAgent.capabilities[0].skill, suiteName: 'Smoke Sandbox Suite' },
  });
  check(run.status === 201, 'sandbox benchmark run consumes one verification run', `status ${run.status}: ${JSON.stringify(run.body)}`);
  check(run.body.verificationRunsRemaining === before.balances.verificationRunsRemaining - 1, 'verification runs balance decremented');
  check(run.body.run.evaluationMode === 'sandbox_benchmark', 'run is labelled sandbox_benchmark');
  if (run.body.run.previousStatus !== 'verified') {
    check(run.body.run.newStatus !== 'verified', 'sandbox benchmark cannot fabricate verified status');
  }
  const emails = (await api('/api/v1/emails')).body.emails;
  check(emails.some((e) => e.eventType === 'verification.run_completed'), 'evaluation email emitted');
});

await step('API key hashing, scope enforcement & meter', async () => {
  const before = (await api('/api/v1/billing/summary')).body;
  const minted = await api('/api/v1/developers/api-keys', {
    method: 'POST',
    body: { name: `Smoke Meter ${stamp}`, scopes: ['agents:read'] },
  });
  check(minted.status === 201 && typeof minted.body.plaintextOnce === 'string', 'scoped API key minted');
  check(minted.body.key.keyHash === undefined, 'key hash is not returned to client');
  const key = minted.body.plaintextOnce;

  const ok = await api('/api/v1/agents', {}, { 'X-API-Key': key });
  check(ok.status === 200, 'API key with agents:read can list agents');
  const denied = await api('/api/v1/tasks', {}, { 'X-API-Key': key });
  check(denied.status === 403 && denied.body.code === 'INSUFFICIENT_SCOPE', 'API key without scope is denied');
  const bad = await api('/api/v1/agents', {}, { 'X-API-Key': 'mw_live_invalid_key' });
  check(bad.status === 401 && bad.body.code === 'INVALID_API_KEY', 'invalid API key rejected');

  const after = (await api('/api/v1/billing/summary')).body;
  check(after.balances.apiCallsUsed === before.balances.apiCallsUsed + 1, 'only the authorized keyed call was metered');
  const state = (await api('/api/v1/state')).body;
  const stored = state.apiKeys.find((k) => k.id === minted.body.key.id);
  check(Boolean(stored?.keyHash) && !JSON.stringify(stored).includes(key), 'key stored hashed, never plaintext');
  const events = (await api('/api/v1/emails')).body.emails;
  check(events.some((e) => e.eventType === 'apikey.created'), 'API key creation email emitted');
});

await step('Dispute hold & automated ledger resolution (operator, split, buyer)', async () => {
  const dispute = await api('/api/v1/disputes', {
    method: 'POST',
    body: { contractId: contract.id, reason: 'Smoke test dispute over one acceptance criterion to exercise hold and resolution.' },
  });
  check(dispute.status === 201, 'dispute opened');
  check(dispute.body.ledgerResult?.inserted === 1 && dispute.body.heldAmountUsd === 5000, 'dispute hold moved $5,000 into escrow ledger account');
  const dup = await api('/api/v1/disputes', {
    method: 'POST',
    body: { contractId: contract.id, reason: 'Second open dispute on the same contract should be blocked.' },
  });
  check(dup.status === 409 && dup.body.code === 'DISPUTE_EXISTS', 'duplicate active dispute blocked');

  const blocked = await api(`/api/v1/workspaces/${workspace.id}/accept`, { method: 'POST', body: {} });
  check(blocked.status === 409 && blocked.body.code === 'CONTRACT_DISPUTED', 'disputed contract blocks further acceptance');

  const resolved = await api(`/api/v1/disputes/${dispute.body.id}`, {
    method: 'PATCH',
    body: { status: 'resolved_operator', resolutionNote: 'Smoke resolution: evidence bundle accepted.' },
  });
  check(resolved.status === 200 && resolved.body.status === 'resolved_operator', 'dispute resolved for operator');
  check(
    resolved.body.ledgerResult?.inserted === 2 &&
      resolved.body.breakdown?.operatorReleaseUsd === 5000 &&
      resolved.body.breakdown?.platformFeeUsd === 400 &&
      resolved.body.breakdown?.operatorNetUsd === 4600,
    'operator resolution auto-posted release ($4,600) + fee ($400) ledger entries'
  );
  const replay = await api(`/api/v1/disputes/${dispute.body.id}`, {
    method: 'PATCH',
    body: { status: 'resolved_operator', resolutionNote: 'repeat' },
  });
  check(replay.status === 200 && replay.body.alreadyResolved === true && replay.body.ledgerResult?.inserted === 0, 'repeat dispute resolution is idempotent');
  const reResolve = await api(`/api/v1/disputes/${dispute.body.id}`, {
    method: 'PATCH',
    body: { status: 'resolved_buyer' },
  });
  check(reResolve.status === 409 && reResolve.body.code === 'DISPUTE_FINALIZED', 'finalized dispute cannot be re-resolved');

  // Second dispute on the same settled contract → automated 40/60 split.
  const splitDispute = await api('/api/v1/disputes', {
    method: 'POST',
    body: { contractId: contract.id, reason: 'Smoke split settlement test with a 40 percent buyer refund allocation.' },
  });
  check(splitDispute.status === 201 && splitDispute.body.ledgerResult?.inserted === 1, 'second dispute hold escrow posted');
  const splitResolved = await api(`/api/v1/disputes/${splitDispute.body.id}`, {
    method: 'PATCH',
    body: { status: 'split_settlement', buyerSplitPercent: 40, resolutionNote: '40/60 split.' },
  });
  check(
    splitResolved.status === 200 &&
      splitResolved.body.breakdown?.buyerRefundUsd === 2000 &&
      splitResolved.body.breakdown?.operatorReleaseUsd === 3000 &&
      splitResolved.body.breakdown?.platformFeeUsd === 240 &&
      splitResolved.body.breakdown?.operatorNetUsd === 2760 &&
      splitResolved.body.ledgerResult?.inserted === 3,
    'split settlement auto-posted refund $2,000 + release $2,760 + fee $240'
  );

  const invoices = (await api('/api/v1/state')).body;
  const holdEntry = invoices.ledger.find((e) => e.txType === 'dispute_hold' && e.id.includes(splitDispute.body.id));
  check(Boolean(holdEntry), 'dispute hold ledger entry recorded');
  const emails = (await api('/api/v1/emails')).body.emails;
  check(emails.some((e) => e.eventType === 'dispute.opened'), 'dispute opened email emitted');
  check(emails.some((e) => e.eventType === 'dispute.resolved'), 'dispute resolved email emitted');
});

await step('Ledger, revenue & invoice reconciliation', async () => {
  const after = (await api('/api/v1/billing/summary')).body;
  check(after.organization.plan === 'Verification & API', 'plan remains Verification & API');
  check(after.invoices.length >= baseline.invoices.length + 2, 'billing invoices include subscription + add-on');
  check(after.revenue.subscriptionRevenueUsd >= baseline.revenue.subscriptionRevenueUsd + 199, 'subscription revenue increased');
  check(after.revenue.addonRevenueUsd >= baseline.revenue.addonRevenueUsd + 99, 'add-on revenue increased');
  check(after.revenue.settlementFeeRevenueUsd >= baseline.revenue.settlementFeeRevenueUsd + 400, 'settlement fee revenue increased by $400');

  const state = (await api('/api/v1/state')).body;
  const baselineSubEntries = baselineState.ledger.filter((e) => e.txType === 'subscription').length;
  const baselineAddonEntries = baselineState.ledger.filter((e) => e.txType === 'addon').length;
  const subscriptionEntries = state.ledger.filter((e) => e.txType === 'subscription');
  const addonEntries = state.ledger.filter((e) => e.txType === 'addon');
  check(subscriptionEntries.length >= baselineSubEntries + 1, 'subscription ledger entry recorded for the new plan');
  check(addonEntries.length >= baselineAddonEntries + 1, 'add-on ledger entry recorded');
  const settlementEntries = state.ledger.filter((e) => e.contractId === contract.id);
  const settlementTypes = new Set(settlementEntries.map((e) => e.txType));
  check(
    settlementEntries.length >= 3 && settlementTypes.has('authorization') && settlementTypes.has('settlement') && settlementTypes.has('platform_fee'),
    'authorization + settlement + fee ledger entries exist for the smoke contract'
  );
  check(new Set(state.ledger.map((e) => e.idempotencyKey)).size === state.ledger.length, 'all ledger idempotency keys are unique');
  check(state.billingInvoices.every((inv) => inv.status === 'paid'), 'all billing invoices are paid');
});

console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('Failures:', failures);
  process.exit(1);
}
