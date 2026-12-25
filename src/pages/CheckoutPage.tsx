import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, CreditCard, XCircle } from 'lucide-react';
import { MwLoadingSpinner } from '../components/mw/MwLoadingBoundary';
import type { BillingInvoice, PaymentTransaction, Subscription } from '../domain/types';
import { getBillingAddon, getBillingPlan } from '../domain/billing';
import { MwBrandGlyph } from '../components/mw/MwMarks';
import { MwButton, MwStatusText, formatShortDate } from '../components/mw/MwPrimitives';
import { apiRequest } from '../lib/api';
import { friendlyError, friendlyText } from '../lib/friendlyError';
import { isSafeExternalUrl } from '../components/mw/urlSafety';

export const CheckoutPage: React.FC<{
  reference: string;
  onNavigate: (route: string) => void;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: 'success' | 'error') => void;
}> = ({ reference, onNavigate, onRefresh, onToast }) => {
  const [tx, setTx] = useState<PaymentTransaction | null>(null);
  const [invoice, setInvoice] = useState<BillingInvoice | null>(null);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'verify' | 'success' | 'failed' | null>(null);
  const autoVerified = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await apiRequest<{ transaction: PaymentTransaction; invoice: BillingInvoice | null }>(
        `/api/v1/billing/transactions/${encodeURIComponent(reference)}`
      );
      setTx(res.transaction);
      setInvoice(res.invoice);
      setError('');
    } catch (err) {
      setError(friendlyError(err, 'Unable to load checkout transaction.'));
    } finally {
      setLoading(false);
    }
  }, [reference]);

  useEffect(() => {
    load();
  }, [load]);

  const verifyLive = useCallback(async () => {
    setBusy('verify');
    try {
      const res = await apiRequest<{
        transaction: PaymentTransaction;
        invoice?: BillingInvoice;
        alreadyProcessed?: boolean;
        message?: string;
      }>(`/api/v1/billing/transactions/${encodeURIComponent(reference)}/verify`, { method: 'POST' });
      setTx(res.transaction);
      if (res.invoice) setInvoice(res.invoice);
      await onRefresh();
      if (res.transaction.status === 'success') {
        onToast('Payment verified and entitlements activated.');
      } else {
        onToast(friendlyText(res.message || `Paystack status: ${res.transaction.status}`, 'Payment status unavailable'), res.transaction.status === 'pending' ? 'success' : 'error');
      }
    } catch (err) {
      onToast(friendlyError(err, 'Verification failed'), 'error');
      await load();
    } finally {
      setBusy(null);
    }
  }, [reference, onRefresh, onToast, load]);

  useEffect(() => {
    if (!tx || autoVerified.current) return;
    if (tx.mode === 'live' && tx.status === 'pending' && tx.verificationStatus === 'unverified') {
      autoVerified.current = true;
      verifyLive();
    }
  }, [tx, verifyLive]);

  const simulate = async (outcome: 'success' | 'failed') => {
    setBusy(outcome);
    try {
      const res = await apiRequest<{
        transaction: PaymentTransaction;
        invoice?: BillingInvoice;
        subscription?: Subscription;
        message?: string;
      }>(`/api/v1/billing/transactions/${encodeURIComponent(reference)}/simulate`, {
        method: 'POST',
        body: JSON.stringify({ outcome }),
      });
      setTx(res.transaction);
      if (res.invoice) setInvoice(res.invoice);
      if (res.subscription) setSubscription(res.subscription);
      await onRefresh();
      if (outcome === 'success') {
        onToast('Sandbox payment completed — no charge was made.', 'success');
        onNavigate('/app/billing');
      } else {
        onToast('Sandbox payment declined. No plan change was made.', 'error');
      }
    } catch (err) {
      onToast(friendlyError(err, 'Sandbox checkout request failed'), 'error');
      await load();
    } finally {
      setBusy(null);
    }
  };

  const itemName = (() => {
    if (!tx) return '';
    if (tx.purpose === 'subscription') {
      const plan = getBillingPlan(tx.planId || '');
      return plan ? `${plan.name} · ${tx.interval || 'monthly'}` : 'Subscription';
    }
    return getBillingAddon(tx.addonId || '')?.name || 'Add-on';
  })();

  return (
    <div className="min-h-screen bg-[var(--mw-color-background-primary)] text-[var(--mw-color-text-primary)]">
      <header className="border-b border-[var(--mw-color-border-subtle)]">
        <div className="max-w-[980px] mx-auto px-5 h-[64px] flex items-center justify-between gap-4">
          <button
            type="button"
            onClick={() => onNavigate('/')}
            className="inline-flex items-center gap-2.5 font-display font-bold text-[var(--mw-color-text-primary)]"
          >
            <MwBrandGlyph size={20} />
            <span>MESHWORK</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('/app/billing')}
            className="text-xs font-medium text-[var(--mw-color-text-secondary)] hover:text-[var(--mw-color-text-primary)] inline-flex items-center gap-1.5"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> Billing &amp; Plans
          </button>
        </div>
      </header>

      <main className="max-w-[640px] mx-auto px-5 py-10 sm:py-14">
        {loading && (
          <div className="rounded-[16px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-8 flex items-center gap-3 text-sm text-[var(--mw-color-text-secondary)]">
            <MwLoadingSpinner size={18} /> Loading checkout session…
          </div>
        )}

        {!loading && (error || !tx) && (
          <div className="rounded-[16px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-background-surface)] p-6 space-y-3">
            <h1 className="text-lg font-semibold">Checkout not found</h1>
            <p className="text-sm text-[var(--mw-color-text-secondary)]">{error || 'This payment reference does not exist.'}</p>
            <MwButton onClick={() => onNavigate('/app/billing')}>Return to Billing &amp; Plans</MwButton>
          </div>
        )}

        {!loading && tx && (
          <div className="rounded-[18px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden mw-enter">
            <div className="h-[3px]" style={{ background: tx.status === 'success' ? 'var(--mw-color-success)' : tx.status === 'failed' ? 'var(--mw-color-danger)' : 'var(--mw-color-accent-primary)' }} />
            <div className="p-6 sm:p-8 space-y-6">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <p className="text-xs font-medium text-[var(--mw-color-text-muted)]">
                    {tx.mode === 'test' ? 'Sandbox checkout' : 'Secure checkout with Paystack'}
                  </p>
                  <h1 className="text-2xl font-semibold tracking-tight mt-1">{itemName}</h1>
                  <p className="text-sm text-[var(--mw-color-text-secondary)] mt-1">
                    {tx.organizationId} · {tx.customerEmail}
                  </p>
                </div>
                <MwStatusText
                  status={tx.status}
                  tone={tx.status === 'success' ? 'success' : tx.status === 'failed' || tx.status === 'reversed' ? 'danger' : 'warning'}
                  live={tx.status === 'pending'}
                />
              </div>

              <div className="grid grid-cols-2 gap-px bg-[var(--mw-color-border-subtle)] border border-[var(--mw-color-border-subtle)] rounded-[12px] overflow-hidden text-xs">
                <div className="bg-[var(--mw-color-background-inset)] p-4">
                  <p className="text-[var(--mw-color-text-muted)]">Amount due</p>
                  <p className="font-mono-tech text-xl font-semibold tabular-nums mt-1">
                    ${tx.amountUsd.toLocaleString()} <span className="text-xs text-[var(--mw-color-text-muted)]">{tx.currency}</span>
                  </p>
                </div>
                <div className="bg-[var(--mw-color-background-inset)] p-4">
                  <p className="text-[var(--mw-color-text-muted)]">Payment rail</p>
                  <p className="font-semibold mt-1 flex items-center gap-1.5">
                    <CreditCard className="w-3.5 h-3.5" /> Paystack · {tx.mode === 'live' ? 'Live' : 'Sandbox'}
                  </p>
                  <p className="font-mono-tech text-[10px] text-[var(--mw-color-text-muted)] mt-1 break-all">{tx.reference}</p>
                </div>
              </div>

              {tx.status === 'success' && (
                <div className="space-y-4">
                  <div className="p-4 rounded-[12px] border border-[var(--mw-color-success)]/40 bg-[var(--mw-color-background-inset)] flex items-start gap-3">
                    <CheckCircle2 className="w-5 h-5 text-[var(--mw-color-success)] shrink-0 mt-0.5" />
                    <div className="space-y-1 text-xs">
                      <p className="font-semibold text-sm text-[var(--mw-color-text-primary)]">
                        {tx.mode === 'live' ? 'Payment confirmed' : 'Sandbox payment completed'}
                      </p>
                      <p className="text-[var(--mw-color-text-secondary)] leading-relaxed">
                        {tx.mode === 'live'
                          ? 'Your payment was verified with Paystack. Your plan or add-on, paid invoice, ledger entry and receipt email have been issued.'
                          : 'No charge was made in the sandbox. Your entitlement, paid invoice, ledger entry and receipt email were processed through the full billing flow.'}
                      </p>
                      {invoice && (
                        <p className="font-mono-tech text-[11px] text-[var(--mw-color-text-muted)]">
                          Invoice {invoice.invoiceNumber} · Paid {formatShortDate(invoice.paidAt || invoice.issuedAt)} · ${invoice.totalUsd.toLocaleString()}
                        </p>
                      )}
                      {subscription && (
                        <p className="text-[11px] text-[var(--mw-color-text-muted)]">
                          Subscription {subscription.id} active through {formatShortDate(subscription.currentPeriodEnd)}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <MwButton className="flex-1" onClick={() => onNavigate('/app/billing')}>
                      Open Billing &amp; Plans <ArrowRight className="w-3.5 h-3.5" />
                    </MwButton>
                    <MwButton variant="secondary" className="flex-1" onClick={() => onNavigate('/app/activity?tab=emails')}>
                      Inspect email outbox
                    </MwButton>
                  </div>
                </div>
              )}

              {tx.status === 'failed' || tx.status === 'reversed' || tx.status === 'abandoned' ? (
                <div className="space-y-4">
                  <div className="p-4 rounded-[12px] border border-[var(--mw-color-danger)]/40 bg-[var(--mw-color-background-inset)] flex items-start gap-3">
                    <XCircle className="w-5 h-5 text-[var(--mw-color-danger)] shrink-0 mt-0.5" />
                    <div className="space-y-1 text-xs">
                      <p className="font-semibold text-sm text-[var(--mw-color-text-primary)]">Payment did not complete</p>
                      <p className="text-[var(--mw-color-text-secondary)]">
                        This checkout ended with status: {tx.status}. Your plan and credits are unchanged. You can start a new checkout from Billing &amp; Plans.
                      </p>
                    </div>
                  </div>
                  <MwButton className="w-full" onClick={() => onNavigate('/app/billing')}>
                    Back to Billing &amp; Plans
                  </MwButton>
                </div>
              ) : tx.status === 'pending' && tx.mode === 'test' ? (
                <div className="space-y-4">
                  <div className="p-4 rounded-[12px] border border-[var(--mw-color-warning)]/40 bg-[var(--mw-color-background-inset)] flex items-start gap-3">
                    <AlertTriangle className="w-5 h-5 text-[var(--mw-color-warning)] shrink-0 mt-0.5" />
                    <div className="space-y-1 text-xs">
                      <p className="font-semibold text-sm text-[var(--mw-color-text-primary)]">Sandbox checkout — no real charge</p>
                      <p className="text-[var(--mw-color-text-secondary)] leading-relaxed">
                        Live payments are not enabled for this deployment, so checkout runs in sandbox mode. Choose an outcome below to exercise the same verification, invoice, ledger and receipt flow used for real payments.
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <MwButton className="flex-1" disabled={busy !== null} onClick={() => simulate('success')}>
                      {busy === 'success' ? 'Confirming…' : 'Complete sandbox payment'}
                    </MwButton>
                    <MwButton variant="destructive" className="flex-1" disabled={busy !== null} onClick={() => simulate('failed')}>
                      {busy === 'failed' ? 'Recording…' : 'Decline sandbox payment'}
                    </MwButton>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('/app/billing')}
                    className="text-xs text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]"
                  >
                    Cancel and return to Billing
                  </button>
                </div>
              ) : tx.status === 'pending' && tx.mode === 'live' ? (
                <div className="space-y-4">
                  <p className="text-sm text-[var(--mw-color-text-secondary)] leading-relaxed">
                    {busy === 'verify'
                      ? 'Verifying your payment with Paystack…'
                      : tx.verificationStatus === 'unverified'
                      ? 'Complete your payment on Paystack. If you already paid, verify now — every payment is confirmed directly with Paystack before your plan or add-on is activated.'
                      : 'Paystack has not confirmed this payment yet. If you completed checkout, verify again in a moment.'}
                  </p>
                  <div className="flex flex-col sm:flex-row gap-2">
                    {tx.authorizationUrl && isSafeExternalUrl(tx.authorizationUrl) && (
                      <a
                        href={tx.authorizationUrl}
                        className="mw-press inline-flex items-center justify-center gap-2 px-4 py-2 min-h-[38px] rounded-[8px] bg-[var(--mw-color-accent-primary)] text-[var(--mw-color-accent-ink)] text-[13px] font-semibold flex-1"
                      >
                        Pay on Paystack <ArrowRight className="w-3.5 h-3.5" />
                      </a>
                    )}
                    <MwButton variant="secondary" className="flex-1" disabled={busy !== null} onClick={verifyLive}>
                      {busy === 'verify' ? 'Verifying…' : 'Verify payment'}
                    </MwButton>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        )}
      </main>
    </div>
  );
};
