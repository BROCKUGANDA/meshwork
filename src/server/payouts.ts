/**
 * Operator payout rails.
 *
 * Paystack Transfers are used for operators in supported Paystack transfer
 * countries/currencies (NGN, GHS, KES, ZAR) when PAYSTACK_PAYOUTS_ENABLED=true.
 * All other jurisdictions (including Uganda) remain provider-independent via
 * regional payout partners or enterprise wire — the payout is recorded as
 * `manual_required` and must be settled through the existing treasury flow.
 *
 * Live transfers are disabled by default so configuring live API keys cannot
 * accidentally move money; enable explicitly with PAYSTACK_PAYOUTS_ENABLED=true.
 */

import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { postIdempotentLedgerEntries } from '../domain/engine';
import { tenantMoneyFeaturesAllowed } from '../domain/billing';
import type { MarketplaceState, OperatorPayoutAccount, PayoutRecord } from '../domain/types';
import {
  PaystackApiError,
  getPaystackConfig,
  paystackCreateTransferRecipient,
  paystackInitiateTransfer,
  usdToPaystackAmount,
  PAYSTACK_TRANSFER_CURRENCIES,
} from './payments';
import { dispatchEmail, getAppUrl, recipientsFor } from './email';
import { flushPersistence, loadState, saveState } from './store';

interface PayoutHelpers {
  sendError: (res: Response, status: number, error: string, code: string) => void;
}

const PAYSTACK_RAILS: Record<string, { currency: string; types: string[] }> = {
  nigeria: { currency: 'NGN', types: ['nuban'] },
  ghana: { currency: 'GHS', types: ['ghipss', 'mobile_money'] },
  kenya: { currency: 'KES', types: ['kepss', 'mobile_money'] },
  'south africa': { currency: 'ZAR', types: ['basa'] },
};

const REGIONAL_PARTNER_COUNTRIES = new Set([
  'uganda', 'tanzania', 'rwanda', 'burundi', 'south sudan', 'zambia', 'malawi', 'ethiopia', 'somalia', 'drc',
]);

export function payoutRailForCountry(country: string, requestedCurrency?: string) {
  const key = country.trim().toLowerCase();
  const paystack = PAYSTACK_RAILS[key];
  if (paystack) {
    return {
      paystackSupported: true,
      provider: 'paystack' as const,
      currency: requestedCurrency || paystack.currency,
      recipientTypes: paystack.types,
    };
  }
  return {
    paystackSupported: false,
    provider: REGIONAL_PARTNER_COUNTRIES.has(key) ? ('regional_partner' as const) : ('enterprise_wire' as const),
    currency: requestedCurrency || 'USD',
    recipientTypes: ['bank_wire'],
  };
}

function operatorSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
}

export function registerPayoutRoutes(app: Express, helpers: PayoutHelpers): void {
  const { sendError } = helpers;

  app.get('/api/v1/payouts/accounts', (_req, res) => {
    const state = loadState();
    res.json({
      accounts: state.operatorPayoutAccounts,
      payouts: state.payoutRecords,
      payoutsEnabled: getPaystackConfig().payoutsEnabled,
      paystackTransferCurrencies: PAYSTACK_TRANSFER_CURRENCIES,
    });
  });

  app.post('/api/v1/payouts/accounts', async (req: Request, res: Response) => {
    const schema = z.object({
      operatorName: z.string().trim().min(2).max(100),
      country: z.string().trim().min(2).max(60),
      recipientType: z.enum(['nuban', 'ghipss', 'kepss', 'basa', 'mobile_money', 'bank_wire']),
      accountName: z.string().trim().min(2).max(100),
      accountNumber: z.string().trim().min(4).max(40),
      bankCode: z.string().trim().max(20).optional(),
      currency: z.string().trim().min(3).max(4).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, parsed.error.issues[0]?.message || 'Invalid payout account.', 'VALIDATION_ERROR');
    const state = loadState();
    const rail = payoutRailForCountry(parsed.data.country, parsed.data.currency);
    const cfg = getPaystackConfig();
    const now = new Date().toISOString();
    const accountId = `poa-${crypto.randomBytes(4).toString('hex')}`;
    const base: OperatorPayoutAccount = {
      id: accountId,
      operatorName: parsed.data.operatorName,
      country: parsed.data.country,
      currency: rail.currency.toUpperCase(),
      provider: rail.provider,
      recipientType: parsed.data.recipientType,
      accountName: parsed.data.accountName,
      accountNumber: parsed.data.accountNumber,
      bankCode: parsed.data.bankCode,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };

    if (rail.paystackSupported && rail.recipientTypes.includes(parsed.data.recipientType)) {
      const livePayouts = cfg.payoutsEnabled && cfg.configured;
      // The corridor is validated regardless of whether live payouts are enabled,
      // so mismatched currency/type never persists as a corridor that can never activate.
      if (!PAYSTACK_TRANSFER_CURRENCIES.includes(rail.currency.toUpperCase() as (typeof PAYSTACK_TRANSFER_CURRENCIES)[number])) {
        return sendError(res, 400, `Paystack transfers do not support ${rail.currency}.`, 'UNSUPPORTED_CURRENCY');
      }
      if (livePayouts) {
        try {
          const recipient = await paystackCreateTransferRecipient({
            type: parsed.data.recipientType,
            name: parsed.data.accountName,
            accountNumber: parsed.data.accountNumber,
            bankCode: parsed.data.bankCode,
            currency: rail.currency.toUpperCase(),
          });
          base.recipientCode = recipient.recipient_code;
          base.status = 'active';
          base.note = `Paystack transfer recipient ${recipient.recipient_code} created.`;
        } catch (err) {
          const message = err instanceof PaystackApiError ? err.message : err instanceof Error ? err.message : 'Paystack recipient creation failed.';
          return sendError(res, 502, `Paystack could not create the payout recipient: ${message}`, 'PAYSTACK_RECIPIENT_ERROR');
        }
      } else {
        base.status = 'pending';
        base.note = 'Saved for Paystack Transfers. Live payouts are disabled on this deployment (PAYSTACK_PAYOUTS_ENABLED=false); manual settlement remains available.';
      }
    } else {
      base.provider = rail.provider;
      base.status = 'manual_required';
      base.note = rail.paystackSupported
        ? `Recipient type "${parsed.data.recipientType}" is not supported by Paystack for ${parsed.data.country}; settle through the provider-independent ${rail.provider} rail.`
        : `${parsed.data.country} is outside Paystack's transfer network. Settle through the provider-independent ${rail.provider} rail (regional partner or enterprise wire).`;
    }

    state.operatorPayoutAccounts.unshift(base);
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: req.auth?.email || 'Treasury Desk',
      action: 'payout.account_registered',
      resource: accountId,
      tenant: state.organization.name,
      outcome: 'allowed',
      detail: `Registered ${base.provider} payout account for ${base.operatorName} (${base.country}, ${base.currency}) — status ${base.status}.`,
      timestamp: now,
    });
    saveState(state);
    res.status(201).json({ account: base });
  });

  app.get('/api/v1/payouts', (_req, res) => {
    const state = loadState();
    res.json({ payouts: state.payoutRecords });
  });

  app.post('/api/v1/payouts', async (req: Request, res: Response) => {
    const schema = z.object({
      contractId: z.string().min(2),
      payoutAccountId: z.string().min(2),
      amountUsd: z.number().min(1).max(500000).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'Provide contractId and payoutAccountId.', 'VALIDATION_ERROR');
    const state = loadState();
    if (!tenantMoneyFeaturesAllowed(state)) {
      return sendError(
        res,
        402,
        `PAYMENT_REQUIRED: operator withdraw needs an active subscription. Purchase or renew a plan at ${getAppUrl()}/app/billing to continue.`,
        'SUBSCRIPTION_REQUIRED'
      );
    }
    const contract = state.contracts.find((c) => c.id === parsed.data.contractId);
    const account = state.operatorPayoutAccounts.find((a) => a.id === parsed.data.payoutAccountId);
    if (!contract) return sendError(res, 404, 'Contract not found.', 'NOT_FOUND');
    if (!account) return sendError(res, 404, 'Operator payout account not found.', 'NOT_FOUND');
    if (contract.status !== 'settled') {
      return sendError(res, 409, 'Only settled contracts can be paid out to operators.', 'CONTRACT_NOT_SETTLED');
    }
    if (contract.operatorName.trim().toLowerCase() !== account.operatorName.trim().toLowerCase()) {
      return sendError(res, 409, `Payout account belongs to "${account.operatorName}", not contract operator "${contract.operatorName}".`, 'OPERATOR_MISMATCH');
    }
    // Reservation counts every non-reversed payout attempt for the contract
    // (pending/processing/paid/failed/manual_required alike) so a retry after a
    // failed initiation can never re-spend the same balance a second time.
    const existing = state.payoutRecords.filter((p) => p.contractId === contract.id);
    const reserved = existing.reduce((sum, p) => sum + p.amountUsd, 0);
    const remaining = Math.round((contract.operatorPayoutUsd - reserved) * 100) / 100;
    if (remaining <= 0) return sendError(res, 409, 'This contract has already been fully paid out to the operator.', 'ALREADY_PAID_OUT');
    const defaultAmount = Math.min(remaining, 500000);
    const amountUsd = Math.round((parsed.data.amountUsd ?? defaultAmount) * 100) / 100;
    if (amountUsd > remaining) {
      return sendError(res, 409, `Requested payout $${amountUsd.toLocaleString()} exceeds the unpaid operator balance $${remaining.toLocaleString()}.`, 'EXCEEDS_REMAINING');
    }

    const now = new Date().toISOString();
    const payoutId = `pay-${crypto.randomBytes(5).toString('hex')}`;
    const cfg = getPaystackConfig();
    const payout: PayoutRecord = {
      id: payoutId,
      contractId: contract.id,
      operatorName: contract.operatorName,
      agentName: contract.agentName,
      payoutAccountId: account.id,
      amountUsd,
      currency: account.currency,
      provider: account.provider,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };
    let paystackResult: { transferCode?: string; status?: string } | null = null;

    const canUsePaystack = account.provider === 'paystack' && account.status === 'active' && Boolean(account.recipientCode) && cfg.configured && cfg.payoutsEnabled;
    let amountSubunit: number | null = null;
    if (canUsePaystack) {
      try {
        amountSubunit = usdToPaystackAmount(amountUsd, account.currency, cfg.fxRates);
      } catch (err) {
        return sendError(res, 400, `Paystack payout needs an FX rate for ${account.currency}. ${err instanceof Error ? err.message : ''}`.trim(), 'FX_RATE_REQUIRED');
      }
    }
    // Insert the payout record BEFORE any Paystack network call so concurrent
    // payout requests for the same contract serialise against the reservation.
    state.payoutRecords.unshift(payout);
    saveState(state);
    await flushPersistence();
    if (canUsePaystack) {
      try {
        const transfer = await paystackInitiateTransfer({
          amountSubunit: amountSubunit!,
          recipientCode: account.recipientCode!,
          reason: `MESHWORK operator payout ${contract.id}`,
          reference: payoutId,
          narration: `MESHWORK ${contract.agentName} payout`,
        });
        payout.amountMinor = amountSubunit!;
        payout.providerReference = transfer.reference || payoutId;
        payout.providerTransferCode = transfer.transfer_code;
        payout.status = 'processing';
        payout.reason = `Paystack transfer ${transfer.transfer_code} initiated (status: ${transfer.status}). Awaiting signed transfer.success webhook.`;
        paystackResult = { transferCode: transfer.transfer_code, status: transfer.status };
      } catch (err) {
        const message = err instanceof PaystackApiError ? err.message : err instanceof Error ? err.message : 'Paystack transfer failed.';
        payout.status = 'failed';
        payout.reason = `Paystack transfer initiation failed: ${message}`;
        state.auditLog.unshift({
          id: `aud-${crypto.randomBytes(4).toString('hex')}`,
          actor: req.auth?.email || 'Treasury Desk',
          action: 'payout.failed',
          resource: payoutId,
          tenant: state.organization.name,
          outcome: 'flagged',
          detail: payout.reason || 'Paystack transfer failed',
          timestamp: now,
        });
        saveState(state);
        return sendError(res, 502, payout.reason || 'Paystack transfer failed', 'PAYSTACK_TRANSFER_ERROR');
      }
    } else if (account.provider === 'paystack') {
      payout.status = 'manual_required';
      payout.reason = account.status !== 'active' || !account.recipientCode
        ? 'Paystack payout account is not active yet. Complete recipient onboarding or settle manually.'
        : 'Paystack live payouts are disabled on this deployment (PAYSTACK_PAYOUTS_ENABLED=false). Settle through the manual treasury flow.';
    } else {
      payout.status = 'manual_required';
      payout.reason = `Operator jurisdiction routes through the provider-independent ${account.provider} rail. Record settlement with the treasury payout flow.`;
    }

    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: req.auth?.email || 'Treasury Desk',
      action: payout.status === 'processing' ? 'payout.initiated' : 'payout.manual_required',
      resource: payoutId,
      tenant: state.organization.name,
      outcome: 'allowed',
      detail: `Payout $${amountUsd.toLocaleString()} USD for ${contract.id} to ${contract.operatorName} via ${payout.provider} (${payout.status}).`,
      timestamp: now,
    });
    state.notifications.unshift({
      id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
      title: payout.status === 'processing' ? 'Operator payout initiated' : 'Operator payout queued',
      body: `$${amountUsd.toLocaleString()} for ${contract.operatorName} (${contract.id}) — ${payout.status.replace(/_/g, ' ')} via ${payout.provider}.`,
      category: 'payment',
      targetRoute: '/app/payments',
      read: false,
      timestamp: now,
    });

    const agentForEmail = state.agents.find((a) => a.operatorName === contract.operatorName || a.name === contract.agentName);
    const emailData = {
      payoutId,
      contractId: contract.id,
      amount: amountUsd.toLocaleString(),
      amountLocal: paystackResult ? `${payout.amountMinor?.toLocaleString()} ${payout.currency} minor units` : `${account.currency}`,
      provider: payout.provider === 'paystack' ? 'Paystack Transfers' : account.provider,
      reason: payout.reason || '',
    };
    const emailDetails = [
      { label: 'Payout', value: payoutId },
      { label: 'Contract', value: contract.id },
      { label: 'Operator', value: contract.operatorName },
      { label: 'Amount', value: `$${amountUsd.toLocaleString()} USD` },
      { label: 'Payout currency', value: payout.currency },
      { label: 'Rail', value: emailData.provider },
      { label: 'Status', value: payout.status.replace(/_/g, ' ') },
      ...(payout.providerTransferCode ? [{ label: 'Transfer code', value: payout.providerTransferCode }] : []),
      ...(payout.reason ? [{ label: 'Note', value: payout.reason }] : []),
    ];
    await dispatchEmail(state, {
      eventType: payout.status === 'processing' ? 'payout.paid' : 'payout.manual_required',
      to: Array.from(new Set([...recipientsFor(state, 'billing'), ...(agentForEmail ? recipientsFor(state, 'operator', agentForEmail) : [])])),
      resourceId: payoutId,
      idempotencyKey: `payout:${payoutId}:created`,
      data: {
        ...emailData,
        status: payout.status === 'processing' ? 'Processing — awaiting confirmation' : 'Queued for settlement',
      },
      details: emailDetails,
    });
    saveState(state);
    res.status(201).json({ payout, paystack: paystackResult, emailEvent: payout.status === 'processing' ? 'payout.paid' : 'payout.manual_required' });
  });
}

/**
 * Apply a Paystack transfer webhook event to the matching payout record,
 * post the payout ledger entry idempotently and emit themed emails.
 */
export async function applyPayoutTransferEvent(
  state: MarketplaceState,
  tenantId: string,
  eventType: string,
  data: Record<string, unknown>
): Promise<{ matched: boolean; duplicate?: boolean; note: string; payoutId?: string }> {
  const transferCode = typeof data.transfer_code === 'string' ? data.transfer_code : '';
  const reference = typeof data.reference === 'string' ? data.reference : '';
  const payout = state.payoutRecords.find(
    (p) =>
      (transferCode && p.providerTransferCode === transferCode) ||
      (reference && (p.providerReference === reference || p.id === reference))
  );
  if (!payout) return { matched: false, note: 'No local payout matched the transfer event.' };
  const account = state.operatorPayoutAccounts.find((a) => a.id === payout.payoutAccountId);
  const now = new Date().toISOString();
  const agent = state.agents.find((a) => a.operatorName === payout.operatorName || a.name === payout.agentName);
  const recipients = Array.from(
    new Set([...recipientsFor(state, 'billing'), ...(agent ? recipientsFor(state, 'operator', agent) : [])])
  );

  if (eventType === 'transfer.success') {
    if (payout.status === 'paid') {
      return { matched: true, duplicate: true, payoutId: payout.id, note: `Payout ${payout.id} was already marked paid.` };
    }
    // Only in-flight Paystack transfers can settle: a failed or manual payout is
    // never resurrected to paid (double settlement with its replacement).
    if (payout.status !== 'pending' && payout.status !== 'processing') {
      return {
        matched: true,
        duplicate: true,
        payoutId: payout.id,
        note: `Payout ${payout.id} is ${payout.status}; transfer.success refused.`,
      };
    }
    payout.status = 'paid';
    payout.completedAt = now;
    payout.updatedAt = now;
    if (typeof data.amount === 'number' && Number.isFinite(data.amount)) payout.amountMinor = data.amount;
    if (typeof data.transfer_code === 'string' && data.transfer_code) payout.providerTransferCode = data.transfer_code;
    const entry = {
      id: `LED-PAYOUT-${payout.id}`,
      idempotencyKey: `payout:${payout.id}:paid`,
      contractId: payout.contractId,
      txType: 'payout' as const,
      debitAccount: `payable:operator:${operatorSlug(payout.operatorName)}`,
      creditAccount: 'asset:paystack_clearing',
      amountUsd: payout.amountUsd,
      currency: 'USD' as const,
      provider: 'Paystack Transfers',
      jurisdiction: account?.country || 'Global',
      description: `Paystack transfer ${payout.providerTransferCode || payout.providerReference || payout.id} completed for ${payout.operatorName} (${payout.id})`,
      timestamp: now,
      reconciled: true,
    };
    const posted = postIdempotentLedgerEntries(state.ledger, [entry]);
    state.ledger = posted.ledger;
    payout.ledgerEntryId = entry.id;
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: 'Paystack Webhook',
      action: 'payout.paid',
      resource: payout.id,
      tenant: state.organization.name,
      outcome: 'allowed',
      detail: `Payout ${payout.id} ($${payout.amountUsd.toLocaleString()} USD) confirmed via Paystack transfer ${payout.providerTransferCode || payout.providerReference || 'n/a'}; ledger entry ${entry.id}.`,
      timestamp: now,
    });
    state.notifications.unshift({
      id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
      title: 'Operator payout completed',
      body: `$${payout.amountUsd.toLocaleString()} sent to ${payout.operatorName} (${payout.id}) via Paystack Transfers.`,
      category: 'payment',
      targetRoute: '/app/payments',
      read: false,
      timestamp: now,
    });
    await dispatchEmail(state, {
      eventType: 'payout.paid',
      to: recipients,
      resourceId: payout.id,
      idempotencyKey: `payout:${payout.id}:paid`,
      data: {
        payoutId: payout.id,
        contractId: payout.contractId,
        amount: payout.amountUsd.toLocaleString(),
        amountLocal: `${payout.amountMinor?.toLocaleString() || ''} ${payout.currency} minor units`,
        provider: 'Paystack Transfers',
      },
      details: [
        { label: 'Payout', value: payout.id },
        { label: 'Contract', value: payout.contractId },
        { label: 'Operator', value: payout.operatorName },
        { label: 'Amount settled', value: `$${payout.amountUsd.toLocaleString()} USD` },
        { label: 'Payout currency', value: `${payout.currency}${payout.amountMinor ? ` · ${payout.amountMinor.toLocaleString()} minor units` : ''}` },
        { label: 'Rail', value: 'Paystack Transfers' },
        { label: 'Transfer code', value: payout.providerTransferCode || '' },
        { label: 'Ledger entry', value: entry.id },
      ],
    });
    return { matched: true, duplicate: false, payoutId: payout.id, note: `Payout ${payout.id} marked paid and ledger entry posted.` };
  }

  if (eventType === 'transfer.failed' || eventType === 'transfer.reversed') {
    if (payout.status === 'paid' && eventType === 'transfer.reversed') {
      // Money returned after a paid transfer: post the reversal ledger entry and
      // freeze retry (the paid payout still reserves the balance) until treasury
      // confirms the funds came back.
      const reversalEntry = {
        id: `LED-PAYOUT-${payout.id}-REV`,
        idempotencyKey: `payout:${payout.id}:reversed`,
        contractId: payout.contractId,
        txType: 'payout' as const,
        debitAccount: 'asset:paystack_clearing',
        creditAccount: `payable:operator:${operatorSlug(payout.operatorName)}`,
        amountUsd: payout.amountUsd,
        currency: 'USD' as const,
        provider: 'Paystack Transfers',
        jurisdiction: account?.country || 'Global',
        description: `Reversal of Paystack transfer ${payout.providerTransferCode || payout.providerReference || payout.id} for ${payout.operatorName} (${payout.id})`,
        timestamp: now,
        reconciled: true,
      };
      const postedRev = postIdempotentLedgerEntries(state.ledger, [reversalEntry]);
      state.ledger = postedRev.ledger;
      payout.reason = `Paystack reported ${eventType}: ${String(data.reason || data.status || 'transfer reversed after paid')}. Funds returned to the Paystack balance; retry frozen pending treasury confirmation.`;
      payout.updatedAt = now;
      state.auditLog.unshift({
        id: `aud-${crypto.randomBytes(4).toString('hex')}`,
        actor: 'Paystack Webhook',
        action: 'payout.reversed',
        resource: payout.id,
        tenant: state.organization.name,
        outcome: 'flagged',
        detail: payout.reason,
        timestamp: now,
      });
      await dispatchEmail(state, {
        eventType: 'payout.failed',
        to: recipients,
        resourceId: payout.id,
        idempotencyKey: `payout:${payout.id}:reversed`,
        data: { payoutId: payout.id, contractId: payout.contractId, amount: payout.amountUsd.toLocaleString(), provider: 'Paystack Transfers', reason: payout.reason },
      });
      return { matched: true, duplicate: false, payoutId: payout.id, note: `Payout ${payout.id} reversed after paid; reversal ledger posted.` };
    }
    if (payout.status === 'paid') {
      return { matched: true, duplicate: true, payoutId: payout.id, note: `Payout ${payout.id} already paid; ${eventType} ignored.` };
    }
    payout.status = 'failed';
    payout.reason = `Paystack reported ${eventType}: ${String(data.reason || data.status || 'transfer failed')}`;
    payout.updatedAt = now;
    state.auditLog.unshift({
      id: `aud-${crypto.randomBytes(4).toString('hex')}`,
      actor: 'Paystack Webhook',
      action: 'payout.failed',
      resource: payout.id,
      tenant: state.organization.name,
      outcome: 'flagged',
      detail: payout.reason,
      timestamp: now,
    });
    state.notifications.unshift({
      id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
      title: 'Operator payout failed',
      body: `Payout ${payout.id} for ${payout.operatorName} failed (${eventType}). Review and retry or settle manually.`,
      category: 'payment',
      targetRoute: '/app/payments',
      read: false,
      timestamp: now,
    });
    await dispatchEmail(state, {
      eventType: 'payout.failed',
      to: recipients,
      resourceId: payout.id,
      idempotencyKey: `payout:${payout.id}:${eventType}`,
      data: {
        payoutId: payout.id,
        contractId: payout.contractId,
        amount: payout.amountUsd.toLocaleString(),
        provider: 'Paystack Transfers',
        reason: payout.reason,
      },
    });
    return { matched: true, duplicate: false, payoutId: payout.id, note: `Payout ${payout.id} marked failed.` };
  }
  return { matched: true, note: `Payout ${payout.id} unchanged for ${eventType}.` };
}
