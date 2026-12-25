#!/usr/bin/env node
/**
 * Signed provider webhook smoke test.
 * Requires a server started with:
 *   PAYSTACK_WEBHOOK_SECRET=whsec_test_secret
 *   RESEND_WEBHOOK_SECRET=whsec_c21va2V0ZXN0c2VjcmV0
 * (no live Paystack secret key so checkout stays in Test Mode).
 */

import crypto from 'node:crypto';

const BASE = (process.env.SMOKE_BASE_URL || 'http://localhost:4318').replace(/\/+$/, '');
const PAYSTACK_SECRET = process.env.SMOKE_PAYSTACK_WEBHOOK_SECRET || 'whsec_test_secret';
const RESEND_SECRET = process.env.SMOKE_RESEND_WEBHOOK_SECRET || 'whsec_c21va2V0ZXN0c2VjcmV0';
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

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method).toUpperCase());
  if (mutating && sessionCookie && !csrfToken) {
    // Warm up the CSRF token cookie with one authenticated GET before mutating.
    const warm = await fetch(`${BASE}/api/v1/state`, { headers: { Cookie: sessionCookie } });
    const warmCookies = typeof warm.headers.getSetCookie === 'function' ? warm.headers.getSetCookie() : [];
    for (const raw of warmCookies) {
      const c = raw.match(/csrf_token=([^;]+)/);
      if (c && c[1]) csrfToken = decodeURIComponent(c[1]);
    }
  }
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined && !headers['Content-Type'] ? { 'Content-Type': 'application/json' } : {}),
      ...(sessionCookie ? { Cookie: csrfToken ? `${sessionCookie}; csrf_token=${csrfToken}` : sessionCookie } : {}),
      ...(mutating && sessionCookie && csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...headers,
    },
    body: body !== undefined ? (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined,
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

function paystackSignature(raw, secret, now = Math.floor(Date.now() / 1000)) {
  const hex = crypto.createHmac('sha512', secret).update(`${now}.`).update(raw).digest('hex');
  return `t=${now},v1=whk_smoke:${hex}`;
}

function resendSignature(raw, secret, id, ts) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const sig = crypto.createHmac('sha256', key).update(`${id}.${ts}.${raw}`).digest('base64');
  return `v1,${sig}`;
}

console.log('▸ Paystack webhook signature verification & subscription lifecycle');
const demo = await api('/api/v1/auth/demo', { method: 'POST', body: {} });
check(demo.status === 200 && demo.body.authenticated === true, 'demo session established for checkout');
const checkout = await api('/api/v1/billing/checkout', {
  method: 'POST',
  body: { planId: 'verification_api', interval: 'monthly' },
});
check(checkout.status === 201, 'test checkout created', JSON.stringify(checkout.body));
const reference = checkout.body.transaction.reference;

// Invalid signature must be rejected
const badRaw = JSON.stringify({ event: 'charge.success', data: { reference } });
const bad = await api('/api/v1/webhooks/paystack', {
  method: 'POST',
  body: badRaw,
  headers: { 'Content-Type': 'application/json', 'Paystack-Signature': `t=${Math.floor(Date.now() / 1000)},v1=whk_smoke:${'0'.repeat(128)}` },
});
check(bad.status === 401 && bad.body?.code === 'INVALID_SIGNATURE', 'invalid Paystack signature rejected');

// Valid signed charge.success
const raw = JSON.stringify({
  event: 'charge.success',
  data: {
    id: 987654 + Math.floor(Math.random() * 1000),
    reference,
    amount: 19900,
    currency: 'USD',
    status: 'success',
    channel: 'card',
    paid_at: new Date().toISOString(),
    gateway_response: 'Successful',
  },
});
const signed = await api('/api/v1/webhooks/paystack', {
  method: 'POST',
  body: raw,
  headers: { 'Content-Type': 'application/json', 'Paystack-Signature': paystackSignature(raw, PAYSTACK_SECRET) },
});
check(signed.status === 200 && signed.body.status === 'processed', 'signed charge.success processed', JSON.stringify(signed.body));
const tx = await api(`/api/v1/billing/transactions/${reference}`);
check(tx.body.transaction.status === 'success', 'transaction finalized');
const summary = (await api('/api/v1/billing/summary')).body;
check(summary.subscription?.planId === 'verification_api', 'subscription active');

// Duplicate delivery must not mutate state
const dup = await api('/api/v1/webhooks/paystack', {
  method: 'POST',
  body: raw,
  headers: { 'Content-Type': 'application/json', 'Paystack-Signature': paystackSignature(raw, PAYSTACK_SECRET) },
});
check(dup.status === 200 && dup.body.duplicate === true, 'duplicate Paystack event acknowledged as duplicate');

// Amount mismatch must not finalize
const checkout2 = await api('/api/v1/billing/checkout', {
  method: 'POST',
  body: { addonId: 'api_credits_100k', email: 'smoke2@example.com' },
});
const ref2 = checkout2.body.transaction.reference;
const mismatchRaw = JSON.stringify({ event: 'charge.success', data: { reference: ref2, amount: 1, currency: 'USD', id: 111 } });
const mismatch = await api('/api/v1/webhooks/paystack', {
  method: 'POST',
  body: mismatchRaw,
  headers: { 'Content-Type': 'application/json', 'Paystack-Signature': paystackSignature(mismatchRaw, PAYSTACK_SECRET) },
});
check((mismatch.status === 200 && mismatch.body.status === 'error') || mismatch.status === 500, 'amount mismatch recorded as error, not processed (retryable 500)');
const tx2 = await api(`/api/v1/billing/transactions/${ref2}`);
check(tx2.body.transaction.status === 'pending', 'mismatched transaction stays pending');

// subscription.create attaches Paystack codes
const subRaw = JSON.stringify({
  event: 'subscription.create',
  data: {
    id: 555,
    subscription_code: `SUB_smoke_${stamp}`,
    email_token: 'email_token_smoke',
    plan: { plan_code: 'PLN_smoke' },
    next_payment_date: new Date(Date.now() + 30 * 86400000).toISOString(),
  },
});
const subCreate = await api('/api/v1/webhooks/paystack', {
  method: 'POST',
  body: subRaw,
  headers: { 'Content-Type': 'application/json', 'Paystack-Signature': paystackSignature(subRaw, PAYSTACK_SECRET) },
});
check(subCreate.status === 200 && subCreate.body.status === 'processed', 'subscription.create links Paystack subscription code');

// subscription.not_renew schedules cancellation
const nonRenewRaw = JSON.stringify({ event: 'subscription.not_renew', data: { subscription_code: `SUB_smoke_${stamp}` } });
const nonRenew = await api('/api/v1/webhooks/paystack', {
  method: 'POST',
  body: nonRenewRaw,
  headers: { 'Content-Type': 'application/json', 'Paystack-Signature': paystackSignature(nonRenewRaw, PAYSTACK_SECRET) },
});
check(nonRenew.status === 200 && nonRenew.body.status === 'processed', 'subscription.not_renew processed');

// Stale signature outside tolerance
const staleNow = Math.floor(Date.now() / 1000) - 1000;
const stale = await api('/api/v1/webhooks/paystack', {
  method: 'POST',
  body: raw,
  headers: { 'Content-Type': 'application/json', 'Paystack-Signature': paystackSignature(raw, PAYSTACK_SECRET, staleNow) },
});
check(stale.status === 401, 'stale Paystack signature rejected (replay window)');

console.log('\n▸ Resend webhook (Svix signature)');
const resendRaw = JSON.stringify({ type: 'email.delivered', data: { email_id: 'em_nonexistent_smoke', to: ['x@example.com'] } });
const rId = `msg_${stamp}`;
const rTs = String(Math.floor(Date.now() / 1000));
const resendOk = await api('/api/v1/webhooks/resend', {
  method: 'POST',
  body: resendRaw,
  headers: {
    'Content-Type': 'application/json',
    'svix-id': rId,
    'svix-timestamp': rTs,
    'svix-signature': resendSignature(resendRaw, RESEND_SECRET, rId, rTs),
  },
});
check(resendOk.status === 200 && resendOk.body.received === true, 'signed Resend webhook accepted');
const resendBad = await api('/api/v1/webhooks/resend', {
  method: 'POST',
  body: resendRaw,
  headers: {
    'Content-Type': 'application/json',
    'svix-id': rId,
    'svix-timestamp': rTs,
    'svix-signature': 'v1,invalid',
  },
});
check(resendBad.status === 401, 'invalid Resend signature rejected');

console.log(`\n${passed} checks passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('Failures:', failures);
  process.exit(1);
}
