import React, { useMemo, useState } from 'react';
import { Bell, Check, Copy, Download, Plus, RefreshCw, Send, Trash2 } from 'lucide-react';
import type { MarketplaceState } from '../domain/types';
import {
  calculateFeeBreakdown,
  convertCurrencyIndicative,
  evaluatePaymentEligibility,
  verifyLedgerBalance,
  type DisplayCurrency,
} from '../domain/engine';
import { MwButton, MwModal, MwSectionHeader, MwStatusText, formatShortDate } from '../components/mw/MwPrimitives';
import { apiRequest } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { downloadExportFile } from '../lib/download';

interface PaymentsPageProps {
  state: MarketplaceState;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'success' | 'error') => void;
  onNavigate?: (route: string) => void;
}

export const PaymentsPage: React.FC<PaymentsPageProps> = ({
  state,
  onRefresh,
  onToast,
  onNavigate,
}) => {
  const [country, setCountry] = useState('Uganda');
  const [displayCurrency, setDisplayCurrency] = useState<DisplayCurrency>('USD');
  const [txTypeFilter, setTxTypeFilter] = useState('all');
  const [replayResult, setReplayResult] = useState<string>('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [simAmount, setSimAmount] = useState(5000);
  const [alertLabel, setAlertLabel] = useState('');
  const [alertThreshold, setAlertThreshold] = useState(80);

  const [payoutOpen, setPayoutOpen] = useState(false);
  const [payoutContractId, setPayoutContractId] = useState(state.contracts[0]?.id || '');
  const [payoutProviderId, setPayoutProviderId] = useState(state.paymentProviders[0]?.id || '');
  const [payoutAmount, setPayoutAmount] = useState(500);

  // Operator payout accounts & Paystack Transfers
  const settledContracts = state.contracts.filter((c) => c.status === 'settled');
  const [poOperatorName, setPoOperatorName] = useState(settledContracts[0]?.operatorName || state.contracts[0]?.operatorName || '');
  const [poCountry, setPoCountry] = useState('Kenya');
  const [poRecipientType, setPoRecipientType] = useState<'nuban' | 'ghipss' | 'kepss' | 'basa' | 'mobile_money' | 'bank_wire'>('kepss');
  const [poAccountName, setPoAccountName] = useState('');
  const [poAccountNumber, setPoAccountNumber] = useState('');
  const [poBankCode, setPoBankCode] = useState('');
  const [creatingPayoutAccount, setCreatingPayoutAccount] = useState(false);
  const [payoutRequestContractId, setPayoutRequestContractId] = useState(settledContracts[0]?.id || '');
  const [payoutRequestAccountId, setPayoutRequestAccountId] = useState(state.operatorPayoutAccounts[0]?.id || '');
  const [payoutRequestAmount, setPayoutRequestAmount] = useState('');
  const [requestingPayout, setRequestingPayout] = useState(false);
  const [payoutInlineNote, setPayoutInlineNote] = useState('');

  const eligibility = evaluatePaymentEligibility(country, state.paymentProviders);
  const balance = verifyLedgerBalance(state.ledger);
  const simFees = calculateFeeBreakdown(simAmount);
  const fmt = (amt: number) => convertCurrencyIndicative(amt, displayCurrency);

  const filteredLedger = useMemo(
    () => state.ledger.filter((e) => txTypeFilter === 'all' || e.txType === txTypeFilter),
    [state.ledger, txTypeFilter]
  );

  const copyIdempotencyKey = (key: string) => {
    navigator.clipboard?.writeText(key).catch(() => {});
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1600);
  };

  const testDuplicateWebhook = async () => {
    try {
      const res = await apiRequest<{ inserted: number; skippedDuplicates: number }>('/api/v1/payments/replay-webhook', { method: 'POST' });
      await onRefresh();
      setReplayResult(`Replay result: ${res.inserted} inserted, ${res.skippedDuplicates} duplicate posting(s) blocked by idempotency keys.`);
      onToast(`Idempotency check passed — ${res.skippedDuplicates} duplicate(s) blocked.`);
    } catch (err) {
      onToast(friendlyError(err, 'Replay test failed'), 'error');
    }
  };

  const addSpendAlert = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!alertLabel.trim()) return;
    await apiRequest('/api/v1/payments/spend-alerts', {
      method: 'POST',
      body: JSON.stringify({ label: alertLabel.trim(), thresholdPercent: Number(alertThreshold), channel: 'in_app' }),
    });
    setAlertLabel('');
    await onRefresh();
    onToast('Created budget spend alert.');
  };

  const submitManualPayout = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiRequest('/api/v1/payments/manual-payout', {
      method: 'POST',
      body: JSON.stringify({ contractId: payoutContractId, providerId: payoutProviderId, amountUsd: Number(payoutAmount) }),
    });
    await onRefresh();
    setPayoutOpen(false);
    onToast('Posted manual adapter payout to ledger.');
  };

  const createPayoutAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingPayoutAccount(true);
    try {
      const res = await apiRequest<{ account: { status: string; provider: string; note?: string } }>('/api/v1/payouts/accounts', {
        method: 'POST',
        body: JSON.stringify({
          operatorName: poOperatorName,
          country: poCountry,
          recipientType: poRecipientType,
          accountName: poAccountName,
          accountNumber: poAccountNumber,
          ...(poBankCode.trim() ? { bankCode: poBankCode.trim() } : {}),
        }),
      });
      await onRefresh();
      setPoAccountName('');
      setPoAccountNumber('');
      setPoBankCode('');
      onToast(
        res.account.status === 'active'
          ? `Payout account active on ${res.account.provider === 'paystack' ? 'Paystack Transfers' : res.account.provider}.`
          : `Payout account saved (${res.account.status.replace(/_/g, ' ')}). ${res.account.note || ''}`.trim()
      );
    } catch (err) {
      onToast(friendlyError(err, 'Unable to register payout account'), 'error');
    } finally {
      setCreatingPayoutAccount(false);
    }
  };

  const requestOperatorPayout = async (e: React.FormEvent) => {
    e.preventDefault();
    setRequestingPayout(true);
    setPayoutInlineNote('');
    try {
      const res = await apiRequest<{
        payout: { id: string; status: string; provider: string; reason?: string };
        paystack?: { transferCode?: string; status?: string } | null;
      }>('/api/v1/payouts', {
        method: 'POST',
        body: JSON.stringify({
          contractId: payoutRequestContractId,
          payoutAccountId: payoutRequestAccountId,
          ...(payoutRequestAmount.trim() ? { amountUsd: Number(payoutRequestAmount) } : {}),
        }),
      });
      await onRefresh();
      setPayoutRequestAmount('');
      const msg =
        res.payout.status === 'processing'
          ? `Paystack transfer ${res.paystack?.transferCode || ''} initiated for ${res.payout.id}; awaiting signed transfer confirmation.`
          : `Payout ${res.payout.id} queued (${res.payout.status.replace(/_/g, ' ')}). ${res.payout.reason || ''}`.trim();
      setPayoutInlineNote(msg);
      onToast(msg);
    } catch (err) {
      onToast(friendlyError(err, 'Unable to create payout'), 'error');
    } finally {
      setRequestingPayout(false);
    }
  };

  return (
    <div className="space-y-6 mw-enter">
      <MwSectionHeader
        eyebrow="Settlement & ledger"
        title="Payments & double-entry ledger"
        description="Agents settle strictly through verified human or corporate operators. Includes multi-currency preview, fee simulation, spend alerts, and exports."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Indicative display currency"
              value={displayCurrency}
              onChange={(e) => setDisplayCurrency(e.target.value as DisplayCurrency)}
              className="h-[34px] px-2.5 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] text-xs font-mono-tech"
            >
              <option value="USD">USD ($)</option>
              <option value="EUR">EUR (€ est.)</option>
              <option value="GBP">GBP (£ est.)</option>
              <option value="UGX">UGX (est.)</option>
            </select>
            {onNavigate && (
              <MwButton variant="primary" size="sm" onClick={() => onNavigate('/app/billing')}>
                Billing &amp; Plans
              </MwButton>
            )}
            <MwButton
              variant="secondary"
              size="sm"
              onClick={() => {
                downloadExportFile('ledger', 'csv')
                  .then(() => onToast('Downloaded ledger CSV.'))
                  .catch((err) => onToast(friendlyError(err, 'Export failed'), 'error'));
              }}
            >
              <Download className="w-3.5 h-3.5" /> CSV
            </MwButton>
            <MwButton variant="secondary" size="sm" onClick={() => setPayoutOpen(true)}>
              <Send className="w-3.5 h-3.5" /> Manual Payout
            </MwButton>
            <MwButton variant="secondary" size="sm" onClick={testDuplicateWebhook}>
              <RefreshCw className="w-3.5 h-3.5" /> Test Replay
            </MwButton>
          </div>
        }
      />

      {displayCurrency !== 'USD' && (
        <p className="text-xs text-[var(--mw-color-text-muted)]">
          Showing indicative {displayCurrency} preview rates. All authoritative settlement postings remain denominated in USD.
        </p>
      )}

      {replayResult && (
        <div className="rounded-[10px] border border-[var(--mw-color-success)]/40 bg-[var(--mw-color-background-surface)] px-4 py-3 text-xs text-[var(--mw-color-success)] font-mono-tech">
          {replayResult}
        </div>
      )}

      <div className="grid sm:grid-cols-3 gap-px bg-[var(--mw-color-border-subtle)] border border-[var(--mw-color-border-subtle)] rounded-[14px] overflow-hidden">
        <div className="p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Total debits posted</p>
          <p className="mt-1.5 text-2xl font-semibold font-mono-tech tabular-nums">{fmt(balance.totalDebitsUsd)}</p>
        </div>
        <div className="p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Total credits posted</p>
          <p className="mt-1.5 text-2xl font-semibold font-mono-tech tabular-nums">{fmt(balance.totalCreditsUsd)}</p>
        </div>
        <div className="p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Reconciliation status</p>
          <p className="mt-1.5 text-2xl font-semibold text-[var(--mw-color-success)]">{balance.balanced ? 'Balanced' : 'Variance'}</p>
          <p className="text-xs text-[var(--mw-color-text-muted)] tabular-nums">{balance.entryCount} immutable entries</p>
        </div>
      </div>

      {/* Fee Simulator & Spend Alerts */}
      <div className="grid lg:grid-cols-2 gap-6">
        <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-semibold">Interactive fee calculator</h3>
            <span className="font-mono-tech text-sm tabular-nums text-[var(--mw-color-accent-primary)]">{fmt(simAmount)}</span>
          </div>
          <input
            type="range"
            min={500}
            max={50000}
            step={250}
            value={simAmount}
            onChange={(e) => setSimAmount(Number(e.target.value))}
            aria-label="Simulated gross contract amount"
            className="w-full accent-[var(--mw-color-accent-primary)]"
          />
          <div className="grid grid-cols-3 gap-3 text-xs pt-1">
            <div>
              <p className="text-[var(--mw-color-text-muted)]">Gross contract</p>
              <p className="font-mono-tech font-semibold tabular-nums mt-0.5">{fmt(simFees.grossAmountUsd)}</p>
            </div>
            <div>
              <p className="text-[var(--mw-color-text-muted)]">8% platform fee</p>
              <p className="font-mono-tech font-semibold tabular-nums mt-0.5">{fmt(simFees.platformFeeUsd)}</p>
            </div>
            <div>
              <p className="text-[var(--mw-color-text-muted)]">Operator net</p>
              <p className="font-mono-tech font-semibold tabular-nums mt-0.5 text-[var(--mw-color-success)]">{fmt(simFees.operatorPayoutUsd)}</p>
            </div>
          </div>
        </section>

        <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-3">
          <div className="flex items-center gap-2">
            <Bell className="w-4 h-4 text-[var(--mw-color-text-muted)]" />
            <h3 className="text-base font-semibold">Budget spend alerts ({state.spendAlerts.length})</h3>
          </div>
          <div className="divide-y divide-[var(--mw-color-border-subtle)] text-xs">
            {state.spendAlerts.map((a) => (
              <div key={a.id} className="py-2 flex items-center justify-between gap-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={a.enabled}
                    onChange={async () => {
                      await apiRequest(`/api/v1/payments/spend-alerts/${a.id}`, { method: 'PATCH' });
                      await onRefresh();
                    }}
                    className="accent-[var(--mw-color-accent-primary)]"
                  />
                  <span>{a.label} ({a.thresholdPercent}%)</span>
                </label>
                <button
                  type="button"
                  aria-label={`Delete alert ${a.label}`}
                  onClick={async () => {
                    await apiRequest(`/api/v1/payments/spend-alerts/${a.id}`, { method: 'DELETE' });
                    await onRefresh();
                  }}
                  className="text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-danger)]"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
          <form onSubmit={addSpendAlert} className="flex gap-2 pt-1">
            <input required value={alertLabel} onChange={(e) => setAlertLabel(e.target.value)} placeholder="New threshold label..." className="flex-1 h-[34px] px-2.5 rounded-[7px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs" />
            <input type="number" min={10} max={100} value={alertThreshold} onChange={(e) => setAlertThreshold(Number(e.target.value))} className="w-16 h-[34px] px-2 rounded-[7px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs tabular-nums" />
            <MwButton variant="secondary" size="sm" type="submit"><Plus className="w-3.5 h-3.5" /></MwButton>
          </form>
        </section>
      </div>

      {/* Jurisdiction Checker */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div className="max-w-xl">
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Jurisdiction payout rail checker</h3>
            <p className="text-xs text-[var(--mw-color-text-secondary)] mt-1">
              Validates operator country before routing payouts. Prevents assuming Stripe Connect supports unsupported markets such as Uganda.
            </p>
          </div>
          <select
            aria-label="Select operator jurisdiction"
            value={country}
            onChange={(e) => setCountry(e.target.value)}
            className="h-[40px] px-3 rounded-[8px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-sm"
          >
            {['Uganda', 'Kenya', 'Rwanda', 'Nigeria', 'Germany', 'United Kingdom', 'United States', 'Singapore'].map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
        <div className="p-4 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] text-xs space-y-2">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="inline-flex items-center gap-2">
              <span className="font-semibold">Direct Stripe Connect eligibility:</span>
              <MwStatusText status={eligibility.stripeConnectEligible ? 'Supported' : 'Not Supported — Use Fallback Adapter'} tone={eligibility.stripeConnectEligible ? 'success' : 'warning'} />
            </span>
            <span className="inline-flex items-center gap-2">
              <span className="font-semibold">Paystack business country:</span>
              <MwStatusText status={eligibility.paystackCountryEligible ? 'Supported for billing' : 'Not listed — use operator payout partner'} tone={eligibility.paystackCountryEligible ? 'success' : 'info'} />
            </span>
          </div>
          <p className="text-[var(--mw-color-text-secondary)]">{eligibility.advisory}</p>
          <p className="text-[var(--mw-color-text-muted)]">
            Operator settlements remain provider-independent. Contract awards never assume Stripe or Paystack payouts work in an unsupported jurisdiction.
          </p>
        </div>
      </section>

      {/* Operator Payouts: Paystack Transfers for supported corridors + provider-independent fallback */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="max-w-2xl">
            <h3 className="text-base font-semibold text-[var(--mw-color-text-primary)]">Operator payouts</h3>
            <p className="text-xs text-[var(--mw-color-text-secondary)] mt-1 leading-relaxed">
              Settled contracts can be paid to verified operator payout accounts. Paystack Transfers handles supported corridors
              (Nigeria NGN, Ghana GHS, Kenya KES, South Africa ZAR) when live payouts are enabled. Every other corridor —
              including Uganda — stays provider-independent and is queued for regional partner / enterprise wire settlement.
            </p>
          </div>
          <div className="text-right shrink-0 text-[11px] text-[var(--mw-color-text-muted)]">
            <p className="font-mono-tech tabular-nums">{state.operatorPayoutAccounts.length} account(s)</p>
            <p className="font-mono-tech tabular-nums">{state.payoutRecords.length} payout(s)</p>
          </div>
        </div>

        <div className="grid lg:grid-cols-2 gap-4">
          <form onSubmit={createPayoutAccount} className="rounded-[12px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] p-4 space-y-2.5">
            <p className="text-xs font-semibold text-[var(--mw-color-text-primary)]">Register operator payout account</p>
            <div className="grid sm:grid-cols-2 gap-2">
              <input required value={poOperatorName} onChange={(e) => setPoOperatorName(e.target.value)} placeholder="Operator legal name" aria-label="Operator legal name" className="h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs" />
              <select value={poCountry} onChange={(e) => {
                const c = e.target.value;
                setPoCountry(c);
                if (c === 'Nigeria') setPoRecipientType('nuban');
                else if (c === 'Ghana') setPoRecipientType('ghipss');
                else if (c === 'Kenya') setPoRecipientType('kepss');
                else if (c === 'South Africa') setPoRecipientType('basa');
                else setPoRecipientType('bank_wire');
              }} aria-label="Operator payout country" className="h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs">
                {['Kenya', 'Nigeria', 'Ghana', 'South Africa', 'Uganda', 'Rwanda', 'Tanzania', 'Germany', 'United States'].map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <select value={poRecipientType} onChange={(e) => setPoRecipientType(e.target.value as typeof poRecipientType)} aria-label="Recipient type" className="h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs">
                <option value="nuban">nuban (NGN bank)</option>
                <option value="ghipss">ghipss (GHS bank)</option>
                <option value="kepss">kepss (KES/USD bank)</option>
                <option value="basa">basa (ZAR bank)</option>
                <option value="mobile_money">mobile_money (GHS/KES)</option>
                <option value="bank_wire">bank_wire (provider-independent)</option>
              </select>
              <input required value={poAccountName} onChange={(e) => setPoAccountName(e.target.value)} placeholder="Account / beneficiary name" aria-label="Account name" className="h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs" />
              <input required value={poAccountNumber} onChange={(e) => setPoAccountNumber(e.target.value)} placeholder="Account number / mobile number" aria-label="Account number" className="h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs" />
              <input value={poBankCode} onChange={(e) => setPoBankCode(e.target.value)} placeholder="Bank/telco code (e.g. kepss bank code, M-PESA)" aria-label="Bank or telco code" className="h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs" />
            </div>
            <MwButton type="submit" variant="secondary" size="sm" disabled={creatingPayoutAccount} className="w-full">
              {creatingPayoutAccount ? 'Registering…' : 'Register payout account'}
            </MwButton>
          </form>

          <form onSubmit={requestOperatorPayout} className="rounded-[12px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] p-4 space-y-2.5">
            <p className="text-xs font-semibold text-[var(--mw-color-text-primary)]">Create operator payout</p>
            {settledContracts.length === 0 || state.operatorPayoutAccounts.length === 0 ? (
              <p className="text-xs text-[var(--mw-color-text-muted)] leading-relaxed">
                {settledContracts.length === 0
                  ? 'No settled contracts yet. Accept deliverables in a workspace to settle a contract before paying the operator.'
                  : 'Register a payout account first, then select a settled contract to pay out.'}
              </p>
            ) : (
              <>
                <select value={payoutRequestContractId} onChange={(e) => {
                  setPayoutRequestContractId(e.target.value);
                  const c = state.contracts.find((x) => x.id === e.target.value);
                  if (c) {
                    setPoOperatorName(c.operatorName);
                    const match = state.operatorPayoutAccounts.find((a) => a.operatorName.toLowerCase() === c.operatorName.toLowerCase());
                    if (match) setPayoutRequestAccountId(match.id);
                  }
                }} aria-label="Settled contract for payout" className="w-full h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs">
                  {settledContracts.map((c) => <option key={c.id} value={c.id}>{c.id} — {c.operatorName} (${c.operatorPayoutUsd.toLocaleString()} net)</option>)}
                </select>
                <select value={payoutRequestAccountId} onChange={(e) => setPayoutRequestAccountId(e.target.value)} aria-label="Operator payout account" className="w-full h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs">
                  {state.operatorPayoutAccounts.map((a) => <option key={a.id} value={a.id}>{a.operatorName} · {a.country} · {a.provider} ({a.status.replace(/_/g, ' ')})</option>)}
                </select>
                <input type="number" min={1} step="0.01" value={payoutRequestAmount} onChange={(e) => setPayoutRequestAmount(e.target.value)} placeholder="Amount USD (blank = full unpaid balance)" aria-label="Payout amount USD" className="w-full h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs tabular-nums" />
                <MwButton type="submit" variant="primary" size="sm" disabled={requestingPayout} className="w-full">
                  {requestingPayout ? 'Processing payout…' : 'Request operator payout'}
                </MwButton>
              </>
            )}
            {payoutInlineNote && <p className="text-[11px] text-[var(--mw-color-text-secondary)] leading-relaxed">{payoutInlineNote}</p>}
          </form>
        </div>

        {(state.operatorPayoutAccounts.length > 0 || state.payoutRecords.length > 0) && (
          <div className="grid lg:grid-cols-12 gap-4 items-start">
            <div className="lg:col-span-5 rounded-[12px] border border-[var(--mw-color-border-subtle)] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs font-semibold">Payout accounts</div>
              <div className="divide-y divide-[var(--mw-color-border-subtle)] max-h-[260px] overflow-y-auto">
                {state.operatorPayoutAccounts.length === 0 ? (
                  <p className="p-4 text-xs text-[var(--mw-color-text-muted)]">No operator payout accounts registered.</p>
                ) : state.operatorPayoutAccounts.map((a) => (
                  <div key={a.id} className="px-4 py-3 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-[var(--mw-color-text-primary)] truncate">{a.operatorName}</span>
                      <MwStatusText status={a.status.replace(/_/g, ' ')} tone={a.status === 'active' ? 'success' : a.status === 'failed' ? 'danger' : 'warning'} />
                    </div>
                    <p className="text-[11px] text-[var(--mw-color-text-muted)]">
                      {a.country} · {a.currency} · {a.provider.replace(/_/g, ' ')} · {a.recipientType}
                      {a.recipientCode ? ` · ${a.recipientCode}` : ''}
                    </p>
                    {a.note && <p className="text-[11px] text-[var(--mw-color-text-secondary)] leading-relaxed">{a.note}</p>}
                  </div>
                ))}
              </div>
            </div>
            <div className="lg:col-span-7 rounded-[12px] border border-[var(--mw-color-border-subtle)] overflow-hidden">
              <div className="px-4 py-2.5 border-b border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs font-semibold">Payout records</div>
              <div className="divide-y divide-[var(--mw-color-border-subtle)] max-h-[260px] overflow-y-auto">
                {state.payoutRecords.length === 0 ? (
                  <p className="p-4 text-xs text-[var(--mw-color-text-muted)]">No payouts requested yet.</p>
                ) : state.payoutRecords.map((p) => (
                  <div key={p.id} className="px-4 py-3 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono-tech text-[var(--mw-color-text-primary)]">{p.id} · {p.contractId}</span>
                      <MwStatusText status={p.status.replace(/_/g, ' ')} tone={p.status === 'paid' ? 'success' : p.status === 'failed' ? 'danger' : 'warning'} />
                    </div>
                    <p className="text-[11px] text-[var(--mw-color-text-secondary)]">
                      {p.operatorName} · ${p.amountUsd.toLocaleString()} USD → {p.currency} · {p.provider.replace(/_/g, ' ')}
                      {p.providerTransferCode ? ` · ${p.providerTransferCode}` : ''}
                    </p>
                    {p.reason && <p className="text-[11px] text-[var(--mw-color-text-muted)] leading-relaxed">{p.reason}</p>}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Immutable Ledger with Filter */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden">
        <div className="px-6 py-4 border-b border-[var(--mw-color-border-subtle)] flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-base font-semibold">Double-entry ledger postings ({filteredLedger.length})</h3>
          <select
            aria-label="Filter ledger entry type"
            value={txTypeFilter}
            onChange={(e) => setTxTypeFilter(e.target.value)}
            className="h-[34px] px-2.5 rounded-[7px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-xs"
          >
            <option value="all">All types</option>
            <option value="authorization">Authorization</option>
            <option value="settlement">Settlement</option>
            <option value="payout">Payout</option>
            <option value="platform_fee">Platform Fee</option>
            <option value="refund">Refund</option>
            <option value="dispute_hold">Dispute Hold</option>
            <option value="subscription">Subscription Revenue</option>
            <option value="addon">Add-on Revenue</option>
            <option value="api_credits">API Credits</option>
          </select>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-xs">
            <thead>
              <tr className="text-left text-[var(--mw-color-text-muted)] border-b border-[var(--mw-color-border-subtle)]">
                <th className="py-3 px-5 sm:px-6 font-medium whitespace-nowrap">Entry / Idempotency Key</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Type</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Debit → Credit Accounts</th>
                <th className="py-3 px-4 font-medium whitespace-nowrap">Provider / Rail</th>
                <th className="py-3 px-4 font-medium text-right whitespace-nowrap">Amount</th>
                <th className="py-3 px-5 sm:px-6 font-medium text-right whitespace-nowrap">Timestamp</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
              {filteredLedger.map((entry) => (
                <tr key={entry.id} className="hover:bg-[var(--mw-color-background-elevated)]/30 transition-colors">
                  <td className="py-3.5 px-5 sm:px-6 whitespace-nowrap">
                    <p className="font-mono-tech text-[var(--mw-color-text-primary)]">{entry.id}</p>
                    <button
                      type="button"
                      onClick={() => copyIdempotencyKey(entry.idempotencyKey)}
                      className="mt-0.5 inline-flex items-center gap-1 font-mono-tech text-[10px] text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-accent-primary)]"
                    >
                      <span>{entry.idempotencyKey}</span>
                      {copiedKey === entry.idempotencyKey ? <Check className="w-3 h-3 text-[var(--mw-color-success)]" /> : <Copy className="w-3 h-3 opacity-60" />}
                    </button>
                  </td>
                  <td className="py-3.5 px-4 whitespace-nowrap">
                    <MwStatusText status={entry.txType} tone={entry.txType === 'settlement' || entry.txType === 'payout' || entry.txType === 'subscription' || entry.txType === 'addon' ? 'success' : entry.txType === 'refund' ? 'danger' : entry.txType === 'platform_fee' ? 'accent' : 'info'} />
                  </td>
                  <td className="py-3.5 px-4 font-mono-tech text-[11px] text-[var(--mw-color-text-secondary)] whitespace-nowrap">{entry.debitAccount} → {entry.creditAccount}</td>
                  <td className="py-3.5 px-4 text-[var(--mw-color-text-secondary)] whitespace-nowrap">{entry.provider} · {entry.jurisdiction}</td>
                  <td className="py-3.5 px-4 text-right font-mono-tech font-semibold tabular-nums whitespace-nowrap">{fmt(entry.amountUsd)}</td>
                  <td className="py-3.5 px-5 sm:px-6 text-right text-[var(--mw-color-text-muted)] tabular-nums whitespace-nowrap">{formatShortDate(entry.timestamp)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <MwModal open={payoutOpen} onClose={() => setPayoutOpen(false)} title="Record manual adapter payout" maxWidthClass="max-w-md">
        <form onSubmit={submitManualPayout} className="space-y-4">
          <select value={payoutContractId} onChange={(e) => setPayoutContractId(e.target.value)} className="w-full h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm">
            {state.contracts.map((c) => <option key={c.id} value={c.id}>{c.id} — {c.agentName}</option>)}
          </select>
          <select value={payoutProviderId} onChange={(e) => setPayoutProviderId(e.target.value)} className="w-full h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm">
            {state.paymentProviders.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <input type="number" min={1} required value={payoutAmount} onChange={(e) => setPayoutAmount(Number(e.target.value))} className="w-full h-[38px] px-3 rounded-[8px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-inset)] text-sm tabular-nums" />
          <div className="flex justify-end gap-2">
            <MwButton variant="ghost" type="button" onClick={() => setPayoutOpen(false)}>Cancel</MwButton>
            <MwButton type="submit">Post Payout</MwButton>
          </div>
        </form>
      </MwModal>
    </div>
  );
};
