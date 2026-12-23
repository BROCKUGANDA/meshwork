import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  usdToPaystackAmount,
  verifyPaystackWebhookSignature,
  buildSubscriptionLedgerEntry,
  buildAddonLedgerEntry,
  PAYSTACK_BUSINESS_COUNTRIES,
} from './payments';
import { escapeHtml, renderThemedEmail, verifyResendWebhookSignature, listEmailTemplates } from './email';
import { signHmac, verifyHmacSignature } from './protocols';
import { getBillingAddon } from '../domain/billing';
import { verifyLedgerBalance } from '../domain/engine';

const hex = (buf: Buffer) => buf.toString('hex');

test('Paystack USD conversion uses minor units and rejects missing FX rates', () => {
  assert.equal(usdToPaystackAmount(490, 'USD', { USD: 1 }), 49000);
  assert.equal(usdToPaystackAmount(490, 'NGN', { USD: 1, NGN: 1600 }), 490 * 1600 * 100);
  assert.equal(usdToPaystackAmount(99, 'XOF', { USD: 1, XOF: 600 }), 99 * 600);
  assert.throws(() => usdToPaystackAmount(490, 'KES', { USD: 1 }), /No FX rate configured for KES/);
  assert.throws(() => usdToPaystackAmount(490, 'EUR', { USD: 1 }), /Unsupported Paystack currency/);
});

test('Paystack legacy x-paystack-signature verifies HMAC SHA512 over raw body', () => {
  const raw = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'MW-1' } }));
  const secretKey = 'sk_test_demo_secret_key';
  const sig = hex(crypto.createHmac('sha512', secretKey).update(raw).digest());
  const ok = verifyPaystackWebhookSignature({ rawBody: raw, legacySignature: sig, secretKey });
  assert.equal(ok.valid, true);
  assert.equal(ok.scheme, 'x-paystack-signature');

  const tampered = verifyPaystackWebhookSignature({
    rawBody: Buffer.from(raw.toString().replace('MW-1', 'MW-2')),
    legacySignature: sig,
    secretKey,
  });
  assert.equal(tampered.valid, false);

  const unsigned = verifyPaystackWebhookSignature({ rawBody: raw });
  assert.equal(unsigned.valid, false);
  assert.match(unsigned.reason || '', /Not.*configured|Neither/i);
});

test('Paystack-Signature v2 verifies timestamped signing secret and enforces tolerance', () => {
  const raw = Buffer.from('{"event":"subscription.create","data":{"id":42}}');
  const webhookSecret = 'whsec_test_signing_secret';
  const now = 1_780_000_000;
  const t = now - 10;
  const mac = hex(crypto.createHmac('sha512', webhookSecret).update(`${t}.`).update(raw).digest());
  const header = `t=${t},v1=whk_test_key:${mac}`;

  const ok = verifyPaystackWebhookSignature({
    rawBody: raw,
    paystackSignature: header,
    webhookSecret,
    nowSeconds: now,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.scheme, 'paystack-signature-v2');
  assert.equal(ok.kid, 'whk_test_key');

  const stale = verifyPaystackWebhookSignature({
    rawBody: raw,
    paystackSignature: header,
    webhookSecret,
    nowSeconds: now + 400,
  });
  assert.equal(stale.valid, false);

  const wrongSecret = verifyPaystackWebhookSignature({
    rawBody: raw,
    paystackSignature: header,
    webhookSecret: 'whsec_other',
    nowSeconds: now,
  });
  assert.equal(wrongSecret.valid, false);
});

test('Resend (Svix) webhook signature verification rejects tampering and replay windows', () => {
  const payload = JSON.stringify({ type: 'email.delivered', data: { email_id: 'em_1' } });
  const secretRaw = crypto.randomBytes(24);
  const secret = `whsec_${secretRaw.toString('base64')}`;
  const id = 'msg_123';
  const timestamp = '1780000000';
  const now = 1_780_000_010;
  const sig = crypto
    .createHmac('sha256', secretRaw)
    .update(`${id}.${timestamp}.${payload}`)
    .digest('base64');

  const ok = verifyResendWebhookSignature({
    rawBody: payload,
    id,
    timestamp,
    signature: `v1,${sig} v1,invalid`,
    secret,
    nowSeconds: now,
  });
  assert.equal(ok, true);

  assert.equal(
    verifyResendWebhookSignature({
      rawBody: payload.replace('em_1', 'em_2'),
      id,
      timestamp,
      signature: `v1,${sig}`,
      secret,
      nowSeconds: now,
    }),
    false
  );
  assert.equal(
    verifyResendWebhookSignature({ rawBody: payload, id, timestamp, signature: `v1,${sig}`, secret, toleranceSeconds: 300, nowSeconds: now + 400 }),
    false
  );
  assert.equal(verifyResendWebhookSignature({ rawBody: payload, id, timestamp, signature: undefined, secret }), false);
});

test('outbound A2A / webhook HMAC signing verifies body, timestamp and replay window', () => {
  const secret = 'agent-shared-secret';
  const body = JSON.stringify({ jsonrpc: '2.0', method: 'message/send', params: { text: 'delegated task' } });
  const now = 1_780_000_000;
  const ts = String(now);
  const signature = signHmac(secret, ts, body);
  assert.match(signature, /^sha256=[0-9a-f]{64}$/);
  assert.equal(verifyHmacSignature({ secret, timestamp: ts, rawBody: body, signature, nowSeconds: now + 5 }), true);
  assert.equal(verifyHmacSignature({ secret, timestamp: ts, rawBody: body + ' ', signature, nowSeconds: now + 5 }), false);
  assert.equal(verifyHmacSignature({ secret: 'other', timestamp: ts, rawBody: body, signature, nowSeconds: now + 5 }), false);
  assert.equal(verifyHmacSignature({ secret, timestamp: ts, rawBody: body, signature, nowSeconds: now + 400 }), false);
  assert.equal(verifyHmacSignature({ secret, timestamp: undefined, rawBody: body, signature }), false);
});

test('themed email renderer escapes injected HTML and renders brand tokens', () => {
  assert.equal(escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  const rendered = renderThemedEmail({
    eventType: 'proposal.received',
    resourceId: 'prp-1',
    data: {
      agentName: '<img src=x onerror=alert(1)>',
      price: '5,400',
      hours: 12,
      taskTitle: 'Audit <b>API</b>',
    },
    details: [{ label: 'Task', value: '<script>steal()</script>' }],
  });
  assert.ok(rendered.html.includes('MESHWORK'));
  assert.ok(rendered.html.includes('#D8FF29'));
  assert.ok(rendered.html.includes('#262020'));
  assert.ok(!rendered.html.includes('<script>steal()</script>'));
  assert.ok(!rendered.html.includes('<img src=x'));
  assert.ok(rendered.html.includes('&lt;script&gt;steal()&lt;/script&gt;'));
  assert.ok(rendered.subject.includes('<img src=x onerror=alert(1)>'));
  assert.ok(rendered.text.includes('A specialist submitted a structured quotation'));
  assert.ok(rendered.subject.startsWith('Quotation received'));
});

test('email template catalog covers billing, disputes, delegation and settlement events', () => {
  const events = new Set(listEmailTemplates().map((t) => t.eventType));
  for (const required of [
    'agent.registered',
    'task.published',
    'proposal.received',
    'contract.awarded',
    'delegation.created',
    'approval.requested',
    'artifact.submitted',
    'settlement.posted',
    'dispute.opened',
    'billing.subscription.activated',
    'billing.subscription.renewed',
    'billing.subscription.payment_failed',
    'billing.addon.purchased',
    'email.test',
  ]) {
    assert.ok(events.has(required), `missing template for ${required}`);
  }
});

test('billing ledger entries are idempotency-keyed and balanced', () => {
  const subEntry = buildSubscriptionLedgerEntry({
    invoiceNumber: 'MW-INV-2026-0002',
    planId: 'verification_api',
    planName: 'Verification & API',
    amountUsd: 199,
    interval: 'monthly',
    mode: 'test',
    jurisdiction: 'Global',
    nowIso: '2026-12-23T00:00:00.000Z',
    reference: 'MW-REF-1',
  });
  assert.equal(subEntry.idempotencyKey, 'billing:subscription:MW-INV-2026-0002');
  assert.equal(subEntry.txType, 'subscription');
  assert.equal(subEntry.creditAccount, 'revenue:subscriptions:verification_api');

  const addon = getBillingAddon('api_credits_100k')!;
  const addonEntry = buildAddonLedgerEntry({
    invoiceNumber: 'MW-ADD-2026-0003',
    addon,
    amountUsd: 99,
    mode: 'live',
    jurisdiction: 'Global',
    nowIso: '2026-12-23T00:00:00.000Z',
    reference: 'MW-REF-2',
  });
  assert.equal(addonEntry.txType, 'addon');
  assert.equal(addonEntry.creditAccount, 'liability:unearned_api_credits');
  assert.equal(addonEntry.provider, 'Paystack');
  assert.equal(verifyLedgerBalance([subEntry, addonEntry]).balanced, true);
  assert.ok(PAYSTACK_BUSINESS_COUNTRIES.includes('Kenya'));
  assert.ok(!PAYSTACK_BUSINESS_COUNTRIES.includes('Uganda'));
});
