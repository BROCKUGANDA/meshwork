/**
 * MESHWORK Commercial Billing, Paystack & Resend Routes
 *
 * End-to-end commercial flows:
 *  - Pricing catalog -> Paystack checkout initialize -> callback verify / test simulator
 *  - Idempotent payment finalisation -> subscription or add-on activation
 *  - Double-entry ledger revenue postings + paid billing invoice
 *  - Signed Paystack webhooks (subscriptions, renewals, failures, cancellations)
 *  - Resend email outbox, test sends, retries and signed delivery webhooks
 */

import type { Express, Request, Response } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import {
  BILLING_ADDONS,
  BILLING_PLANS,
  LIVE_WORKSPACE_STATUSES,
  applyCycleReset,
  computePeriodEnd,
  effectivePlanEntitlements,
  emailQuota,
  exportQuota,
  formatPlanPrice,
  getBillingAddon,
  getBillingPlan,
  getPlanAmountUsd,
  maybeResetCycleMeters,
  planByName,
  seatLimit,
  storageQuotaBytes,
  summarizeBillingRevenue,
  sweepLapsedAddonGrants,
  trialActive,
  workspaceLimit,
} from '../domain/billing';
import {
  buildAddonLedgerEntry,
  buildSubscriptionLedgerEntry,
  getPaystackConfig,
  getPaystackPublicStatus,
  PaystackApiError,
  paystackCreatePlan,
  paystackDisableSubscription,
  paystackInitializeTransaction,
  paystackSubscriptionManageLink,
  paystackSubunitsToUsd,
  paystackVerifyTransaction,
  usdToPaystackAmount,
  verifyPaystackWebhookSignature,
} from './payments';
import {
  billingEmail,
  dispatchEmail,
  getAppUrl,
  getEmailProviderStatus,
  listEmailTemplates,
  recipientsFor,
  retryOutboxEmail,
  verifyResendWebhookSignature,
  claimResendWebhookMessageId,
} from './email';
import { postIdempotentLedgerEntries } from '../domain/engine';
import type {
  BillingAddon,
  BillingAddonId,
  BillingInterval,
  BillingInvoice,
  BillingPlan,
  BillingPlanId,
  ExecutionEvent,
  LedgerEntry,
  MarketplaceState,
  PaymentPurpose,
  PaymentTransaction,
  PaymentWebhookEvent,
  Subscription,
} from '../domain/types';
import { DEFAULT_TENANT_ID, listTenantStates, loadState, runWithContext, saveState } from './store';
import { enqueueWebhookEvent } from './webhooks';
import { applyPayoutTransferEvent } from './payouts';

interface BillingRouteHelpers {
  broadcastEvent: (event: ExecutionEvent | { type: string; summary: string; timestamp: string }) => void;
  sendError: (res: Response, status: number, error: string, code: string) => void;
}

type ReqWithRaw = Request & { rawBody?: Buffer };

function pushNotification(
  state: MarketplaceState,
  params: { title: string; body: string; category: MarketplaceState['notifications'][number]['category']; targetRoute: string }
) {
  state.notifications.unshift({
    id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
    ...params,
    read: false,
    timestamp: new Date().toISOString(),
  });
  if (state.notifications.length > 120) state.notifications = state.notifications.slice(0, 120);
}

function pushAudit(
  state: MarketplaceState,
  actor: string,
  action: string,
  resource: string,
  detail: string,
  outcome: 'allowed' | 'denied' | 'flagged' = 'allowed'
) {
  state.auditLog.unshift({
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    actor,
    action,
    resource,
    tenant: state.organization.name,
    outcome,
    detail,
    timestamp: new Date().toISOString(),
  });
  if (state.auditLog.length > 400) state.auditLog = state.auditLog.slice(0, 400);
}

function nextInvoiceNumber(state: MarketplaceState, prefix: 'INV' | 'ADD' = 'INV'): string {
  const year = new Date().getUTCFullYear();
  // Stable persisted counter: the invoice ring caps at 200 rows, so deriving the
  // sequence from array length recycles numbers (and ledger idempotency keys)
  // once the cap evicts old invoices. Seed past legacy length-based numbering
  // once so fresh numbers never collide with surviving invoices.
  let seq = typeof state.billing.invoiceSeq === 'number' ? state.billing.invoiceSeq : 0;
  if (!state.billing.invoiceSeq) {
    let maxSuffix = 0;
    for (const inv of state.billingInvoices) {
      const m = /^MW-(INV|ADD)-(\d{4})-(\d{4})$/.exec(String(inv.invoiceNumber || ''));
      if (m && m[2] === String(year)) {
        const suffix = Number(m[3]);
        if (Number.isFinite(suffix) && suffix > maxSuffix) maxSuffix = suffix;
      }
    }
    // Legacy length-based numbering never exceeded the 200-row cap, so starting
    // the counter past that range avoids recycling any legacy number outright.
    seq = Math.max(maxSuffix, state.billingInvoices.length > 0 ? 200 : 0);
  }
  seq += 1;
  state.billing.invoiceSeq = seq;
  const padded = String(seq).padStart(4, '0');
  return `MW-${prefix}-${year}-${padded}`;
}

function planCodeCacheKey(planId: BillingPlanId, interval: BillingInterval, currency: string) {
  return `${planId}:${interval}:${currency}`;
}

function recordWebhookEvent(
  state: MarketplaceState,
  event: Omit<PaymentWebhookEvent, 'id' | 'receivedAt'>
) {
  state.paymentWebhookEvents.unshift({
    id: `pwh-${crypto.randomBytes(4).toString('hex')}`,
    ...event,
    receivedAt: new Date().toISOString(),
  });
  if (state.paymentWebhookEvents.length > 200) {
    state.paymentWebhookEvents = state.paymentWebhookEvents.slice(0, 200);
  }
}

/**
 * Line items for a finalized overage settlement whose draft invoice was evicted
 * (200-invoice cap) or never existed: rebuild them from the meter snapshot so
 * each line label carries the `Usage overage — <meter>` suffix the arrears
 * clearing loop matches, instead of a generic label that never deletes meters.
 */
function overageFallbackLineItems(state: MarketplaceState, tx: PaymentTransaction): BillingInvoice['lineItems'] {
  const meta = (tx.metadata || {}) as Record<string, unknown>;
  const snapshot =
    Array.isArray(meta.meters)
      ? (meta.meters as Array<{ meter: string; amountUsd?: number; units?: number }>)
      : null;
  if (snapshot && snapshot.length > 0) {
    return snapshot.map((m) => {
      const amountUsd = typeof m.amountUsd === 'number' ? m.amountUsd : 0;
      const units = typeof m.units === 'number' ? m.units : 0;
      return {
        label: `Usage overage — ${String(m.meter)}`,
        quantity: units > 0 ? units : 1,
        unitUsd: units > 0 ? Math.round((amountUsd / units) * 100) / 100 : amountUsd,
        amountUsd,
      };
    });
  }
  const meters = Object.keys(state.billing.overageUsd || {}).filter((m) => (state.billing.overageUsd[m] || 0) > 0);
  if (meters.length > 0) {
    return meters.map((m) => {
      const amountUsd = state.billing.overageUsd[m] || 0;
      const units = state.billing.overageUnits[m] || 0;
      return {
        label: `Usage overage — ${m}`,
        quantity: units > 0 ? units : 1,
        unitUsd: units > 0 ? Math.round((amountUsd / units) * 100) / 100 : amountUsd,
        amountUsd,
      };
    });
  }
  return [{ label: 'Usage overage settlement', quantity: 1, unitUsd: tx.amountUsd, amountUsd: tx.amountUsd }];
}

interface WebhookDedupeRow {
  status: string;
  inFlight?: boolean;
  at: string;
}

/** Keyed, persisted webhook dedupe store: survives the 200-event audit ring. */
function webhookDedupeStore(state: MarketplaceState): Record<string, WebhookDedupeRow> {
  const billing = state.billing as MarketplaceState['billing'] & { webhookDedupe?: Record<string, WebhookDedupeRow> };
  if (!billing.webhookDedupe) billing.webhookDedupe = {};
  const store = billing.webhookDedupe;
  const keys = Object.keys(store);
  if (keys.length > 3000) {
    const sorted = keys
      .map((k) => ({ k, at: store[k].at }))
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    for (let i = 0; i < sorted.length - 3000; i += 1) delete store[sorted[i].k];
  }
  return store;
}

/** Keyed, persisted renewal dedupe store: survives invoice-ring eviction. */
function renewalRefStore(state: MarketplaceState): Record<string, { status: string; at: string }> {
  const billing = state.billing as MarketplaceState['billing'] & { renewalRefs?: Record<string, { status: string; at: string }> };
  if (!billing.renewalRefs) billing.renewalRefs = {};
  return billing.renewalRefs;
}

function grantsSummary(addon: BillingAddon): string {
  const parts: string[] = [];
  if (addon.grants.verificationRuns) parts.push(`+${addon.grants.verificationRuns} verification run(s)`);
  if (addon.grants.apiCalls) parts.push(`+${addon.grants.apiCalls.toLocaleString('en-US')} API calls`);
  if (addon.grants.storageMb) parts.push(`+${addon.grants.storageMb.toLocaleString('en-US')} MB storage`);
  if (addon.grants.seats) parts.push(`+${addon.grants.seats} seat(s)`);
  if (addon.grants.emails) parts.push(`+${addon.grants.emails.toLocaleString('en-US')} emails`);
  if (addon.grants.exports) parts.push(`+${addon.grants.exports} export(s)`);
  if (addon.grants.workspacesActive) parts.push(`+${addon.grants.workspacesActive} active workspace(s)`);
  return parts.join(' and ') || 'account entitlement updated';
}

/** Async email helper that never throws into a route handler. */
async function safeEmail(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch {
    // dispatchEmail already captures failures on the outbox item; never fail the transaction.
  }
}

async function finalizePaymentTransaction(
  state: MarketplaceState,
  tx: PaymentTransaction,
  params: {
    source: 'verify' | 'webhook' | 'test_simulator';
    paidAt?: string;
    channel?: string;
    paystackTransactionId?: number;
    paystackPlanCode?: string;
  }
): Promise<{ alreadyProcessed: boolean; subscription?: Subscription; invoice?: BillingInvoice }> {
  if (tx.status === 'success' || tx.status === 'failed' || tx.status === 'abandoned' || tx.status === 'reversed') {
    // Terminal states are never resurrected: a refunded/reversed/failed payment
    // must stay failed even when a late success signal arrives.
    return { alreadyProcessed: true };
  }

  const now = new Date().toISOString();
  const paidAt = params.paidAt || now;
  tx.status = 'success';
  tx.verificationStatus = 'verified';
  tx.paidAt = paidAt;
  tx.channel = params.channel || 'paystack_checkout';
  tx.paystackTransactionId = params.paystackTransactionId;
  tx.updatedAt = now;

  const modeLabel = tx.mode === 'live' ? 'Live' : 'Test Mode';
  const jurisdiction = 'Global';

  let subscription: Subscription | undefined;
  let invoice: BillingInvoice;
  let ledgerEntry;

  if (tx.purpose === 'subscription') {
    const plan = getBillingPlan(tx.planId || '');
    if (!plan) throw new Error(`Unknown plan on transaction ${tx.reference}`);
    const interval: BillingInterval = tx.interval || 'monthly';

    // Supersede any previous active subscription for this organization.
    for (const existing of state.subscriptions) {
      if (existing.organizationId === tx.organizationId && existing.status === 'active') {
        existing.status = 'cancelled';
        existing.cancelledAt = now;
        existing.updatedAt = now;
        existing.cancelAtPeriodEnd = false;
      }
    }

    const subId = `sub-${crypto.randomBytes(4).toString('hex')}`;
    const periodEnd = computePeriodEnd(paidAt, interval);
    subscription = {
      id: subId,
      organizationId: tx.organizationId,
      planId: plan.id,
      planName: plan.name,
      status: 'active',
      interval,
      amountUsd: tx.amountUsd,
      currency: tx.currency,
      paystackPlanCode:
        params.paystackPlanCode ||
        state.billing.paystackPlanCodes[planCodeCacheKey(plan.id, interval, tx.currency)]?.code,
      currentPeriodStart: paidAt,
      currentPeriodEnd: periodEnd,
      nextBillingAt: periodEnd,
      createdVia: tx.mode === 'live' ? 'paystack' : 'test_sandbox',
      mode: tx.mode,
      createdAt: now,
      updatedAt: now,
    };
    state.subscriptions.unshift(subscription);
    tx.subscriptionId = subscription.id;

    // Publish plan to organization + refresh monthly entitlements.
    state.organization.plan = plan.name as MarketplaceState['organization']['plan'];
    state.billing.verificationRunsRemaining = plan.includedVerificationRuns;
    state.billing.verificationRunsUsed = 0;
    state.billing.apiCallsIncluded = plan.includedApiCalls;
    state.billing.apiCallsUsed = 0;
    state.billing.apiCallsBilledOverage = 0;
    // Stored bytes persist across plan changes: files stay in MinIO, so the
    // quota counter keeps counting them (deletes refund bytes instead).
    state.billing.emailsSentThisCycle = 0;
    state.billing.exportsRunThisCycle = 0;

    invoice = {
      id: `binv-${crypto.randomBytes(4).toString('hex')}`,
      invoiceNumber: nextInvoiceNumber(state, 'INV'),
      organizationId: tx.organizationId,
      kind: 'subscription',
      planId: plan.id,
      transactionId: tx.id,
      subscriptionId: subscription.id,
      status: 'paid',
      currency: tx.currency,
      amountUsd: tx.amountUsd,
      taxUsd: 0,
      totalUsd: tx.amountUsd,
      paystackReference: tx.reference,
      issuedAt: now,
      paidAt,
      lineItems: [
        {
          label: `${plan.name} — ${interval} subscription`,
          quantity: 1,
          unitUsd: tx.amountUsd,
          amountUsd: tx.amountUsd,
        },
      ],
    };
    ledgerEntry = buildSubscriptionLedgerEntry({
      invoiceNumber: invoice.invoiceNumber,
      planId: plan.id,
      planName: plan.name,
      amountUsd: tx.amountUsd,
      interval,
      mode: tx.mode,
      jurisdiction,
      nowIso: now,
      reference: tx.reference,
    });
  } else if (tx.purpose === 'overage') {
    const draft = state.billingInvoices.find((inv) => inv.transactionId === tx.id && inv.kind === 'overage');
    if (draft) {
      draft.status = 'paid';
      draft.paidAt = paidAt;
      invoice = draft;
    } else {
      invoice = {
        id: `binv-${crypto.randomBytes(4).toString('hex')}`,
        invoiceNumber: nextInvoiceNumber(state, 'INV'),
        organizationId: tx.organizationId,
        kind: 'overage',
        transactionId: tx.id,
        status: 'paid',
        currency: tx.currency,
        amountUsd: tx.amountUsd,
        taxUsd: 0,
        totalUsd: tx.amountUsd,
        paystackReference: tx.reference,
        issuedAt: now,
        paidAt,
        lineItems: overageFallbackLineItems(state, tx),
      };
    }
    for (const line of invoice.lineItems) {
      const meter = String(line.label).replace(/^Usage overage — /, '');
      if (meter && meter !== line.label) {
        delete state.billing.overageUsd[meter];
        delete state.billing.overageUnits[meter];
      }
    }
    ledgerEntry = {
      id: `LED-OVG-${crypto.randomBytes(4).toString('hex')}`,
      idempotencyKey: `billing:overage:${tx.reference}`,
      contractId: tx.organizationId,
      txType: 'overage' as const,
      debitAccount: 'asset:paystack_clearing',
      creditAccount: 'revenue:overage_usage',
      amountUsd: Math.round(tx.amountUsd * 100) / 100,
      currency: 'USD' as const,
      provider: tx.mode === 'live' ? 'Paystack' : 'Paystack (Test Mode)',
      jurisdiction: 'Global',
      description: `Usage overage settlement (${tx.reference})`,
      timestamp: now,
      reconciled: tx.mode === 'live',
    } as LedgerEntry;
  } else {
    const addon = getBillingAddon(tx.addonId || '');
    if (!addon) throw new Error(`Unknown add-on on transaction ${tx.reference}`);
    if (addon.grants.verificationRuns) {
      // Purchased verification-run grants live on the persist-across-renewal
      // counter so plan renewals/switches (which refresh the plan pool in
      // verificationRunsRemaining) never wipe paid runs.
      state.billing.verificationRunsGranted += addon.grants.verificationRuns;
    }
    if (addon.grants.apiCalls) {
      state.billing.apiCreditsRemaining += addon.grants.apiCalls;
    }
    if (addon.grants.storageMb) {
      state.billing.storageGrantedMb += addon.grants.storageMb;
    }
    if (addon.grants.seats) {
      state.billing.seatsGranted += addon.grants.seats;
    }
    if (addon.grants.emails) {
      state.billing.emailsGranted += addon.grants.emails;
    }
    if (addon.grants.exports) {
      state.billing.exportsGranted += addon.grants.exports;
    }
    if (addon.grants.workspacesActive) {
      state.billing.workspacesGranted += addon.grants.workspacesActive;
    }
    const prefix = 'ADD';
    invoice = {
      id: `binv-${crypto.randomBytes(4).toString('hex')}`,
      invoiceNumber: nextInvoiceNumber(state, prefix),
      organizationId: tx.organizationId,
      kind: 'addon',
      addonId: addon.id,
      transactionId: tx.id,
      status: 'paid',
      currency: tx.currency,
      amountUsd: tx.amountUsd,
      taxUsd: 0,
      totalUsd: tx.amountUsd,
      paystackReference: tx.reference,
      issuedAt: now,
      paidAt,
      lineItems: [
        {
          label: `${addon.name} (${addon.unitLabel})`,
          quantity: 1,
          unitUsd: tx.amountUsd,
          amountUsd: tx.amountUsd,
        },
      ],
    };
    ledgerEntry = buildAddonLedgerEntry({
      invoiceNumber: invoice.invoiceNumber,
      addon,
      amountUsd: tx.amountUsd,
      mode: tx.mode,
      jurisdiction,
      nowIso: now,
      reference: tx.reference,
    });
  }

  state.billingInvoices.unshift(invoice);
  if (state.billingInvoices.length > 200) state.billingInvoices = state.billingInvoices.slice(0, 200);
  tx.settlementInvoiceId = invoice.id;

  const posted = postIdempotentLedgerEntries(state.ledger, [ledgerEntry]);
  state.ledger = posted.ledger;

  const isSubscription = tx.purpose === 'subscription';
  const plan = isSubscription ? getBillingPlan(tx.planId || '') : undefined;
  const addon = !isSubscription ? getBillingAddon(tx.addonId || '') : undefined;

  pushAudit(
    state,
    tx.mode === 'live' ? 'Paystack Webhook' : 'Paystack Test Simulator',
    'billing.payment_confirmed',
    tx.reference,
    `${invoice.invoiceNumber}: $${tx.amountUsd.toLocaleString()} confirmed for ${plan?.name || addon?.name || 'Usage overage settlement'} (${tx.mode} mode, source: ${params.source}).`,
  );
  pushNotification(state, {
    title: isSubscription ? `Subscription active — ${plan?.name}` : `Add-on purchased — ${addon?.name || 'Usage overage settlement'}`,
    body: `Payment of $${tx.amountUsd.toLocaleString()} (${tx.reference}) was confirmed in ${modeLabel}. Invoice ${invoice.invoiceNumber} is paid.`,
    category: 'payment',
    targetRoute: '/app/billing',
  });

  const actorLabel = tx.mode === 'live' ? 'Paystack' : 'Paystack Test Simulator';
  params.paystackPlanCode = params.paystackPlanCode || subscription?.paystackPlanCode;

  await enqueueWebhookEvent(
    state,
    'billing.payment_confirmed',
    {
      summary: `${plan?.name || addon?.name || 'Usage overage settlement'} payment confirmed ($${tx.amountUsd.toLocaleString()} ${tx.currency})`,
      reference: tx.reference,
      purpose: tx.purpose,
      planId: tx.planId,
      addonId: tx.addonId,
      amountUsd: tx.amountUsd,
      currency: tx.currency,
      mode: tx.mode,
      invoiceNumber: invoice.invoiceNumber,
      subscriptionId: subscription?.id,
    },
    { tenantId: tx.organizationId, dedupeKey: `billing:${tx.reference}:confirmed` }
  );

  await safeEmail(() =>
    dispatchEmail(state, {
      eventType: isSubscription
        ? 'billing.subscription.activated'
        : tx.purpose === 'overage'
        ? 'billing.payment_received'
        : 'billing.addon.purchased',
      to: recipientsFor(state, 'billing'),
      resourceId: tx.reference,
      idempotencyKey: `billing:${tx.reference}:receipt`,
      data: isSubscription
        ? {
            organizationName: state.organization.name,
            planName: plan?.name,
            interval: subscription?.interval,
            amount: tx.amountUsd,
            modeLabel,
            planId: plan?.id,
            reference: tx.reference,
            invoiceNumber: invoice.invoiceNumber,
            periodEnd: subscription?.currentPeriodEnd,
            verificationRuns: state.billing.verificationRunsRemaining,
            apiCallsIncluded: state.billing.apiCallsIncluded,
          }
        : {
            addonName: addon?.name,
            itemName: addon?.name || 'Usage overage settlement',
            amount: tx.amountUsd,
            modeLabel,
            grantSummary: addon ? grantsSummary(addon) : '',
            reference: tx.reference,
            invoiceNumber: invoice.invoiceNumber,
          },
      details: isSubscription
        ? [
            { label: 'Organization', value: state.organization.name },
            { label: 'Plan', value: `${plan?.name} · ${subscription?.interval}` },
            { label: 'Amount paid', value: `$${tx.amountUsd.toLocaleString()} ${tx.currency}` },
            { label: 'Payment rail', value: `Paystack · ${modeLabel}` },
            { label: 'Invoice', value: invoice.invoiceNumber },
            { label: 'Period ends', value: subscription?.currentPeriodEnd || '' },
            { label: 'Verification runs credited', value: String(state.billing.verificationRunsRemaining) },
            { label: 'Monthly API calls included', value: state.billing.apiCallsIncluded.toLocaleString('en-US') },
          ]
        : [
            { label: 'Organization', value: state.organization.name },
            { label: 'Add-on', value: addon?.name || '' },
            { label: 'Amount paid', value: `$${tx.amountUsd.toLocaleString()} ${tx.currency}` },
            { label: 'Payment rail', value: `Paystack · ${modeLabel}` },
            { label: 'Invoice', value: invoice.invoiceNumber },
            { label: 'Entitlement granted', value: addon ? grantsSummary(addon) : '' },
          ],
    })
  );

  return { alreadyProcessed: false, subscription, invoice };
}

async function activateZeroDollarPlan(state: MarketplaceState, plan: BillingPlan): Promise<Subscription> {
  const now = new Date().toISOString();
  for (const existing of state.subscriptions) {
    if (existing.organizationId === state.organization.id && existing.status === 'active') {
      existing.status = 'cancelled';
      existing.cancelledAt = now;
      existing.updatedAt = now;
    }
  }
  const sub: Subscription = {
    id: `sub-${crypto.randomBytes(4).toString('hex')}`,
    organizationId: state.organization.id,
    planId: plan.id,
    planName: plan.name,
    status: 'active',
    interval: 'monthly',
    amountUsd: 0,
    currency: 'USD',
    currentPeriodStart: now,
    currentPeriodEnd: computePeriodEnd(now, 'monthly'),
    nextBillingAt: undefined,
    createdVia: 'test_sandbox',
    mode: 'test',
    createdAt: now,
    updatedAt: now,
  };
  state.subscriptions.unshift(sub);
  state.organization.plan = plan.name as MarketplaceState['organization']['plan'];
  state.billing.verificationRunsRemaining = plan.includedVerificationRuns;
  state.billing.verificationRunsUsed = 0;
  state.billing.apiCallsIncluded = plan.includedApiCalls;
  state.billing.apiCallsUsed = 0;
  state.billing.apiCallsBilledOverage = 0;
  // Stored bytes persist across plan switches: quota counts stored bytes.
  state.billing.emailsSentThisCycle = 0;
  state.billing.exportsRunThisCycle = 0;

  pushAudit(state, 'Billing Desk', 'billing.plan_switched', plan.id, `Switched organization to ${plan.name} (no-charge plan).`);
  pushNotification(state, {
    title: `Plan updated — ${plan.name}`,
    body: `${state.organization.name} is now on ${plan.name}. No charge was required.`,
    category: 'payment',
    targetRoute: '/app/billing',
  });
  await safeEmail(() =>
    dispatchEmail(state, {
      eventType: 'billing.subscription.activated',
      to: recipientsFor(state, 'billing'),
      resourceId: sub.id,
      idempotencyKey: `billing:free:${sub.id}`,
      data: {
        organizationName: state.organization.name,
        planName: plan.name,
        interval: 'monthly',
        amount: 0,
        modeLabel: 'No-charge',
        reference: sub.id,
      },
      details: [
        { label: 'Organization', value: state.organization.name },
        { label: 'Plan', value: `${plan.name} · monthly` },
        { label: 'Amount due', value: '$0 (no payment required)' },
        { label: 'Settlement fee', value: `${Math.round(plan.settlementFeeRate * 100)}% on settled contracts` },
      ],
    })
  );
  return sub;
}

/**
 * Record a subscription renewal triggered by Paystack (charge.success on a
 * stored authorization or invoice.update). Idempotent on the Paystack reference.
 */
async function processSubscriptionRenewal(
  state: MarketplaceState,
  params: {
    subscription: Subscription;
    reference: string;
    amountSubunit?: number;
    currency?: string;
    planCode?: string;
    paidAt?: string;
    mode: 'live' | 'test';
  }
): Promise<{ duplicate: boolean; ignored?: boolean; invoice?: BillingInvoice }> {
  const sub = params.subscription;

  // Terminal subscriptions are never resurrected by a renewal webhook.
  if (sub.status === 'cancelled' || sub.status === 'completed') {
    return { duplicate: false, ignored: true };
  }
  // Live Paystack renewals must never bill a sandbox subscription as live revenue.
  if (sub.mode !== 'live') {
    return { duplicate: false, ignored: true };
  }
  const chargedCurrencyRaw = params.currency;
  const chargedCurrency =
    typeof chargedCurrencyRaw === 'string' ? chargedCurrencyRaw.trim().toUpperCase() : '';
  if (!chargedCurrency || chargedCurrency !== String(sub.currency || '').trim().toUpperCase()) {
    return { duplicate: false, ignored: true };
  }
  const chargedSubunit = params.amountSubunit;
  if (chargedSubunit == null || !Number.isFinite(chargedSubunit) || chargedSubunit < 0) {
    return { duplicate: false, ignored: true };
  }

  // Book the amount Paystack actually charged, converted back to USD.
  const cfgRenewal = getPaystackConfig();
  let chargedUsd: number;
  try {
    chargedUsd = paystackSubunitsToUsd(chargedSubunit, chargedCurrency, cfgRenewal.fxRates);
  } catch {
    return { duplicate: false, ignored: true };
  }

  // Keyed renewal dedupe: survives invoice-ring eviction and in-flight replays.
  // The reference is recorded only after the renewal actually succeeded (or a
  // duplicate invoice already exists): an error path must never leave the ref
  // marked processed, or Paystack's retry would be swallowed as duplicate and
  // the paid charge orphaned with no renewal and no refund path.
  const refs = renewalRefStore(state);
  const refKey = `renewal:${params.reference}`;
  if (refs[refKey] && refs[refKey].status === 'processed') {
    return { duplicate: true };
  }

  const existingInvoice = state.billingInvoices.find(
    (inv) => inv.paystackReference && inv.paystackReference === params.reference
  );
  if (existingInvoice) {
    // Retry after a failed first attempt that already unshifted the invoice:
    // complete the subscription period state idempotently so the paid charge is
    // never orphaned, but never double-bill or re-drift the period.
    const paidAtRetry = params.paidAt || new Date().toISOString();
    const newPeriodEndRetry = computePeriodEnd(paidAtRetry, sub.interval);
    if (sub.currentPeriodEnd !== newPeriodEndRetry) {
      const oldEndRetry = sub.currentPeriodEnd;
      sub.status = 'active';
      sub.currentPeriodStart = paidAtRetry;
      sub.currentPeriodEnd = newPeriodEndRetry;
      sub.nextBillingAt = newPeriodEndRetry;
      sub.updatedAt = new Date().toISOString();
      const retryPlan = getBillingPlan(sub.planId);
      if (retryPlan) {
        state.organization.plan = retryPlan.name as MarketplaceState['organization']['plan'];
        const periodEndedRetry = !oldEndRetry || paidAtRetry >= oldEndRetry;
        if (periodEndedRetry) {
          state.billing.verificationRunsRemaining = retryPlan.includedVerificationRuns;
          state.billing.apiCallsIncluded = retryPlan.includedApiCalls;
          state.billing.apiCallsUsed = 0;
          state.billing.apiCallsBilledOverage = 0;
          state.billing.emailsSentThisCycle = 0;
          state.billing.exportsRunThisCycle = 0;
        }
      }
    }
    refs[refKey] = { status: 'processed', at: new Date().toISOString() };
    return { duplicate: true, invoice: existingInvoice };
  }

  const plan = getBillingPlan(sub.planId);
  if (!plan) return { duplicate: false };
  const now = new Date().toISOString();
  const paidAt = params.paidAt || now;

  // A zero charge on a paid plan is drift, not a free renewal: refuse it.
  const catalogPrice = sub.interval === 'annual' ? plan.annualPriceUsd : plan.monthlyPriceUsd;
  if (chargedUsd <= 0 && catalogPrice > 0) {
    return { duplicate: false, ignored: true };
  }

  // Validate the period edge before any mutation: a garbage paidAt throws here,
  // before invoice/ledger/subscription writes, so a Paystack retry re-processes
  // the renewal instead of orphaning the paid charge.
  const newPeriodEnd = computePeriodEnd(paidAt, sub.interval);

  const invoiceNumber = nextInvoiceNumber(state, 'INV');
  const invoice: BillingInvoice = {
    id: `binv-${crypto.randomBytes(4).toString('hex')}`,
    invoiceNumber,
    organizationId: state.organization.id,
    kind: 'subscription',
    planId: plan.id,
    subscriptionId: sub.id,
    status: 'paid',
    currency: chargedCurrency,
    amountUsd: chargedUsd,
    taxUsd: 0,
    totalUsd: chargedUsd,
    paystackReference: params.reference,
    issuedAt: now,
    paidAt,
    lineItems: [
      { label: `${plan.name} — ${sub.interval} renewal`, quantity: 1, unitUsd: chargedUsd, amountUsd: chargedUsd },
    ],
  };
  state.billingInvoices.unshift(invoice);
  if (state.billingInvoices.length > 200) state.billingInvoices = state.billingInvoices.slice(0, 200);

  const ledgerEntry = buildSubscriptionLedgerEntry({
    invoiceNumber,
    planId: plan.id,
    planName: plan.name,
    amountUsd: chargedUsd,
    interval: sub.interval,
    mode: params.mode,
    jurisdiction: 'Global',
    nowIso: now,
    reference: params.reference,
  });
  ledgerEntry.idempotencyKey = `billing:renewal:${params.reference}`;
  if (chargedUsd > 0) {
    const posted = postIdempotentLedgerEntries(state.ledger, [ledgerEntry]);
    state.ledger = posted.ledger;
  }

  // Entitlements reset only at the period boundary of the period actually
  // ending: compare against the OLD period end captured before the advance,
  // never the freshly computed one (early renewal before the old end keeps
  // counters; a boundary charge resets them).
  const oldPeriodEnd = sub.currentPeriodEnd;
  sub.status = 'active';
  sub.currentPeriodStart = paidAt;
  sub.currentPeriodEnd = newPeriodEnd;
  sub.nextBillingAt = newPeriodEnd;
  // A scheduled cancellation is never silently cleared by a renewal webhook.
  sub.updatedAt = now;
  state.organization.plan = plan.name as MarketplaceState['organization']['plan'];

  const periodEnded = !oldPeriodEnd || paidAt >= oldPeriodEnd;
  if (periodEnded) {
    state.billing.verificationRunsRemaining = plan.includedVerificationRuns;
    // Reset the cycle meters once per boundary: a lazy request-time reset may
    // have already cleared them at this period end, and re-zeroing now would
    // wipe usage metered since the boundary.
    state.billing.apiCallsIncluded = plan.includedApiCalls;
    if (state.billing.cycleResetKey !== oldPeriodEnd) {
      applyCycleReset(state, oldPeriodEnd || newPeriodEnd);
    }
  }

  pushAudit(
    state,
    'Paystack Webhook',
    'billing.subscription_renewed',
    sub.id,
    `${plan.name} renewed for $${chargedUsd.toLocaleString()} (${params.reference}). Period ends ${sub.currentPeriodEnd}.`
  );
  pushNotification(state, {
    title: `Subscription renewed — ${plan.name}`,
    body: `$${chargedUsd.toLocaleString()} renews ${sub.planName} through ${sub.currentPeriodEnd.slice(0, 10)}.`,
    category: 'payment',
    targetRoute: '/app/billing',
  });
  await safeEmail(() =>
    dispatchEmail(state, {
      eventType: 'billing.subscription.renewed',
      to: recipientsFor(state, 'billing'),
      resourceId: params.reference,
      idempotencyKey: `billing:renewal:${params.reference}`,
      data: { planName: plan.name, amount: chargedUsd, periodEnd: sub.currentPeriodEnd.slice(0, 10), reference: params.reference },
      details: [
        { label: 'Plan', value: plan.name },
        { label: 'Amount charged', value: `${chargedUsd.toLocaleString()} USD charged in ${chargedCurrency}` },
        { label: 'Invoice', value: invoiceNumber },
        { label: 'New period ends', value: sub.currentPeriodEnd },
      ],
    })
  );
  await enqueueWebhookEvent(state, 'billing.subscription.renewed', {
    summary: `Subscription ${sub.planName} renewed (${params.reference})`,
    planName: plan.name,
    amountUsd: chargedUsd,
    currency: chargedCurrency,
    periodEnd: sub.currentPeriodEnd,
    reference: params.reference,
    subscriptionId: sub.id,
    invoiceNumber,
  });
  // Durable only after success: an error above must leave the reference unmarked
  // so Paystack's retry re-processes instead of being swallowed as duplicate.
  refs[refKey] = { status: 'processed', at: new Date().toISOString() };
  return { duplicate: false, invoice };
}

/** Consume one verification run entitlement; throws a typed quota error if empty. */
export class QuotaExceededError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'QuotaExceededError';
    this.code = code;
  }
}

export function consumeVerificationRun(state: MarketplaceState): void {
  if (state.billing.verificationRunsRemaining <= 0) {
    // Trial tenants run on the trial plan's full entitlement while the trial is
    // active: allow up to the effective plan's included runs before failing.
    const entitlements = effectivePlanEntitlements(state);
    if (state.billing.verificationRunsUsed < entitlements.includedVerificationRuns && trialActive(state)) {
      state.billing.verificationRunsUsed += 1;
      return;
    }
    // Prepaid verification-run packs cover overage before the hard gate.
    if (state.billing.verificationRunsGranted > 0) {
      state.billing.verificationRunsGranted -= 1;
      state.billing.verificationRunsUsed += 1;
      return;
    }
    recordOverage(state, 'verification_runs', 1, overageUnitUsd('verification_runs'));
    throw new QuotaExceededError(
      `PAYMENT_REQUIRED: no prepaid verification runs left. Purchase a verification add-on or credit pack at ${purchaseBillingUrl()} to continue.`,
      'PAYMENT_REQUIRED'
    );
  }
  state.billing.verificationRunsRemaining -= 1;
  state.billing.verificationRunsUsed += 1;
}

/** Billing & Plans purchase/upgrade URL surfaced in PAYMENT_REQUIRED errors. */
export function purchaseBillingUrl(): string {
  return `${getAppUrl()}/app/billing`;
}

const METER_GRANT_KEYS: Record<string, keyof BillingAddon['grants']> = {
  api_calls: 'apiCalls',
  verification_runs: 'verificationRuns',
  storage_mb: 'storageMb',
  emails: 'emails',
  exports: 'exports',
  seats: 'seats',
  workspaces: 'workspacesActive',
};

/** Cheapest catalog pack unit price for a meter (USD per unit), 0 when unpriced. */
export function overageUnitUsd(meter: string): number {
  const grantKey = METER_GRANT_KEYS[meter];
  if (!grantKey) return 0;
  let cheapest = 0;
  for (const addon of BILLING_ADDONS) {
    const units = (addon.grants as Record<string, number | undefined>)[grantKey];
    if (!units || units <= 0 || !Number.isFinite(addon.priceUsd)) continue;
    const unit = addon.priceUsd / units;
    if (cheapest === 0 || unit < cheapest) cheapest = unit;
  }
  return Math.round(cheapest * 1_000_000) / 1_000_000;
}

/**
 * Reversal ledger for refund.* / charge.dispute webhooks: mirror the original
 * payment entries (debit <-> credit swap) so refunded money stops being booked
 * revenue / clearing credit. Idempotency-keyed per original entry so provider
 * redelivery replays as duplicate skips.
 */
function postPaymentReversal(state: MarketplaceState, tx: PaymentTransaction, reference: string, nowIso: string): number {
  const invoices = state.billingInvoices.filter((inv) => inv.transactionId === tx.id);
  const invoiceNumbers = invoices.map((inv) => inv.invoiceNumber).filter(Boolean);
  const reversal: LedgerEntry[] = [];
  const seen = new Set<string>();
  for (const invNum of invoiceNumbers) {
    for (const entry of state.ledger) {
      if (entry.contractId !== invNum) continue;
      const key = `billing:refund:${entry.idempotencyKey || entry.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      reversal.push({
        id: `LED-RF-${entry.id}-${crypto.randomBytes(3).toString('hex')}`,
        idempotencyKey: key,
        contractId: invNum,
        txType: 'refund',
        debitAccount: entry.creditAccount,
        creditAccount: entry.debitAccount,
        amountUsd: Math.round((entry.amountUsd || 0) * 100) / 100,
        currency: entry.currency || 'USD',
        provider: entry.provider || (tx.mode === 'live' ? 'Paystack' : 'Paystack (Test Mode)'),
        jurisdiction: entry.jurisdiction || 'Global',
        description: `Refund reversal ${reference} (${invNum})`,
        timestamp: nowIso,
        reconciled: tx.mode === 'live',
      } as LedgerEntry);
    }
  }
  const payable = reversal.filter((e) => Number.isFinite(e.amountUsd) && e.amountUsd > 0);
  if (payable.length === 0) {
    // No invoice-backed entries to mirror (e.g. renewal booked by reference):
    // reverse the transaction amount against the payment clearing account pair.
    reversal.push({
      id: `LED-RF-${tx.id}-${crypto.randomBytes(3).toString('hex')}`,
      idempotencyKey: `billing:refund:tx:${tx.id}`,
      contractId: tx.organizationId,
      txType: 'refund',
      debitAccount: 'revenue:refunds',
      creditAccount: 'asset:paystack_clearing',
      amountUsd: Math.round((tx.amountUsd || 0) * 100) / 100,
      currency: 'USD',
      provider: tx.mode === 'live' ? 'Paystack' : 'Paystack (Test Mode)',
      jurisdiction: 'Global',
      description: `Refund reversal ${reference}`,
      timestamp: nowIso,
      reconciled: tx.mode === 'live',
    } as LedgerEntry);
  }
  const safePayable = payable.filter((e) => Number.isFinite(e.amountUsd) && e.amountUsd > 0);
  if (safePayable.length === 0) return 0;
  const posted = postIdempotentLedgerEntries(state.ledger, safePayable);
  state.ledger = posted.ledger;
  return posted.inserted;
}

/**
 * Invoice-backed reversal (renewal charges book entries without a checkout tx row):
 * mirror ledger entries whose contractId matches the invoice number.
 */
function postInvoiceReversal(state: MarketplaceState, invoice: BillingInvoice, reference: string, nowIso: string): number {
  const invNum = invoice.invoiceNumber;
  if (!invNum) return 0;
  const reversal: LedgerEntry[] = [];
  const seen = new Set<string>();
  for (const entry of state.ledger) {
    if (entry.contractId !== invNum) continue;
    const key = `billing:refund:inv:${entry.idempotencyKey || entry.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    reversal.push({
      id: `LED-RFI-${entry.id}-${crypto.randomBytes(3).toString('hex')}`,
      idempotencyKey: key,
      contractId: invNum,
      txType: 'refund',
      debitAccount: entry.creditAccount,
      creditAccount: entry.debitAccount,
      amountUsd: Math.round((entry.amountUsd || 0) * 100) / 100,
      currency: 'USD',
      provider: entry.provider || 'Paystack',
      jurisdiction: entry.jurisdiction || 'Global',
      description: `Refund reversal ${reference} (${invNum})`,
      timestamp: nowIso,
      reconciled: invoice.status === 'paid' && invoice.paystackReference === reference,
    } as LedgerEntry);
  }
  const payable = reversal.filter((e) => Number.isFinite(e.amountUsd) && e.amountUsd > 0);
  if (payable.length === 0) return 0;
  const posted = postIdempotentLedgerEntries(state.ledger, payable);
  state.ledger = posted.ledger;
  return posted.inserted;
}

/**
 * Record a billable overage line (USD per meter) when prepaid packs are
 * exhausted; the draft overage invoice route settles these arrears.
 */
export function recordOverage(state: MarketplaceState, meter: string, units: number, unitUsd: number): void {
  const n = Math.max(1, Math.round(units));
  state.billing.overageUnits[meter] = (state.billing.overageUnits[meter] || 0) + n;
  const usd = n * (Number.isFinite(unitUsd) ? unitUsd : 0);
  state.billing.overageUsd[meter] = (state.billing.overageUsd[meter] || 0) + usd;
}

/** Verification-run units available before the hard gate (plan pool + prepaid packs + trial virtual entitlement). */
export function verificationRunsAvailable(state: MarketplaceState): number {
  const pool = Math.max(0, state.billing.verificationRunsRemaining) + Math.max(0, state.billing.verificationRunsGranted);
  try {
    if (trialActive(state)) {
      const entitlements = effectivePlanEntitlements(state);
      return Math.max(pool, entitlements.includedVerificationRuns - Math.max(0, state.billing.verificationRunsUsed));
    }
  } catch {
    /* fall through to pool */
  }
  return pool;
}

/**
 * Meter one authenticated developer API call. Included monthly quota is used
 * first; prepaid API credits cover overage. Throws when both are exhausted.
 */
export function consumeApiCall(state: MarketplaceState): { source: 'included' | 'credits' } {
  maybeResetCycleMeters(state);
  if (state.billing.apiCallsUsed < state.billing.apiCallsIncluded) {
    state.billing.apiCallsUsed += 1;
    return { source: 'included' };
  }
  // Trial tenants run on the trial plan's full API entitlement while active.
  if (trialActive(state) && state.billing.apiCallsUsed < effectivePlanEntitlements(state).includedApiCalls) {
    state.billing.apiCallsUsed += 1;
    return { source: 'included' };
  }
  if (state.billing.apiCreditsRemaining > 0) {
    state.billing.apiCreditsRemaining -= 1;
    state.billing.apiCallsUsed += 1;
    state.billing.apiCallsBilledOverage += 1;
    return { source: 'credits' };
  }
  recordOverage(state, 'api_calls', 1, overageUnitUsd('api_calls'));
  throw new QuotaExceededError(
    `PAYMENT_REQUIRED: API call quota exhausted. Purchase an API credit pack or upgrade your plan at ${purchaseBillingUrl()} to continue.`,
    'PAYMENT_REQUIRED'
  );
}

/** Plan attached to the organization right now (fallback: free tier). */
export function currentBillingPlan(state: MarketplaceState): BillingPlan {
  if (trialActive(state)) {
    return getBillingPlan('enterprise_growth') || getBillingPlan('operator_exchange')!;
  }
  return planByName(state.organization.plan) || getBillingPlan('operator_exchange')!;
}

export function seatLimitFor(state: MarketplaceState): number {
  sweepLapsedAddonGrants(state);
  const plan = currentBillingPlan(state);
  return seatLimit(plan, state.billing.seatsGranted);
}

export function storageQuotaBytesFor(state: MarketplaceState): number {
  sweepLapsedAddonGrants(state);
  const plan = currentBillingPlan(state);
  return storageQuotaBytes(plan, state.billing.storageGrantedMb);
}

export function emailQuotaFor(state: MarketplaceState): number {
  sweepLapsedAddonGrants(state);
  const plan = currentBillingPlan(state);
  return emailQuota(plan, state.billing.emailsGranted);
}

export function exportQuotaFor(state: MarketplaceState): number {
  sweepLapsedAddonGrants(state);
  const plan = currentBillingPlan(state);
  return exportQuota(plan, state.billing.exportsGranted);
}

export function workspaceLimitFor(state: MarketplaceState): number {
  sweepLapsedAddonGrants(state);
  const plan = currentBillingPlan(state);
  return workspaceLimit(plan, state.billing.workspacesGranted);
}

export function liveWorkspaces(state: MarketplaceState): number {
  return state.workspaces.filter((w) => LIVE_WORKSPACE_STATUSES.includes(w.status)).length;
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
  return `${bytes} B`;
}

const UPGRADE_PROMPT = 'upgrade your plan';

/** Meter one artifact upload; throws 403-class quota error over the plan+add-on storage quota. */
export function consumeStorageUpload(state: MarketplaceState, bytes: number): void {
  maybeResetCycleMeters(state);
  const quota = storageQuotaBytesFor(state);
  if (state.billing.storageBytesUsed + bytes > quota) {
    throw new QuotaExceededError(
      `Storage quota exceeded: ${fmtBytes(state.billing.storageBytesUsed)} of ${fmtBytes(quota)} stored. Free up storage or ${UPGRADE_PROMPT} to keep uploading deliverables.`,
      'UPGRADE_REQUIRED'
    );
  }
  state.billing.storageBytesUsed += bytes;
}

/**
 * Refund metered bytes when stored objects leave (failed upload rollback). The
 * quota counts bytes actually stored, so deletes refund instead of waiting for
 * a cycle reset that would zero persistent storage.
 */
export function refundStorageBytes(state: MarketplaceState, bytes: number): void {
  const refund = Math.max(0, Math.min(Math.round(bytes), Math.max(0, state.billing.storageBytesUsed)));
  state.billing.storageBytesUsed -= refund;
}

/** Meter one audit export run; throws over the plan+add-on export quota. */
export function consumeExportRun(state: MarketplaceState): void {
  maybeResetCycleMeters(state);
  const quota = exportQuotaFor(state);
  if (state.billing.exportsRunThisCycle >= quota) {
    throw new QuotaExceededError(
      `Export quota exceeded: ${state.billing.exportsRunThisCycle} of ${quota} exports used this cycle. Purchase an export add-on or ${UPGRADE_PROMPT} to export again.`,
      'UPGRADE_REQUIRED'
    );
  }
  state.billing.exportsRunThisCycle += 1;
}

/** Reserve one organization seat for an invite; throws SEAT_LIMIT over the plan+add-on seat limit. */
export function assertSeatAvailable(state: MarketplaceState, extraMembers = 1): void {
  const limit = seatLimitFor(state);
  if (state.organization.members.length + extraMembers > limit) {
    throw new QuotaExceededError(
      `Seat limit reached: ${state.organization.members.length} of ${limit} seats used. Remove a member or ${UPGRADE_PROMPT} to add more named workspace members.`,
      'SEAT_LIMIT'
    );
  }
}

/** Reserve one active-workspace slot before awarding a contract; throws over the plan+add-on workspace limit. */
export function assertWorkspaceSlot(state: MarketplaceState): void {
  const limit = workspaceLimitFor(state);
  const live = liveWorkspaces(state);
  state.billing.activeWorkspaces = live;
  if (live >= limit) {
    throw new QuotaExceededError(
      `Active workspace limit reached: ${live} of ${limit} active workspaces. Complete or pause a workspace or ${UPGRADE_PROMPT} to run more collaborations.`,
      'UPGRADE_REQUIRED'
    );
  }
}

/** True when the cycle email meter is below the plan+add-on email quota. */
export function emailQuotaRemaining(state: MarketplaceState): number {
  const quota = emailQuotaFor(state);
  return Math.max(0, quota - state.billing.emailsSentThisCycle);
}

export function meterEmailSent(state: MarketplaceState): void {
  state.billing.emailsSentThisCycle += 1;
}

/** HTTP 403 quota error body: QUOTA_EXCEEDED (or SEAT_LIMIT) with the upgrade prompt code. */
export function sendQuotaError(res: Response, err: QuotaExceededError, code = 'QUOTA_EXCEEDED'): void {
  // Credits-ledger insufficiency (prepaid packs exhausted) is PAYMENT_REQUIRED 402
  // with a purchase URL; plan-limit refusals stay UPGRADE_REQUIRED 403.
  if (err.code === 'PAYMENT_REQUIRED') {
    res.status(402).json({
      error: err.message,
      code: 'PAYMENT_REQUIRED',
      purchaseUrl: purchaseBillingUrl(),
      traceId: res.getHeader('X-Request-Id') || undefined,
    });
    return;
  }
  res.status(403).json({
    error: err.message,
    code,
    upgradeCode: 'UPGRADE_REQUIRED',
    traceId: res.getHeader('X-Request-Id') || undefined,
  });
}

async function handlePaystackWebhookEvent(
  state: MarketplaceState,
  eventType: string,
  data: Record<string, unknown>,
  eventKey: string
): Promise<{ status: PaymentWebhookEvent['status']; note: string }> {
  const now = new Date().toISOString();

  switch (eventType) {
    case 'charge.success': {
      const reference = String(data.reference || '');
      const tx = state.paymentTransactions.find((t) => t.reference === reference);
      if (tx) {
        if (tx.status === 'success') {
          return { status: 'duplicate', note: `Transaction ${reference} was already finalised.` };
        }
        const expectedAmount = tx.paystackAmountSubunit;
        const receivedAmountRaw = data.amount;
        const receivedAmount = typeof receivedAmountRaw === 'number' ? receivedAmountRaw : Number(receivedAmountRaw);
        if (!Number.isFinite(receivedAmount) || receivedAmount !== expectedAmount) {
          // Fail loudly (retryable) so Paystack redelivers instead of orphaning a
          // paid charge: a success whose amount is missing or drifts from the
          // checkout must never finalise silently.
          throw new Error(
            `Amount mismatch for ${reference}: expected ${expectedAmount} subunit, received ${receivedAmountRaw === undefined || receivedAmountRaw === null ? 'missing' : receivedAmountRaw}.`
          );
        }
        const dataCurrencyRaw = data.currency;
        const dataCurrency =
          typeof dataCurrencyRaw === 'string' ? dataCurrencyRaw.trim().toUpperCase() : '';
        if (!dataCurrency || dataCurrency !== String(tx.currency || '').trim().toUpperCase()) {
          throw new Error(
            `Currency mismatch for ${reference}: expected ${tx.currency}, received ${typeof dataCurrencyRaw === 'string' && dataCurrencyRaw ? dataCurrencyRaw : 'missing'}.`
          );
        }
        const planObj = data.plan as { plan_code?: string } | string | undefined;
        const planCode = typeof planObj === 'object' && planObj ? planObj.plan_code : undefined;
        const finalized = await finalizePaymentTransaction(state, tx, {
          source: 'webhook',
          paidAt: typeof data.paid_at === 'string' ? data.paid_at : typeof data.paidAt === 'string' ? data.paidAt : undefined,
          channel: typeof data.channel === 'string' ? data.channel : undefined,
          paystackTransactionId: typeof data.id === 'number' ? data.id : undefined,
          paystackPlanCode: planCode,
        });
        if (finalized.alreadyProcessed) {
          return {
            status: 'duplicate',
            note: `Transaction ${reference} is already in a terminal state; no state mutation applied.`,
          };
        }
        pushNotification(state, {
          title: 'Payment confirmed via Paystack webhook',
          body: `Reference ${reference} was verified and reconciled from a signed Paystack webhook.`,
          category: 'payment',
          targetRoute: '/app/billing',
        });
        return { status: 'processed', note: `Finalised transaction ${reference} from signed charge.success webhook.` };
      }

      // Renewal charge for an existing Paystack subscription (no local checkout tx).
      const subscription = findSubscriptionForWebhook(state, data);
      if (subscription) {
        if (subscription.mode !== 'live') {
          return {
            status: 'ignored',
            note: `charge.success renewal refused: subscription ${subscription.id} is not live mode.`,
          };
        }
        const result = await processSubscriptionRenewal(state, {
          subscription,
          reference: reference || eventKey,
          amountSubunit: data.amount == null ? undefined : Number(data.amount),
          currency: typeof data.currency === 'string' ? data.currency : undefined,
          paidAt: typeof data.paid_at === 'string' ? data.paid_at : undefined,
          mode: subscription.mode,
        });
        return {
          status: result.duplicate ? 'duplicate' : result.ignored ? 'ignored' : 'processed',
          note: result.duplicate
            ? `Renewal ${reference} already recorded.`
            : result.ignored
            ? `Renewal ${reference} refused for subscription ${subscription.id}.`
            : `Renewal charge ${reference} recorded for subscription ${subscription.id}.`,
        };
      }
      return { status: 'ignored', note: `charge.success reference ${reference || 'unknown'} did not match a local transaction or subscription.` };
    }

    case 'subscription.create': {
      const subData = (data.subscription || data) as Record<string, unknown>;
      const planObj = (data.plan || subData.plan || {}) as Record<string, unknown>;
      const planCode = String(planObj.plan_code || '');
      const subCode = String(subData.subscription_code || data.subscription_code || '');
      const emailToken = String(data.email_token || subData.email_token || '');
      let sub = state.subscriptions.find((s) => s.paystackSubscriptionCode && s.paystackSubscriptionCode === subCode);
      if (!sub && planCode) {
        sub = state.subscriptions.find(
          (s) =>
            s.organizationId === state.organization.id &&
            s.status === 'active' &&
            !s.paystackSubscriptionCode &&
            (!s.paystackPlanCode || s.paystackPlanCode === planCode)
        );
      }
      if (!sub) {
        return { status: 'ignored', note: `No local subscription matched Paystack subscription.create (${subCode || 'no code'}).` };
      }
      if (subCode) sub.paystackSubscriptionCode = subCode;
      if (emailToken) sub.paystackEmailToken = emailToken;
      if (planCode) sub.paystackPlanCode = planCode;
      if (typeof data.next_payment_date === 'string') sub.nextBillingAt = data.next_payment_date;
      sub.updatedAt = now;
      pushAudit(state, 'Paystack Webhook', 'billing.subscription_linked', sub.id, `Linked Paystack subscription ${subCode || '(pending)'} to ${sub.planName}.`);
      // If the organization already requested cancellation before Paystack
      // reported the subscription code, disable it now so it cannot renew.
      if (sub.cancelAtPeriodEnd && subCode && emailToken) {
        try {
          await paystackDisableSubscription({ code: subCode, token: emailToken });
          pushAudit(state, 'Paystack Webhook', 'billing.subscription_disable_requested', sub.id, `Cancellation requested before linking; disabled Paystack subscription ${subCode}.`);
        } catch (err) {
          pushAudit(
            state,
            'Paystack Webhook',
            'billing.subscription_disable_failed',
            sub.id,
            `Cancellation requested before linking but Paystack disable failed: ${err instanceof Error ? err.message : 'unknown error'}.`,
            'flagged'
          );
        }
      }
      return { status: 'processed', note: `Linked Paystack subscription code ${subCode || 'n/a'} to ${sub.id}.` };
    }

    case 'invoice.create': {
      const inv = data as Record<string, unknown>;
      return {
        status: 'processed',
        note: `Scheduled renewal invoice observed (${String(inv.invoice_code || inv.id || 'unknown')}); awaiting charge result.`,
      };
    }

    case 'invoice.update': {
      const inv = data as Record<string, unknown>;
      const status = String(inv.status || '').toLowerCase();
      const paid = inv.paid === true || status === 'success';
      if (!paid) {
        return { status: 'ignored', note: `invoice.update status "${status || 'unknown'}" is not a successful payment.` };
      }
      const subRaw = inv.subscription;
      const subCode =
        typeof subRaw === 'string'
          ? subRaw
          : subRaw && typeof subRaw === 'object'
          ? String((subRaw as Record<string, unknown>).subscription_code || '')
          : '';
      const sub =
        state.subscriptions.find((s) => s.paystackSubscriptionCode && s.paystackSubscriptionCode === subCode) ||
        (typeof subRaw === 'object' && subRaw ? findSubscriptionForWebhook(state, subRaw as Record<string, unknown>) : undefined);
      if (!sub) {
        return { status: 'ignored', note: `invoice.update did not match a local subscription (${subCode || 'no code'}).` };
      }
      const reference = String(inv.reference || inv.invoice_code || inv.id || eventKey);
      if (sub.mode !== 'live') {
        return { status: 'ignored', note: `invoice.update renewal refused: subscription ${sub.id} is not live mode.` };
      }
      const result = await processSubscriptionRenewal(state, {
        subscription: sub,
        reference,
        amountSubunit: inv.amount == null ? undefined : Number(inv.amount),
        currency: typeof inv.currency === 'string' ? inv.currency : undefined,
        paidAt: typeof inv.paid_at === 'string' ? inv.paid_at : undefined,
        mode: sub.mode,
      });
      return {
        status: result.duplicate ? 'duplicate' : result.ignored ? 'ignored' : 'processed',
        note: result.duplicate
          ? `Renewal ${reference} already recorded.`
          : result.ignored
          ? `Renewal ${reference} refused for subscription ${sub.id}.`
          : `Renewal invoice ${reference} recorded for ${sub.id}.`,
      };
    }

    case 'invoice.payment_failed': {
      const inv = data as Record<string, unknown>;
      const subCode =
        typeof inv.subscription === 'object' && inv.subscription
          ? String((inv.subscription as Record<string, unknown>).subscription_code || '')
          : String(inv.subscription || '');
      const sub = state.subscriptions.find((s) => s.paystackSubscriptionCode && s.paystackSubscriptionCode === subCode);
      if (!sub) {
        return { status: 'ignored', note: `invoice.payment_failed did not match subscription ${subCode || '(none)'}.` };
      }
      const reason = String(inv.gateway_response || inv.message || 'charge_failed');
      sub.status = 'past_due';
      sub.updatedAt = now;
      pushAudit(state, 'Paystack Webhook', 'billing.subscription_payment_failed', sub.id, `Renewal charge failed for ${sub.planName}: ${reason}.`, 'flagged');
      pushNotification(state, {
        title: `Payment failed — ${sub.planName}`,
        body: `Paystack reported a failed renewal charge (${reason}). Update payment details in Billing & Plans.`,
        category: 'payment',
        targetRoute: '/app/billing',
      });
      await safeEmail(() =>
        dispatchEmail(state, {
          eventType: 'billing.subscription.payment_failed',
          to: recipientsFor(state, 'billing'),
          resourceId: sub.id,
          data: { planName: sub.planName, reason, modeLabel: 'Live' },
        })
      );
      await enqueueWebhookEvent(state, 'billing.subscription.payment_failed', {
        summary: `Renewal payment failed for ${sub.planName}`,
        planName: sub.planName,
        reason,
        subscriptionId: sub.id,
        periodEnd: sub.currentPeriodEnd,
      });
      return { status: 'processed', note: `Marked ${sub.id} past_due after failed renewal (${reason}).` };
    }

    case 'subscription.not_renew': {
      const subCode = String(data.subscription_code || '');
      const sub = state.subscriptions.find((s) => s.paystackSubscriptionCode && s.paystackSubscriptionCode === subCode);
      if (!sub) return { status: 'ignored', note: `subscription.not_renew did not match ${subCode || '(none)'}.` };
      sub.status = 'non_renewing';
      sub.cancelAtPeriodEnd = true;
      sub.updatedAt = now;
      pushAudit(state, 'Paystack Webhook', 'billing.subscription_non_renewing', sub.id, `${sub.planName} will not renew.`);
      await safeEmail(() =>
        dispatchEmail(state, {
          eventType: 'billing.subscription.non_renewing',
          to: recipientsFor(state, 'billing'),
          resourceId: sub.id,
          data: { planName: sub.planName, periodEnd: sub.currentPeriodEnd.slice(0, 10) },
        })
      );
      return { status: 'processed', note: `Subscription ${sub.id} marked non_renewing.` };
    }

    case 'subscription.disable': {
      const subCode = String(data.subscription_code || '');
      const sub = state.subscriptions.find((s) => s.paystackSubscriptionCode && s.paystackSubscriptionCode === subCode);
      if (!sub) return { status: 'ignored', note: `subscription.disable did not match ${subCode || '(none)'}.` };
      sub.status = 'cancelled';
      sub.cancelAtPeriodEnd = false;
      sub.cancelledAt = now;
      sub.updatedAt = now;
      const hasOtherActive = state.subscriptions.some(
        (s) => s.organizationId === sub.organizationId && s.id !== sub.id && (s.status === 'active' || s.status === 'past_due' || s.status === 'non_renewing')
      );
      if (!hasOtherActive) {
        sweepLapsedAddonGrants(state);
        const fallback = getBillingPlan('operator_exchange');
        state.organization.plan = 'Operator Exchange';
        if (fallback) {
          state.billing.verificationRunsRemaining = fallback.includedVerificationRuns;
          state.billing.apiCallsIncluded = fallback.includedApiCalls;
          // Stored bytes persist across cancellation: files stay in MinIO, so
          // the quota counter keeps counting them until they are deleted.
          state.billing.emailsSentThisCycle = 0;
          state.billing.exportsRunThisCycle = 0;
        }
      }
      pushAudit(state, 'Paystack Webhook', 'billing.subscription_disabled', sub.id, `${sub.planName} subscription disabled at Paystack.`);
      pushNotification(state, {
        title: `Subscription ended — ${sub.planName}`,
        body: `${sub.planName} was disabled by Paystack. Organization moved to Operator Exchange entitlements.`,
        category: 'payment',
        targetRoute: '/app/billing',
      });
      await safeEmail(() =>
        dispatchEmail(state, {
          eventType: 'billing.subscription.cancelled',
          to: recipientsFor(state, 'billing'),
          resourceId: sub.id,
          data: { planName: sub.planName, periodEnd: sub.currentPeriodEnd.slice(0, 10) },
        })
      );
      await enqueueWebhookEvent(state, 'billing.subscription.cancelled', {
        summary: `Subscription ${sub.planName} disabled at Paystack`,
        planName: sub.planName,
        subscriptionId: sub.id,
        periodEnd: sub.currentPeriodEnd,
      });
      return { status: 'processed', note: `Subscription ${sub.id} disabled and entitlements downgraded.` };
    }

    case 'transfer.success':
    case 'transfer.failed':
    case 'transfer.reversed': {
      const result = await applyPayoutTransferEvent(state, state.organization.id, eventType, data);
      if (!result.matched) {
        pushAudit(state, 'Paystack Webhook', `payout.${eventType.replace('.', '_')}`, String(data.reference || data.transfer_code || 'payout'), `Paystack ${eventType} did not match a local payout request.`, 'flagged');
        return { status: 'ignored', note: result.note };
      }
      return {
        status: result.duplicate ? 'duplicate' : 'processed',
        note: result.note,
      };
    }

    default: {
      // Reversal events: refund.* and charge.dispute must reverse the booked
      // payment entries so refunded money stops being revenue/clearing credit.
      if (eventType.startsWith('refund.') || eventType.startsWith('charge.dispute')) {
        const reversalReference = String(data.reference || data.id || eventKey || 'refund');
        const txIdRef = data.transaction && typeof data.transaction === 'object' ? String((data.transaction as Record<string, unknown>).reference || '') : '';
        const tx =
          state.paymentTransactions.find((t) => t.reference === String(data.reference || '')) ||
          state.paymentTransactions.find((t) => txIdRef && t.reference === txIdRef) ||
          state.paymentTransactions.find((t) => data.id !== undefined && Number(t.paystackTransactionId) === Number(data.id));
        if (!tx) {
          // Renewal-style charges book invoice-backed entries without a checkout
          // transaction row: mirror the matching invoice's ledger entries anyway.
          const invByRef = state.billingInvoices.find((inv) => inv.paystackReference === reversalReference);
          if (invByRef) {
            const nowIso = new Date().toISOString();
            const inserted = postInvoiceReversal(state, invByRef, reversalReference, nowIso);
            pushAudit(state, 'Paystack Webhook', `billing.${eventType.replace(/\./g, '_')}`, invByRef.invoiceNumber, `${eventType} reversal posted ${inserted} ledger entries for invoice ${invByRef.invoiceNumber}.`, 'flagged');
            pushNotification(state, {
              title: `Payment reversed — ${eventType}`,
              body: `Paystack reported ${eventType} for invoice ${invByRef.invoiceNumber}; reversal ledger posted.`,
              category: 'payment',
              targetRoute: '/app/billing',
            });
            return { status: 'processed', note: `${eventType} reversal posted ${inserted} ledger entries for invoice ${invByRef.invoiceNumber}.` };
          }
          pushAudit(state, 'Paystack Webhook', `billing.${eventType.replace(/\./g, '_')}`, reversalReference, `Paystack ${eventType} did not match a local payment transaction.`, 'flagged');
          return { status: 'ignored', note: `${eventType} did not match a local payment transaction ${reversalReference}.` };
        }
        const nowIso = new Date().toISOString();
        const inserted = postPaymentReversal(state, tx, reversalReference, nowIso);
        tx.status = 'reversed';
        tx.updatedAt = nowIso;
        pushAudit(state, 'Paystack Webhook', `billing.${eventType.replace(/\./g, '_')}`, tx.id, `${eventType} reversal posted ${inserted} ledger entries for ${tx.reference}.`, 'flagged');
        pushNotification(state, {
          title: `Payment reversed — ${eventType}`,
          body: `Paystack reported ${eventType} for transaction ${tx.reference}; reversal ledger posted.`,
          category: 'payment',
          targetRoute: '/app/billing',
        });
        return { status: 'processed', note: `${eventType} reversal posted ${inserted} ledger entries for ${tx.reference}.` };
      }
      return { status: 'ignored', note: `Unhandled Paystack event type "${eventType}".` };
    }
  }
}

function findSubscriptionForWebhook(state: MarketplaceState, data: Record<string, unknown>): Subscription | undefined {
  const subCode = String(data.subscription_code || '');
  if (subCode) {
    // Exact code match only for live subscriptions that can still renew: a
    // cancelled/completed subscription is never resurrected by a renewal event.
    const direct = state.subscriptions.find(
      (s) =>
        s.paystackSubscriptionCode === subCode &&
        s.mode === 'live' &&
        (s.status === 'active' || s.status === 'past_due' || s.status === 'non_renewing')
    );
    if (direct) return direct;
  }
  const planObj = data.plan as { plan_code?: string; planCode?: string } | string | undefined;
  const planCode =
    typeof planObj === 'object' && planObj ? String(planObj.plan_code || planObj.planCode || '') : typeof planObj === 'string' ? planObj : '';
  const candidates = state.subscriptions
    .filter(
      (s) =>
        s.mode === 'live' &&
        (s.status === 'active' || s.status === 'past_due' || s.status === 'non_renewing')
    )
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  if (planCode) {
    return candidates.find((s) => s.paystackPlanCode === planCode);
  }
  // An unmatchable renewal is ignored rather than guessed onto an arbitrary subscription.
  return undefined;
}

export function registerBillingRoutes(app: Express, helpers: BillingRouteHelpers) {
  const { broadcastEvent, sendError } = helpers;

  // ========== Public pricing catalog ==========
  app.get('/api/v1/billing/plans', (_req, res) => {
    res.json({
      plans: BILLING_PLANS,
      addons: BILLING_ADDONS,
      paystack: getPaystackPublicStatus(),
      email: getEmailProviderStatus(),
      currencyNote:
        'Prices are denominated in USD. Paystack charges in PAYSTACK_CURRENCY; configure PAYSTACK_FX_RATES when using a non-USD currency.',
    });
  });

  // ========== Authenticated billing summary ==========
  app.get('/api/v1/billing/summary', (_req, res) => {
    const state = loadState();
    const planFromOrg =
      BILLING_PLANS.find((p) => p.name === state.organization.plan) ||
      getBillingPlan('operator_exchange')!;
    const subscriptions = [...state.subscriptions].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    const activeSubscription = subscriptions.find((s) => ['active', 'past_due', 'non_renewing'].includes(s.status));
    const revenue = summarizeBillingRevenue({
      contracts: state.contracts,
      subscriptions: state.subscriptions,
      ledger: state.ledger,
    });
    res.json({
      organization: {
        id: state.organization.id,
        name: state.organization.name,
        plan: state.organization.plan,
        billingEmail: billingEmail(state),
      },
      currentPlanId: planFromOrg.id,
      plan: planFromOrg,
      subscription: activeSubscription || null,
      subscriptions,
      balances: {
        verificationRunsRemaining: state.billing.verificationRunsRemaining,
        verificationRunsUsed: state.billing.verificationRunsUsed,
        apiCallsIncluded: state.billing.apiCallsIncluded,
        apiCallsUsed: state.billing.apiCallsUsed,
        apiCallsRemainingIncluded: Math.max(0, state.billing.apiCallsIncluded - state.billing.apiCallsUsed),
        apiCreditsRemaining: state.billing.apiCreditsRemaining,
        apiCallsBilledOverage: state.billing.apiCallsBilledOverage,
        seatsIncluded: seatLimit(planFromOrg, state.billing.seatsGranted),
        seatsUsed: state.organization.members.length,
        storageBytesUsed: state.billing.storageBytesUsed,
        storageQuotaBytes: storageQuotaBytes(planFromOrg, state.billing.storageGrantedMb),
        emailsSentThisCycle: state.billing.emailsSentThisCycle,
        emailsIncluded: emailQuota(planFromOrg, state.billing.emailsGranted),
        exportsRunThisCycle: state.billing.exportsRunThisCycle,
        exportsIncluded: exportQuota(planFromOrg, state.billing.exportsGranted),
        activeWorkspaces: liveWorkspaces(state),
        workspacesIncluded: workspaceLimit(planFromOrg, state.billing.workspacesGranted),
      },
      transactions: state.paymentTransactions.slice(0, 60),
      invoices: state.billingInvoices.slice(0, 80),
      webhookEvents: state.paymentWebhookEvents.slice(0, 60),
      revenue,
      paystack: getPaystackPublicStatus(),
      email: getEmailProviderStatus(),
      plans: BILLING_PLANS,
      addons: BILLING_ADDONS,
    });
  });

  // ========== Checkout (Paystack initialize or Test Mode simulator) ==========
  const CheckoutSchema = z.object({
    planId: z.enum(['operator_exchange', 'enterprise_growth', 'verification_api']).optional(),
    addonId: z
      .enum(['verification_single', 'verification_multi', 'compliance_pack', 'api_credits_100k', 'api_credits_500k', 'storage_50gb', 'seats_10', 'email_5k', 'export_50', 'workspace_5'])
      .optional(),
    interval: z.enum(['monthly', 'annual']).optional(),
    email: z.string().email().optional(),
  });

  app.post('/api/v1/billing/checkout', async (req, res) => {
    const parsed = CheckoutSchema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Provide a valid planId or addonId for checkout.', 'VALIDATION_ERROR');
    const { planId, addonId, interval = 'monthly' } = parsed.data;
    if (!planId && !addonId) return sendError(res, 400, 'Select a plan or an add-on to continue.', 'VALIDATION_ERROR');
    if (planId && addonId) return sendError(res, 400, 'Checkout must target either a plan or an add-on, not both.', 'VALIDATION_ERROR');

    const state = loadState();
    const customerEmail = parsed.data.email || billingEmail(state);
    const now = new Date().toISOString();
    const cfg = getPaystackConfig();

    if (addonId) {
      const addon = getBillingAddon(addonId);
      if (!addon) return sendError(res, 404, 'Add-on not found.', 'NOT_FOUND');
      let amountSubunit: number;
      try {
        amountSubunit = usdToPaystackAmount(addon.priceUsd, cfg.currency, cfg.fxRates);
      } catch (err) {
        return sendError(res, 400, err instanceof Error ? err.message : 'Unable to convert Paystack amount.', 'PAYSTACK_CURRENCY_ERROR');
      }
      const reference = `MW-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const tx: PaymentTransaction = {
        id: `ptx-${crypto.randomBytes(4).toString('hex')}`,
        reference,
        organizationId: state.organization.id,
        purpose: 'addon',
        addonId: addon.id as BillingAddonId,
        amountUsd: addon.priceUsd,
        currency: cfg.currency,
        paystackAmountSubunit: amountSubunit,
        status: 'pending',
        mode: cfg.mode,
        provider: 'paystack',
        customerEmail,
        metadata: { addonId: addon.id, organizationId: state.organization.id },
        verificationStatus: 'unverified',
        createdAt: now,
        updatedAt: now,
      };
      return initializeCheckout(state, tx, { addon, customerEmail, cfg, res, broadcastEvent });
    }

    const plan = getBillingPlan(planId!);
    if (!plan) return sendError(res, 404, 'Plan not found.', 'NOT_FOUND');

    // Only a zero-price plan switches without Paystack; Operator Exchange is
    // paid ($9/mo) and checks out through Paystack like the other plans.
    if (getPlanAmountUsd(plan, interval) === 0) {
      const existingActive = state.subscriptions.find(
        (s) => s.organizationId === state.organization.id && s.status === 'active' && s.planId === plan.id
      );
      if (existingActive) {
        return sendError(res, 409, `Your organization is already on ${plan.name}.`, 'PLAN_ALREADY_ACTIVE');
      }
      const subscription = await activateZeroDollarPlan(state, plan);
      saveState(state);
      broadcastEvent({ type: 'billing.plan_switched', summary: `Switched to ${plan.name}`, timestamp: now });
      return res.status(201).json({ free: true, transaction: null, subscription, mode: cfg.mode });
    }

    const amountUsd = getPlanAmountUsd(plan, interval);
    let amountSubunit: number;
    try {
      amountSubunit = usdToPaystackAmount(amountUsd, cfg.currency, cfg.fxRates);
    } catch (err) {
      return sendError(res, 400, err instanceof Error ? err.message : 'Unable to convert Paystack amount.', 'PAYSTACK_CURRENCY_ERROR');
    }

    const reference = `MW-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const tx: PaymentTransaction = {
      id: `ptx-${crypto.randomBytes(4).toString('hex')}`,
      reference,
      organizationId: state.organization.id,
      purpose: 'subscription',
      planId: plan.id as BillingPlanId,
      interval,
      amountUsd,
      currency: cfg.currency,
      paystackAmountSubunit: amountSubunit,
      status: 'pending',
      mode: cfg.mode,
      provider: 'paystack',
      customerEmail,
      metadata: { planId: plan.id, interval, organizationId: state.organization.id },
      verificationStatus: 'unverified',
      createdAt: now,
      updatedAt: now,
    };

    return initializeCheckout(state, tx, { plan, interval, customerEmail, cfg, res, broadcastEvent });
  });

  // ========== Transaction status / verify / test simulator ==========
  app.get('/api/v1/billing/transactions/:reference', (req, res) => {
    const state = loadState();
    const tx = state.paymentTransactions.find((t) => t.reference === req.params.reference);
    if (!tx) return sendError(res, 404, 'Payment transaction not found.', 'NOT_FOUND');
    const invoice = tx.settlementInvoiceId
      ? state.billingInvoices.find((inv) => inv.id === tx.settlementInvoiceId)
      : undefined;
    res.json({ transaction: tx, invoice: invoice || null, paystack: getPaystackPublicStatus() });
  });

  app.post('/api/v1/billing/transactions/:reference/verify', async (req, res) => {
    const state = loadState();
    const tx = state.paymentTransactions.find((t) => t.reference === req.params.reference);
    if (!tx) return sendError(res, 404, 'Payment transaction not found.', 'NOT_FOUND');
    if (tx.status === 'success') {
      return res.json({ transaction: tx, alreadyProcessed: true, mode: tx.mode });
    }
    if (tx.mode !== 'live') {
      return res.json({
        transaction: tx,
        alreadyProcessed: false,
        mode: 'test',
        testMode: true,
        message: 'Test Mode transaction: use the local simulator to complete or fail this checkout.',
      });
    }

    try {
      const verified = await paystackVerifyTransaction(tx.reference);
      const now = new Date().toISOString();
      if (verified.status === 'success') {
        if (Number(verified.amount) !== tx.paystackAmountSubunit) {
          tx.verificationStatus = 'failed';
          tx.status = 'failed';
          tx.updatedAt = now;
          pushAudit(state, 'Paystack Verify', 'billing.verify_amount_mismatch', tx.reference, `Amount mismatch: expected ${tx.paystackAmountSubunit}, got ${verified.amount}.`, 'denied');
          saveState(state);
          return sendError(res, 409, 'Paystack verification amount did not match the checkout amount.', 'AMOUNT_MISMATCH');
        }
        const verifiedCurrency = String(verified.currency || '').trim().toUpperCase();
        const txCurrency = String(tx.currency || '').trim().toUpperCase();
        if (!verifiedCurrency || verifiedCurrency !== txCurrency) {
          tx.verificationStatus = 'failed';
          tx.status = 'failed';
          tx.updatedAt = now;
          pushAudit(state, 'Paystack Verify', 'billing.verify_currency_mismatch', tx.reference, `Currency mismatch: expected ${txCurrency}, got ${verifiedCurrency || 'missing'}.`, 'denied');
          saveState(state);
          return sendError(res, 409, 'Paystack verification currency did not match the checkout currency.', 'CURRENCY_MISMATCH');
        }
        const planObj = verified.plan as { plan_code?: string } | string | null | undefined;
        const planCode = typeof planObj === 'object' && planObj ? planObj.plan_code : undefined;
        const result = await finalizePaymentTransaction(state, tx, {
          source: 'verify',
          paidAt: verified.paid_at,
          channel: verified.channel,
          paystackTransactionId: verified.id,
          paystackPlanCode: planCode,
        });
        saveState(state);
        broadcastEvent({ type: 'billing.payment_confirmed', summary: `Payment ${tx.reference} verified`, timestamp: now });
        return res.json({ transaction: tx, alreadyProcessed: result.alreadyProcessed, invoice: result.invoice, mode: 'live' });
      }

      if (['failed', 'abandoned', 'reversed'].includes(verified.status)) {
        tx.status = verified.status as PaymentTransaction['status'];
        tx.verificationStatus = 'failed';
        tx.updatedAt = now;
        pushAudit(state, 'Paystack Verify', 'billing.payment_verify_failed', tx.reference, `Paystack verify status: ${verified.status} (${verified.gateway_response || 'no gateway response'}).`, 'flagged');
        const itemName = planNameForTransaction(tx);
        await safeEmail(() =>
          dispatchEmail(state, {
            eventType: 'billing.payment_failed',
            to: recipientsFor(state, 'billing'),
            resourceId: tx.reference,
            idempotencyKey: `billing:${tx.reference}:failed`,
            data: { amount: tx.amountUsd, reference: tx.reference, itemName, reason: verified.status },
          })
        );
        saveState(state);
        return res.json({ transaction: tx, alreadyProcessed: false, mode: 'live' });
      }

      return res.json({ transaction: tx, alreadyProcessed: false, mode: 'live', message: `Paystack status: ${verified.status}` });
    } catch (err) {
      const message = err instanceof PaystackApiError ? err.message : err instanceof Error ? err.message : 'Paystack verification failed.';
      return sendError(res, err instanceof PaystackApiError ? err.statusCode : 502, message, 'PAYSTACK_VERIFY_ERROR');
    }
  });

  app.post('/api/v1/billing/transactions/:reference/simulate', async (req, res) => {
    const state = loadState();
    const tx = state.paymentTransactions.find((t) => t.reference === req.params.reference);
    if (!tx) return sendError(res, 404, 'Payment transaction not found.', 'NOT_FOUND');
    const cfg = getPaystackConfig();
    if (tx.mode !== 'test' || cfg.mode !== 'test') {
      return sendError(res, 403, 'The simulator is only available for Test Mode transactions while Paystack live mode is disabled.', 'TEST_MODE_ONLY');
    }
    if (tx.status === 'success') return res.json({ transaction: tx, alreadyProcessed: true });
    if (tx.status === 'failed' || tx.status === 'abandoned' || tx.status === 'reversed') {
      return sendError(res, 409, 'This transaction already ended in a terminal state and cannot be simulated.', 'TERMINAL_TRANSACTION');
    }

    const schema = z.object({ outcome: z.enum(['success', 'failed']).default('success') });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      return sendError(res, 400, 'Invalid simulate outcome; use "success" or "failed".', 'VALIDATION_ERROR');
    }
    const outcome = parsed.data.outcome;
    const now = new Date().toISOString();

    if (outcome === 'failed') {
      tx.status = 'failed';
      tx.verificationStatus = 'failed';
      tx.updatedAt = now;
      pushAudit(state, 'Paystack Test Simulator', 'billing.test_payment_failed', tx.reference, `Simulated failed payment for ${planNameForTransaction(tx)} (${tx.mode} mode).`, 'flagged');
      await safeEmail(() =>
        dispatchEmail(state, {
          eventType: 'billing.payment_failed',
          to: recipientsFor(state, 'billing'),
          resourceId: tx.reference,
          idempotencyKey: `billing:${tx.reference}:failed`,
          data: { amount: tx.amountUsd, reference: tx.reference, itemName: planNameForTransaction(tx), reason: 'simulated_failed' },
        })
      );
      saveState(state);
      broadcastEvent({ type: 'billing.payment_failed', summary: `Test payment ${tx.reference} marked failed`, timestamp: now });
      return res.json({ transaction: tx, simulated: true, outcome: 'failed' });
    }

    const result = await finalizePaymentTransaction(state, tx, {
      source: 'test_simulator',
      paidAt: now,
      channel: 'test_simulator',
    });
    saveState(state);
    broadcastEvent({ type: 'billing.payment_confirmed', summary: `Test payment ${tx.reference} succeeded (no real charge)`, timestamp: now });
    return res.json({
      transaction: tx,
      subscription: result.subscription,
      invoice: result.invoice,
      simulated: true,
      outcome: 'success',
      testMode: true,
      message: 'Simulated Test Mode payment completed. No money moved and no Paystack API was contacted.',
    });
  });

  // ========== Subscription cancellation ==========
  app.post('/api/v1/billing/subscriptions/:id/cancel', async (req, res) => {
    const state = loadState();
    const sub = state.subscriptions.find((s) => s.id === req.params.id);
    if (!sub) return sendError(res, 404, 'Subscription not found.', 'NOT_FOUND');
    if (!['active', 'past_due', 'non_renewing'].includes(sub.status)) {
      return sendError(res, 409, 'Subscription is not active.', 'CONFLICT');
    }
    const now = new Date().toISOString();
    let manageLink: string | undefined;

    if (sub.mode === 'live' && sub.paystackSubscriptionCode) {
      try {
        if (sub.paystackEmailToken) {
          await paystackDisableSubscription({ code: sub.paystackSubscriptionCode, token: sub.paystackEmailToken });
        } else {
          const link = await paystackSubscriptionManageLink(sub.paystackSubscriptionCode);
          manageLink = link.link;
        }
      } catch (err) {
        const message = err instanceof PaystackApiError ? err.message : err instanceof Error ? err.message : 'Paystack cancellation failed.';
        return sendError(res, 502, `Paystack could not process cancellation: ${message}`, 'PAYSTACK_CANCEL_ERROR');
      }
    }

    sub.cancelAtPeriodEnd = true;
    sub.status = 'non_renewing';
    sub.updatedAt = now;
    pushAudit(state, 'Billing Desk', 'billing.subscription_cancel_requested', sub.id, `${sub.planName} set to cancel at period end (${sub.currentPeriodEnd.slice(0, 10)}).`);
    pushNotification(state, {
      title: `Cancellation scheduled — ${sub.planName}`,
      body: `${sub.planName} will remain active until ${sub.currentPeriodEnd.slice(0, 10)} and will not renew.`,
      category: 'payment',
      targetRoute: '/app/billing',
    });
    await safeEmail(() =>
      dispatchEmail(state, {
        eventType: 'billing.subscription.non_renewing',
        to: recipientsFor(state, 'billing'),
        resourceId: sub.id,
        data: { planName: sub.planName, periodEnd: sub.currentPeriodEnd.slice(0, 10) },
      })
    );
    saveState(state);
    broadcastEvent({ type: 'billing.subscription_cancelled', summary: `${sub.planName} set to cancel at period end`, timestamp: now });
    res.json({ subscription: sub, manageLink: manageLink || null });
  });


  // ========== Usage overage invoicing ==========
  app.post('/api/v1/billing/overage-invoice', async (req, res) => {
    const state = loadState();
    const meters = Object.keys(state.billing.overageUsd || {}).filter((m) => (state.billing.overageUsd[m] || 0) > 0);
    if (meters.length === 0) {
      return sendError(res, 409, 'No billable usage overage outstanding.', 'NO_OVERAGE_OUTSTANDING');
    }
    const cfg = getPaystackConfig();
    const totalUsd = Math.round(meters.reduce((sum, m) => sum + (state.billing.overageUsd[m] || 0), 0) * 100) / 100;
    if (!Number.isFinite(totalUsd) || totalUsd <= 0) {
      return sendError(res, 409, 'Billable overage total is not payable.', 'NO_OVERAGE_OUTSTANDING');
    }
    let amountSubunit: number;
    try {
      amountSubunit = usdToPaystackAmount(totalUsd, cfg.currency, cfg.fxRates);
    } catch (err) {
      return sendError(res, 400, err instanceof Error ? err.message : 'Unable to convert overage amount.', 'PAYSTACK_CURRENCY_ERROR');
    }
    const now = new Date().toISOString();
    const reference = `MW-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const tx: PaymentTransaction = {
      id: `ptx-${crypto.randomBytes(4).toString('hex')}`,
      reference,
      organizationId: state.organization.id,
      purpose: 'overage',
      amountUsd: totalUsd,
      currency: cfg.currency,
      paystackAmountSubunit: amountSubunit,
      status: 'pending',
      mode: cfg.mode,
      provider: 'paystack',
      customerEmail: billingEmail(state),
      metadata: {
        purpose: 'overage',
        organizationId: state.organization.id,
        // Snapshot of the meters this settlement covers: the draft invoice can be
        // evicted by the 200-invoice cap before the late webhook, and the fallback
        // branch needs the meter labels to clear exactly these arrears.
        meters: meters.map((m) => ({
          meter: m,
          amountUsd: state.billing.overageUsd[m] || 0,
          units: state.billing.overageUnits[m] || 0,
        })),
      },
      verificationStatus: 'unverified',
      createdAt: now,
      updatedAt: now,
    };
    const lineItems = meters.map((m) => {
      const amountUsd = state.billing.overageUsd[m] || 0;
      const units = state.billing.overageUnits[m] || 0;
      return {
        label: `Usage overage — ${m}`,
        quantity: units > 0 ? units : 1,
        unitUsd: units > 0 ? Math.round((amountUsd / units) * 100) / 100 : amountUsd,
        amountUsd,
      };
    });
    const draft: BillingInvoice = {
      id: `binv-${crypto.randomBytes(4).toString('hex')}`,
      invoiceNumber: nextInvoiceNumber(state, 'INV'),
      organizationId: state.organization.id,
      kind: 'overage',
      transactionId: tx.id,
      status: 'open',
      currency: cfg.currency,
      amountUsd: totalUsd,
      taxUsd: 0,
      totalUsd: totalUsd,
      paystackReference: reference,
      issuedAt: now,
      lineItems,
    };
    state.billingInvoices.unshift(draft);
    if (state.billingInvoices.length > 200) state.billingInvoices = state.billingInvoices.slice(0, 200);
    pushAudit(state, 'Billing Desk', 'billing.overage_invoice_drafted', draft.invoiceNumber, `Draft overage invoice ${draft.invoiceNumber} for $${totalUsd.toLocaleString()} across ${meters.length} meter(s).`);
    saveState(state);
    const overageAddon = {
      id: 'overage_settlement',
      name: 'Usage overage settlement',
      category: 'api' as const,
      description: 'Settlement of billable usage overage arrears.',
      priceUsd: totalUsd,
      unitLabel: 'settlement',
      grants: {},
    } as unknown as BillingAddon;
    return initializeCheckout(state, tx, {
      addon: overageAddon,
      customerEmail: billingEmail(state),
      cfg,
      res,
      broadcastEvent,
    });
  });

  // ========== Paystack webhook (raw body + signature verification) ==========
  app.post('/api/v1/webhooks/paystack', async (req: ReqWithRaw, res) => {
    const rawBody = req.rawBody;
    if (!rawBody || !Buffer.isBuffer(rawBody)) {
      return sendError(res, 400, 'Raw request body unavailable for signature verification.', 'RAW_BODY_MISSING');
    }
    const webhookSecret = process.env.PAYSTACK_WEBHOOK_SECRET;
    const secretKey = process.env.PAYSTACK_SECRET_KEY;
    if (!webhookSecret && !secretKey) {
      return sendError(res, 503, 'Paystack webhooks are not configured (set PAYSTACK_WEBHOOK_SECRET or PAYSTACK_SECRET_KEY).', 'WEBHOOK_NOT_CONFIGURED');
    }
    const verification = verifyPaystackWebhookSignature({
      rawBody,
      paystackSignature: req.header('paystack-signature') || undefined,
      legacySignature: req.header('x-paystack-signature') || undefined,
      webhookSecret,
      secretKey,
    });

    if (!verification.valid) {
      const state = loadState();
      pushAudit(state, 'Paystack Webhook', 'webhook.paystack_rejected', 'webhooks/paystack', `Rejected unsigned/invalid Paystack webhook: ${verification.reason || 'signature mismatch'}.`, 'denied');
      saveState(state);
      return sendError(res, 401, 'Invalid Paystack webhook signature.', 'INVALID_SIGNATURE');
    }

    let parsedBody: { event?: string; data?: Record<string, unknown> } = {};
    try {
      parsedBody = JSON.parse(rawBody.toString('utf8')) as typeof parsedBody;
    } catch {
      return sendError(res, 400, 'Webhook body is not valid JSON.', 'INVALID_JSON');
    }
    const eventType = String(parsedBody.event || '');
    const data = (parsedBody.data || {}) as Record<string, unknown>;
    const eventKey = `${eventType}:${String(
      data.id ?? data.reference ?? data.subscription_code ?? data.invoice_code ?? data.transfer_code ?? crypto.createHash('sha1').update(rawBody).digest('hex').slice(0, 16)
    )}`;

    // Resolve the owning tenant from exact ids (top-level and nested subscription
    // objects) so multi-tenant webhooks never touch the wrong org; substring
    // matching across tenants is gone.
    const reference = typeof data.reference === 'string' ? data.reference : '';
    const transferCode = typeof data.transfer_code === 'string' ? data.transfer_code : '';
    const subCodes: string[] = [];
    const collectSubCode = (value: unknown): void => {
      if (typeof value === 'string') {
        if (value) subCodes.push(value);
      } else if (value && typeof value === 'object') {
        const o = value as Record<string, unknown>;
        collectSubCode(o.subscription_code);
      }
    };
    collectSubCode(data.subscription_code);
    collectSubCode(data.subscription);
    const invoiceObj = data.invoice as Record<string, unknown> | undefined;
    if (invoiceObj) collectSubCode(invoiceObj.subscription);
    const planObj = data.plan as Record<string, unknown> | string | undefined;
    const planCode =
      planObj && typeof planObj === 'object'
        ? String((planObj as Record<string, unknown>).plan_code || '')
        : typeof planObj === 'string'
        ? planObj
        : '';
    let tenantId: string | null = null;
    for (const entry of listTenantStates()) {
      const s = entry.state;
      const subCodeHit = subCodes.some((sc) => s.subscriptions.some((x) => x.paystackSubscriptionCode === sc));
      const planCodeHit =
        planCode !== '' &&
        (s.subscriptions.some((x) => x.paystackPlanCode === planCode) ||
          Object.values(s.billing.paystackPlanCodes).some((v) => v.code === planCode));
      const payoutHit =
        (reference && s.payoutRecords.some((p) => p.id === reference || p.providerReference === reference)) ||
        (transferCode && s.payoutRecords.some((p) => p.providerTransferCode === transferCode));
      const eventHit = s.paymentWebhookEvents.some((e) => e.eventKey === eventKey);
      if (
        (reference && s.paymentTransactions.some((t) => t.reference === reference)) ||
        subCodeHit ||
        planCodeHit ||
        payoutHit ||
        eventHit
      ) {
        tenantId = entry.tenantId;
        break;
      }
    }
    if (!tenantId) {
      const tenants = listTenantStates();
      if (tenants.length === 1) {
        tenantId = tenants[0].tenantId;
      } else if (eventType === 'subscription.create' || eventType === 'invoice.create' || eventType === 'subscription.not_renew' || eventType === 'subscription.disable') {
        // Lifecycle linking events carry no money and identify themselves by
        // subscription_code in later events; route them to the primary tenant
        // instead of 404-ing provider callbacks. Charged events stay exact-only.
        tenantId = DEFAULT_TENANT_ID;
      } else {
        return sendError(res, 404, 'Webhook owner tenant could not be resolved from exact ids.', 'UNRESOLVED_TENANT');
      }
    }

    await runWithContext({ tenantId, authType: 'system' }, async () => {
      const state = loadState(tenantId);
      const dedupe = webhookDedupeStore(state);
      // Legacy-signed replays carry no timestamp window, so bind replay
      // protection to a nonce over the raw body: once the identical body has been
      // processed successfully, any replay (even after eventKey eviction) is
      // refused; error-status retries still re-process.
      if (verification.scheme === 'x-paystack-signature') {
        const rawNonceKey = `rawbody:${crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 24)}`;
        const rawPrior = dedupe[rawNonceKey];
        if (rawPrior && rawPrior.status === 'processed') {
          recordWebhookEvent(state, {
            provider: 'paystack',
            eventType,
            eventKey,
            reference: typeof data.reference === 'string' ? data.reference : undefined,
            signatureScheme: verification.scheme,
            status: 'duplicate',
            note: `Replayed legacy-signed webhook body already processed; no state mutation applied.`,
          });
          saveState(state, tenantId);
          res.status(200).json({ received: true, duplicate: true, status: 'duplicate' });
          return;
        }
        if (!rawPrior) dedupe[rawNonceKey] = { status: 'processing', inFlight: true, at: new Date().toISOString() };
      }
      const prior = dedupe[eventKey];
      if (prior && (prior.status === 'processed' || prior.inFlight)) {
        recordWebhookEvent(state, {
          provider: 'paystack',
          eventType,
          eventKey,
          reference: typeof data.reference === 'string' ? data.reference : undefined,
          signatureScheme: verification.scheme,
          status: 'duplicate',
          note: `Duplicate delivery of already-processed event ${eventKey}; no state mutation applied.`,
        });
        if (verification.scheme === 'x-paystack-signature') {
          const rawNonceKeyDup = `rawbody:${crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 24)}`;
          const rawRowDup = dedupe[rawNonceKeyDup];
          if (rawRowDup) {
            rawRowDup.inFlight = false;
            rawRowDup.status = 'duplicate';
            rawRowDup.at = new Date().toISOString();
          }
        }
        saveState(state, tenantId);
        res.status(200).json({ received: true, duplicate: true, status: 'duplicate' });
        return;
      }
      dedupe[eventKey] = { status: 'processing', inFlight: true, at: new Date().toISOString() };

      try {
        const result = await handlePaystackWebhookEvent(state, eventType, data, eventKey);
        recordWebhookEvent(state, {
          provider: 'paystack',
          eventType,
          eventKey,
          reference: typeof data.reference === 'string' ? data.reference : undefined,
          signatureScheme: verification.scheme,
          status: result.status,
          note: result.note,
        });
        const dedupeRow = dedupe[eventKey];
        if (dedupeRow) {
          dedupeRow.inFlight = false;
          dedupeRow.status = result.status;
          dedupeRow.at = new Date().toISOString();
        }
        if (verification.scheme === 'x-paystack-signature') {
          const rawNonceKey = `rawbody:${crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 24)}`;
          const rawRow = dedupe[rawNonceKey];
          if (rawRow) {
            rawRow.inFlight = false;
            rawRow.status = result.status;
            rawRow.at = new Date().toISOString();
          }
        }
        saveState(state, tenantId);
        if (result.status === 'processed') {
          broadcastEvent({ type: 'billing.webhook_processed', summary: `${eventType} processed`, timestamp: new Date().toISOString() });
        }
        res.status(200).json({ received: true, status: result.status });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Webhook processing error';
        recordWebhookEvent(state, {
          provider: 'paystack',
          eventType,
          eventKey,
          reference: typeof data.reference === 'string' ? data.reference : undefined,
          signatureScheme: verification.scheme,
          status: 'error',
          note: message.slice(0, 300),
        });
        pushAudit(state, 'Paystack Webhook', 'webhook.paystack_error', eventKey, `Failed to process ${eventType}: ${message.slice(0, 200)}`, 'flagged');
        const dedupeRow = dedupe[eventKey];
        if (dedupeRow) {
          dedupeRow.inFlight = false;
          dedupeRow.status = 'error';
          dedupeRow.at = new Date().toISOString();
        }
        if (verification.scheme === 'x-paystack-signature') {
          const rawNonceKey = `rawbody:${crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 24)}`;
          const rawRow = dedupe[rawNonceKey];
          if (rawRow) {
            rawRow.inFlight = false;
            rawRow.status = 'error';
            rawRow.at = new Date().toISOString();
          }
        }
        saveState(state, tenantId);
        sendError(res, 500, 'Webhook processing failed; Paystack will retry.', 'WEBHOOK_PROCESSING_ERROR');
      }
    });
  });

  // ========== Resend email outbox & webhook ==========
  app.get('/api/v1/emails', (req, res) => {
    const state = loadState();
    const statusFilter = String(req.query.status || 'all');
    const query = String(req.query.q || '').toLowerCase();
    const filtered = state.emailOutbox.filter((m) => {
      if (statusFilter !== 'all' && m.status !== statusFilter) return false;
      if (query) {
        const hay = `${m.eventType} ${m.subject} ${m.to.join(' ')} ${m.category} ${m.resourceId || ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
    res.json({
      emails: filtered,
      total: state.emailOutbox.length,
      counts: {
        sent: state.emailOutbox.filter((m) => m.status === 'sent').length,
        simulated: state.emailOutbox.filter((m) => m.status === 'simulated').length,
        failed: state.emailOutbox.filter((m) => m.status === 'failed').length,
        skipped: state.emailOutbox.filter((m) => m.status === 'skipped').length,
      },
      provider: getEmailProviderStatus(),
      templates: listEmailTemplates(),
    });
  });

  app.post('/api/v1/emails/:id/retry', async (req, res) => {
    const state = loadState();
    const item = await retryOutboxEmail(state, req.params.id);
    if (!item) return sendError(res, 404, 'Outbox email not found.', 'NOT_FOUND');
    saveState(state);
    res.json(item);
  });

  app.post('/api/v1/emails/test', async (req, res) => {
    const schema = z.object({
      to: z.string().email().optional(),
      eventType: z.string().min(3).max(80).default('email.test'),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return sendError(res, 400, 'Provide a valid recipient email.', 'VALIDATION_ERROR');
    const state = loadState();
    const to = parsed.data.to || billingEmail(state);
    const email = await dispatchEmail(state, {
      eventType: parsed.data.eventType,
      to: [to],
      resourceId: `test-${Date.now()}`,
      data: {
        subjectLine: 'Themed transactional pipeline verification',
        mode: getEmailProviderStatus().mode === 'live' ? 'Live email delivery' : 'Sandbox outbox (no external delivery)',
        eventType: parsed.data.eventType,
        organizationName: state.organization.name,
      },
      details: [
        { label: 'Recipient', value: to },
        { label: 'Provider mode', value: getEmailProviderStatus().mode },
        { label: 'From address', value: getEmailProviderStatus().from },
        { label: 'Theme', value: 'Obsidian espresso · Electric chartreuse · Warm ivory' },
      ],
    });
    pushAudit(state, 'Admin Desk', 'email.test_sent', email.id, `Test email "${email.eventType}" rendered for ${to} (${email.status}).`);
    saveState(state);
    res.status(201).json(email);
  });

  app.post(['/api/v1/webhooks/resend', '/api/v1/webhooks/email-provider'], async (req: ReqWithRaw, res) => {
    const secret = process.env.RESEND_WEBHOOK_SECRET;
    if (!secret) return sendError(res, 503, 'RESEND_WEBHOOK_SECRET is not configured.', 'WEBHOOK_NOT_CONFIGURED');
    const rawBody = req.rawBody;
    if (!rawBody || !Buffer.isBuffer(rawBody)) return sendError(res, 400, 'Raw body unavailable.', 'RAW_BODY_MISSING');
    const valid = verifyResendWebhookSignature({
      rawBody,
      id: req.header('svix-id') || undefined,
      timestamp: req.header('svix-timestamp') || undefined,
      signature: req.header('svix-signature') || undefined,
      secret,
    });
    if (!valid) return sendError(res, 401, 'Invalid Resend webhook signature.', 'INVALID_SIGNATURE');
    const svixId = req.header('svix-id') || '';
    if (svixId && !claimResendWebhookMessageId(svixId)) {
      return res.json({ received: true, matched: false, duplicate: true });
    }

    let payload: { type?: string; data?: { email_id?: string; to?: string[]; subject?: string } } = {};
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as typeof payload;
    } catch {
      return sendError(res, 400, 'Invalid JSON.', 'INVALID_JSON');
    }
    const emailId = payload.data?.email_id;
    let matched = false;
    for (const entry of listTenantStates()) {
      const item = emailId ? entry.state.emailOutbox.find((m) => m.providerMessageId === emailId) : undefined;
      if (!item) continue;
      item.deliveryStatus = payload.type || 'unknown';
      pushAudit(entry.state, 'Email Webhook', `email.${payload.type || 'event'}`, item.id, `Delivery event "${payload.type}" for ${item.subject} → ${item.to.join(', ')}.`);
      saveState(entry.state, entry.tenantId);
      matched = true;
      break;
    }
    res.json({ received: true, matched });
  });
}

function planNameForTransaction(tx: PaymentTransaction): string {
  if (tx.purpose === 'subscription') return getBillingPlan(tx.planId || '')?.name || 'Subscription';
  return getBillingAddon(tx.addonId || '')?.name || 'Add-on';
}

/**
 * Resolve the Paystack plan code for one plan + interval before checkout:
 * interval-specific env code first (PAYSTACK_PLAN_<PLAN>_MONTHLY / _ANNUAL,
 * unsuffixed monthly fallback), then the live-mode cache, else create the
 * interval plan with POST /plan and cache the code in state. Throws
 * PaystackApiError when plan creation fails; the caller fails checkout.
 */
async function getPaystackPlanCode(
  state: MarketplaceState,
  params: {
    plan: BillingPlan;
    interval: BillingInterval;
    currency: string;
    amountSubunit: number;
    now: string;
  }
): Promise<string | undefined> {
  const { plan, interval, currency, amountSubunit, now } = params;
  // Plan codes are interval-specific because Paystack overrides the
  // transaction amount with the plan's amount. Env convention:
  // PAYSTACK_PLAN_<PLAN>_MONTHLY / _ANNUAL (e.g.
  // PAYSTACK_PLAN_OPERATOR_EXCHANGE_MONTHLY); the unsuffixed env name
  // PAYSTACK_PLAN_<PLAN> remains supported for monthly only.
  const baseEnv = plan.paystackPlanEnv || '';
  const envCandidates = baseEnv
    ? [`${baseEnv}_${interval.toUpperCase()}`, ...(interval === 'monthly' ? [baseEnv] : [])]
    : [];
  const envCode = envCandidates.map((name) => (process.env[name] || '').trim()).find(Boolean) || '';
  const cacheKey = planCodeCacheKey(plan.id, interval, currency);
  if (envCode) {
    state.billing.paystackPlanCodes[cacheKey] = { code: envCode, currency, mode: 'live', createdAt: now };
    return envCode;
  }
  const cached = state.billing.paystackPlanCodes[cacheKey];
  if (cached?.mode === 'live') return cached.code;
  const created = await paystackCreatePlan({
    name: `MESHWORK ${plan.name} (${interval})`,
    interval,
    amountSubunit,
    currency,
  });
  state.billing.paystackPlanCodes[cacheKey] = {
    code: created.plan_code,
    currency,
    mode: 'live',
    createdAt: now,
  };
  return created.plan_code;
}

async function initializeCheckout(
  state: MarketplaceState,
  tx: PaymentTransaction,
  ctx: {
    plan?: BillingPlan;
    addon?: BillingAddon;
    interval?: BillingInterval;
    customerEmail: string;
    cfg: ReturnType<typeof getPaystackConfig>;
    res: Response;
    broadcastEvent: BillingRouteHelpers['broadcastEvent'];
  }
) {
  const { plan, addon, interval = 'monthly', customerEmail, cfg, res, broadcastEvent } = ctx;
  const itemName = plan ? plan.name : addon?.name || 'Add-on';
  const now = new Date().toISOString();

  if (cfg.mode === 'live') {
    try {
      let planCode: string | undefined;
      if (plan) {
        planCode = await getPaystackPlanCode(state, {
          plan,
          interval,
          currency: tx.currency,
          amountSubunit: tx.paystackAmountSubunit,
          now,
        });
      }

      const callbackUrl = `${getAppUrl()}/billing/checkout?reference=${encodeURIComponent(tx.reference)}`;
      const initialized = await paystackInitializeTransaction({
        email: customerEmail,
        amountSubunit: tx.paystackAmountSubunit,
        currency: tx.currency,
        reference: tx.reference,
        callbackUrl,
        planCode,
        metadata: {
          product: 'meshwork',
          purpose: tx.purpose,
          planId: plan?.id,
          addonId: addon?.id,
          interval: plan ? interval : undefined,
          organizationId: tx.organizationId,
          transactionId: tx.id,
        },
      });
      tx.authorizationUrl = initialized.authorization_url;
      tx.accessCode = initialized.access_code;
      if (initialized.reference && initialized.reference !== tx.reference) {
        tx.reference = initialized.reference;
      }
    } catch (err) {
      tx.status = 'failed';
      tx.verificationStatus = 'failed';
      tx.updatedAt = new Date().toISOString();
      state.paymentTransactions.unshift(tx);
      saveState(state);
      const message = err instanceof PaystackApiError ? err.message : err instanceof Error ? err.message : 'Paystack initialization failed.';
      return ctx.res.status(err instanceof PaystackApiError ? err.statusCode : 502).json({
        error: message,
        code: 'PAYSTACK_INIT_ERROR',
        traceId: ctx.res.getHeader('X-Request-Id'),
      });
    }
  } else {
    tx.authorizationUrl = `${getAppUrl()}/billing/checkout?reference=${encodeURIComponent(tx.reference)}&mode=test`;
    tx.accessCode = `test_access_${crypto.randomBytes(4).toString('hex')}`;
  }

  state.paymentTransactions.unshift(tx);
  if (state.paymentTransactions.length > 200) state.paymentTransactions = state.paymentTransactions.slice(0, 200);

  pushAudit(
    state,
    'Billing Desk',
    'billing.checkout_initialized',
    tx.reference,
    `${plan ? `${plan.name} (${interval})` : addon?.name} checkout for $${tx.amountUsd.toLocaleString()} initialized in ${cfg.mode} mode.`
  );

  await safeEmail(() =>
    dispatchEmail(state, {
      eventType: 'billing.checkout.started',
      to: Array.from(new Set([customerEmail, ...recipientsFor(state, 'billing')])),
      resourceId: tx.reference,
      idempotencyKey: `billing:${tx.reference}:checkout`,
      ctaPath: `/billing/checkout?reference=${tx.reference}`,
      data: {
        itemName,
        modeLabel: cfg.mode === 'live' ? 'Live Paystack' : 'Test Mode (no charge)',
        amount: tx.amountUsd,
        reference: tx.reference,
      },
      details: [
        { label: 'Organization', value: state.organization.name },
        { label: 'Item', value: plan ? `${plan.name} · ${interval}` : addon?.name || '' },
        { label: 'Amount due', value: `$${tx.amountUsd.toLocaleString()} ${tx.currency}` },
        { label: 'Paystack mode', value: cfg.mode === 'live' ? 'Live' : 'Test Mode — local simulator, no real charge' },
        { label: 'Reference', value: tx.reference },
      ],
    })
  );

  saveState(state);
  broadcastEvent({ type: 'billing.checkout_initialized', summary: `Checkout ${tx.reference} initialized for ${itemName}`, timestamp: now });
  return res.status(201).json({
    transaction: tx,
    mode: cfg.mode,
    testMode: cfg.mode === 'test',
    free: false,
    authorizationUrl: tx.authorizationUrl,
  });
}

export {
  finalizePaymentTransaction,
  handlePaystackWebhookEvent,
  planNameForTransaction,
  pushNotification,
  pushAudit,
};
