/**
 * MESHWORK Paystack Adapter
 *
 * Provider-independent boundary for commercial billing (subscriptions and
 * add-ons). Paystack is the live checkout provider for MESHWORK plans when
 * PAYSTACK_SECRET_KEY is configured; otherwise a clearly-marked Test Mode
 * simulator is used so the full billing lifecycle can be exercised without
 * pretending a real payment occurred.
 *
 * Docs referenced:
 *  - POST https://api.paystack.co/transaction/initialize
 *  - GET  https://api.paystack.co/transaction/verify/:reference
 *  - POST https://api.paystack.co/plan
 *  - GET  https://api.paystack.co/subscription/:code/manage/link
 *  - POST https://api.paystack.co/subscription/disable
 *  - Webhooks: Paystack-Signature (v2, t + v1 kid:hex) and x-paystack-signature (HMAC SHA512)
 */

import crypto from 'crypto';
import type { BillingAddon, BillingPlanId, LedgerEntry } from '../domain/types';

export function getPaystackBaseUrl(): string {
  return (process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co').replace(/\/+$/, '');
}

export const PAYSTACK_SUPPORTED_CURRENCIES = ['USD', 'NGN', 'KES', 'GHS', 'ZAR', 'XOF'] as const;
export const PAYSTACK_TRANSFER_CURRENCIES = ['NGN', 'GHS', 'KES', 'ZAR'] as const;
const ZERO_DECIMAL_CURRENCIES = new Set(['XOF']);

/** Countries where Paystack can onboard businesses (not a payout promise for operators). */
export const PAYSTACK_BUSINESS_COUNTRIES = ['Nigeria', 'Ghana', 'Kenya', 'South Africa', "Côte d'Ivoire"];

export interface PaystackConfig {
  configured: boolean;
  mode: 'live' | 'test';
  currency: string;
  fxRates: Record<string, number>;
  baseUrl: string;
  webhookPath: string;
  webhookSecretConfigured: boolean;
  payoutsEnabled: boolean;
}

function parseFxRates(): Record<string, number> {
  const rates: Record<string, number> = { USD: 1 };
  const raw = (process.env.PAYSTACK_FX_RATES || '').trim();
  if (!raw) return rates;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const [cur, value] of Object.entries(parsed)) {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) rates[cur.toUpperCase()] = n;
    }
  } catch {
    // Ignore malformed FX JSON; non-USD checkout will be rejected until configured.
  }
  return rates;
}

export function getPaystackConfig(): PaystackConfig {
  const key = (process.env.PAYSTACK_SECRET_KEY || '').trim();
  const placeholder = !key || /^sk_test_x+$/i.test(key) || key === 'MY_PAYSTACK_SECRET_KEY';
  const forceTest = (process.env.PAYSTACK_FORCE_TEST || '').toLowerCase() === 'true';
  const configured = !placeholder && !forceTest;
  const currency = (process.env.PAYSTACK_CURRENCY || 'USD').trim().toUpperCase();
  return {
    configured,
    mode: configured ? 'live' : 'test',
    currency: PAYSTACK_SUPPORTED_CURRENCIES.includes(currency as never) ? currency : 'USD',
    fxRates: parseFxRates(),
    baseUrl: getPaystackBaseUrl(),
    webhookPath: '/api/v1/webhooks/paystack',
    webhookSecretConfigured: Boolean((process.env.PAYSTACK_WEBHOOK_SECRET || '').trim()),
    payoutsEnabled: (process.env.PAYSTACK_PAYOUTS_ENABLED || '').toLowerCase() === 'true',
  };
}

export function getPaystackPublicStatus() {
  const cfg = getPaystackConfig();
  return {
    provider: 'paystack' as const,
    configured: cfg.configured,
    mode: cfg.mode,
    modeLabel: cfg.mode === 'live' ? 'Live' : 'Test Mode',
    currency: cfg.currency,
    supportedCurrencies: PAYSTACK_SUPPORTED_CURRENCIES,
    businessCountries: PAYSTACK_BUSINESS_COUNTRIES,
    webhookPath: cfg.webhookPath,
    webhookSignatureConfigured: cfg.webhookSecretConfigured,
    publicKey: process.env.PAYSTACK_PUBLIC_KEY || null,
    note:
      cfg.mode === 'live'
        ? 'Paystack live checkout is enabled. Subscription renewals and receipts are driven by signed Paystack webhooks.'
        : 'Paystack Test Mode is active because PAYSTACK_SECRET_KEY is not configured (or PAYSTACK_FORCE_TEST=true). Checkout runs through a local simulator and never contacts Paystack or charges a card.',
    fxRatesConfigured: Object.keys(cfg.fxRates).filter((c) => c !== 'USD'),
    payoutsEnabled: cfg.payoutsEnabled && cfg.configured,
    payoutCurrencies: PAYSTACK_TRANSFER_CURRENCIES,
  };
}

/** Convert a USD price into Paystack's integer subunit for the configured currency. */
export function usdToPaystackAmount(amountUsd: number, currency: string, fxRates: Record<string, number>): number {
  const cur = currency.toUpperCase();
  if (!PAYSTACK_SUPPORTED_CURRENCIES.includes(cur as never)) {
    throw new Error(`Unsupported Paystack currency "${currency}".`);
  }
  const rate = cur === 'USD' ? 1 : fxRates[cur];
  if (!rate || !Number.isFinite(rate) || rate <= 0) {
    throw new Error(
      `No FX rate configured for ${cur}. Set PAYSTACK_FX_RATES (JSON, units per USD) or use PAYSTACK_CURRENCY=USD.`
    );
  }
  const factor = ZERO_DECIMAL_CURRENCIES.has(cur) ? 1 : 100;
  return Math.round(amountUsd * rate * factor);
}

export class PaystackApiError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = 'PaystackApiError';
    this.statusCode = statusCode;
  }
}

async function paystackRequest<T>(
  path: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>
): Promise<T> {
  const cfg = getPaystackConfig();
  const key = (process.env.PAYSTACK_SECRET_KEY || '').trim();
  if (!cfg.configured || !key) {
    throw new PaystackApiError('Paystack live mode is not configured. Set PAYSTACK_SECRET_KEY.', 503);
  }
  let response: globalThis.Response;
  try {
    response = await fetch(`${getPaystackBaseUrl()}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new PaystackApiError(
      err instanceof Error ? `Paystack network error: ${err.message}` : 'Paystack network error',
      504
    );
  }
  const text = await response.text();
  let parsed: { status?: boolean; message?: string; data?: T } = {};
  try {
    parsed = text ? (JSON.parse(text) as typeof parsed) : {};
  } catch {
    parsed = {};
  }
  if (!response.ok || parsed.status === false) {
    throw new PaystackApiError(
      parsed.message || `Paystack request failed (HTTP ${response.status})`,
      response.status >= 400 && response.status < 500 ? response.status : 502
    );
  }
  return (parsed.data ?? ({} as T)) as T;
}

export interface PaystackInitializeResult {
  authorization_url: string;
  access_code: string;
  reference: string;
}

export async function paystackInitializeTransaction(params: {
  email: string;
  amountSubunit: number;
  currency: string;
  reference: string;
  callbackUrl: string;
  planCode?: string;
  metadata?: Record<string, unknown>;
}): Promise<PaystackInitializeResult> {
  const payload: Record<string, unknown> = {
    email: params.email,
    amount: String(params.amountSubunit),
    currency: params.currency,
    reference: params.reference,
    callback_url: params.callbackUrl,
    metadata: params.metadata || {},
  };
  if (params.planCode) payload.plan = params.planCode;
  return paystackRequest<PaystackInitializeResult>('/transaction/initialize', 'POST', payload);
}

export interface PaystackVerifyResult {
  id: number;
  status: string;
  reference: string;
  amount: number;
  currency: string;
  channel?: string;
  paid_at?: string;
  gateway_response?: string;
  customer?: { email?: string; customer_code?: string };
  plan?: string | { plan_code?: string } | null;
  metadata?: string | Record<string, unknown> | null;
}

export async function paystackVerifyTransaction(reference: string): Promise<PaystackVerifyResult> {
  return paystackRequest<PaystackVerifyResult>(
    `/transaction/verify/${encodeURIComponent(reference)}`,
    'GET'
  );
}

export async function paystackCreatePlan(params: {
  name: string;
  interval: 'monthly' | 'annual';
  amountSubunit: number;
  currency: string;
}): Promise<{ plan_code: string; name: string; amount: number; interval: string; currency: string }> {
  return paystackRequest('/plan', 'POST', {
    name: params.name,
    // Paystack's plan interval vocabulary uses "annually", not "annual".
    interval: params.interval === 'annual' ? 'annually' : 'monthly',
    amount: params.amountSubunit,
    currency: params.currency,
  });
}

export async function paystackSubscriptionManageLink(code: string): Promise<{ link: string }> {
  return paystackRequest(`/subscription/${encodeURIComponent(code)}/manage/link`, 'GET');
}

export async function paystackDisableSubscription(params: {
  code: string;
  token: string;
}): Promise<{ status: string }> {
  return paystackRequest('/subscription/disable', 'POST', {
    code: params.code,
    token: params.token,
  });
}

export interface PaystackTransferRecipient {
  recipient_code: string;
  type?: string;
  name?: string;
  currency?: string;
  details?: Record<string, unknown>;
}

/** Create a Paystack transfer recipient (operator payout account). */
export async function paystackCreateTransferRecipient(params: {
  type: string;
  name: string;
  accountNumber: string;
  bankCode?: string;
  currency: string;
}): Promise<PaystackTransferRecipient> {
  return paystackRequest<PaystackTransferRecipient>('/transferrecipient', 'POST', {
    type: params.type,
    name: params.name,
    account_number: params.accountNumber,
    ...(params.bankCode ? { bank_code: params.bankCode } : {}),
    currency: params.currency,
  });
}

export interface PaystackTransferResult {
  transfer_code: string;
  reference: string;
  status: string;
  id?: number;
  amount?: number;
  currency?: string;
  reason?: string;
  recipient?: unknown;
}

/** Initiate an outbound Paystack transfer to an operator recipient. */
export async function paystackInitiateTransfer(params: {
  amountSubunit: number;
  recipientCode: string;
  reason: string;
  reference: string;
  narration?: string;
}): Promise<PaystackTransferResult> {
  return paystackRequest<PaystackTransferResult>('/transfer', 'POST', {
    source: 'balance',
    amount: params.amountSubunit,
    recipient: params.recipientCode,
    reason: params.reason,
    reference: params.reference,
    ...(params.narration ? { narration: params.narration } : {}),
  });
}

/**
 * Verify a Paystack webhook against the raw request bytes.
 * Supports the current Paystack-Signature v2 header (t + v1 kid:hex,
 * HMAC-SHA512 over "<t>.<rawBody>" using the whsec_ signing secret) and the
 * legacy x-paystack-signature header (HMAC-SHA512 over rawBody with the
 * secret key).
 */
export function verifyPaystackWebhookSignature(params: {
  rawBody: Buffer | string;
  paystackSignature?: string | undefined;
  legacySignature?: string | undefined;
  webhookSecret?: string | undefined;
  secretKey?: string | undefined;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): { valid: boolean; scheme: 'paystack-signature-v2' | 'x-paystack-signature' | 'unknown'; kid?: string; reason?: string } {
  const raw = Buffer.isBuffer(params.rawBody) ? params.rawBody : Buffer.from(params.rawBody);
  const webhookSecret = (params.webhookSecret || '').trim();
  const secretKey = (params.secretKey || '').trim();

  if (params.paystackSignature && webhookSecret) {
    const tolerance = params.toleranceSeconds ?? 300;
    const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    let t: number | null = null;
    const entries: Array<{ kid: string; hex: string }> = [];
    let malformed = false;
    for (const part of params.paystackSignature.split(',')) {
      const i = part.indexOf('=');
      if (i === -1) continue;
      const key = part.slice(0, i).trim();
      const value = part.slice(i + 1).trim();
      if (key === 't') {
        if (t !== null || !/^[0-9]+$/.test(value)) {
          malformed = true;
          break;
        }
        t = Number(value);
      } else if (key === 'v1') {
        const j = value.indexOf(':');
        if (j !== -1) entries.push({ kid: value.slice(0, j), hex: value.slice(j + 1) });
      }
    }
    if (!malformed && t !== null && entries.length > 0) {
      if (Math.abs(now - t) <= tolerance) {
        const expected = crypto
          .createHmac('sha512', webhookSecret)
          .update(`${t}.`)
          .update(raw)
          .digest();
        for (const entry of entries) {
          if (!/^[0-9a-f]{128}$/i.test(entry.hex)) continue;
          const provided = Buffer.from(entry.hex, 'hex');
          if (provided.length === expected.length && crypto.timingSafeEqual(expected, provided)) {
            return { valid: true, scheme: 'paystack-signature-v2', kid: entry.kid };
          }
        }
      }
    }
  }

  if (params.legacySignature && secretKey) {
    const sig = params.legacySignature.trim();
    if (/^[0-9a-f]{128}$/i.test(sig)) {
      const expected = crypto.createHmac('sha512', secretKey).update(raw).digest();
      const provided = Buffer.from(sig, 'hex');
      if (provided.length === expected.length && crypto.timingSafeEqual(expected, provided)) {
        return { valid: true, scheme: 'x-paystack-signature' };
      }
    }
  }

  return {
    valid: false,
    scheme: 'unknown',
    reason: !webhookSecret && !secretKey
      ? 'Neither PAYSTACK_WEBHOOK_SECRET nor PAYSTACK_SECRET_KEY is configured.'
      : 'Signature did not match the raw request body.',
  };
}

export function buildSubscriptionLedgerEntry(params: {
  invoiceNumber: string;
  planId: BillingPlanId;
  planName: string;
  amountUsd: number;
  interval: 'monthly' | 'annual';
  mode: 'live' | 'test';
  jurisdiction: string;
  nowIso: string;
  reference: string;
}): LedgerEntry {
  const provider = params.mode === 'live' ? 'Paystack' : 'Paystack (Test Mode)';
  return {
    id: `LED-${params.invoiceNumber}-SUB`,
    idempotencyKey: `billing:subscription:${params.invoiceNumber}`,
    contractId: params.invoiceNumber,
    txType: 'subscription',
    debitAccount: 'asset:paystack_clearing',
    creditAccount: `revenue:subscriptions:${params.planId}`,
    amountUsd: Math.round(params.amountUsd * 100) / 100,
    currency: 'USD',
    provider,
    jurisdiction: params.jurisdiction,
    description: `${params.planName} ${params.interval} subscription (${params.reference})`,
    timestamp: params.nowIso,
    reconciled: true,
  };
}

export function buildAddonLedgerEntry(params: {
  invoiceNumber: string;
  addon: BillingAddon;
  amountUsd: number;
  mode: 'live' | 'test';
  jurisdiction: string;
  nowIso: string;
  reference: string;
}): LedgerEntry {
  const provider = params.mode === 'live' ? 'Paystack' : 'Paystack (Test Mode)';
  const creditAccount =
    params.addon.category === 'api'
      ? 'liability:unearned_api_credits'
      : params.addon.category === 'verification'
      ? 'revenue:verification_services'
      : 'revenue:compliance_packs';
  return {
    id: `LED-${params.invoiceNumber}-ADDON`,
    idempotencyKey: `billing:addon:${params.invoiceNumber}`,
    contractId: params.invoiceNumber,
    txType: 'addon',
    debitAccount: 'asset:paystack_clearing',
    creditAccount,
    amountUsd: Math.round(params.amountUsd * 100) / 100,
    currency: 'USD',
    provider,
    jurisdiction: params.jurisdiction,
    description: `${params.addon.name} add-on (${params.reference})`,
    timestamp: params.nowIso,
    reconciled: true,
  };
}
