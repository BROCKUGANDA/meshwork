import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CreditCard,
  Database,
  Download,
  ExternalLink,
  Layers,
  Mail,
  Receipt,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users,
  Zap,
} from 'lucide-react';
import type {
  BillingAddon,
  BillingInvoice,
  BillingPlan,
  BillingInterval,
  MarketplaceState,
  PaymentTransaction,
  PaymentWebhookEvent,
  Subscription,
} from '../domain/types';
import {
  BILLING_ADDONS,
  BILLING_PLANS,
  daysRemaining,
  formatPlanPrice,
  getBillingAddon,
  getBillingPlan,
  trialActive,
} from '../domain/billing';
import {
  MwButton,
  MwEmptyState,
  MwModal,
  MwSectionHeader,
  MwStatusText,
  formatShortDate,
  formatUsd,
} from '../components/mw/MwPrimitives';
import { apiRequest } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { isSafeExternalUrl, safeExternalUrl } from '../components/mw/urlSafety';

interface BillingSummary {
  organization: { id: string; name: string; plan: string; billingEmail: string };
  currentPlanId: string;
  plan: BillingPlan;
  subscription: Subscription | null;
  subscriptions: Subscription[];
  balances: {
    verificationRunsRemaining: number;
    verificationRunsUsed: number;
    apiCallsIncluded: number;
    apiCallsUsed: number;
    apiCallsRemainingIncluded: number;
    apiCreditsRemaining: number;
    apiCallsBilledOverage: number;
    seatsIncluded: number;
    seatsUsed: number;
    storageBytesUsed: number;
    storageQuotaBytes: number;
    emailsSentThisCycle: number;
    emailsIncluded: number;
    exportsRunThisCycle: number;
    exportsIncluded: number;
    activeWorkspaces: number;
    workspacesIncluded: number;
  };
  transactions: PaymentTransaction[];
  invoices: BillingInvoice[];
  webhookEvents: PaymentWebhookEvent[];
  revenue: {
    activeSubscriptions: number;
    mrrUsd: number;
    arrUsd: number;
    subscriptionRevenueUsd: number;
    addonRevenueUsd: number;
    settlementFeeRevenueUsd: number;
    totalPlatformRevenueUsd: number;
  };
  paystack: {
    configured: boolean;
    mode: 'live' | 'test';
    modeLabel: string;
    currency: string;
    supportedCurrencies: string[];
    businessCountries: string[];
    webhookPath: string;
    webhookSignatureConfigured: boolean;
    publicKey: string | null;
    note: string;
    fxRatesConfigured: string[];
  };
  email: {
    configured: boolean;
    mode: 'live' | 'simulated';
    from: string;
    redirectConfigured?: boolean;
  };
}

interface BillingPageProps {
  state: MarketplaceState;
  initialPlanId?: string;
  initialInterval?: 'monthly' | 'annual';
  onRefresh: () => Promise<void>;
  onNavigate?: (route: string) => void;
  onToast: (message: string, tone?: 'success' | 'error') => void;
}

function itemNameForTransaction(tx: PaymentTransaction): string {
  if (tx.purpose === 'subscription') {
    const plan = getBillingPlan(tx.planId || '');
    return plan ? `${plan.name} · ${tx.interval || 'monthly'}` : 'Subscription';
  }
  return getBillingAddon(tx.addonId || '')?.name || 'Add-on';
}

function txStatusTone(status: PaymentTransaction['status']): 'success' | 'warning' | 'danger' | 'info' | 'muted' {
  if (status === 'success') return 'success';
  if (status === 'pending') return 'warning';
  if (status === 'failed' || status === 'reversed') return 'danger';
  if (status === 'abandoned') return 'muted';
  return 'info';
}

function subStatusTone(status: Subscription['status']): 'success' | 'warning' | 'danger' | 'info' | 'muted' {
  if (status === 'active') return 'success';
  if (status === 'past_due') return 'danger';
  if (status === 'non_renewing') return 'warning';
  if (status === 'cancelled' || status === 'completed') return 'muted';
  return 'info';
}

interface EntitlementMeterCardProps {
  label: string;
  used: number;
  quota: number;
  unit: string;
  footnote: string;
  divide?: number;
  upgradeCta?: () => void;
}

function EntitlementMeterCard({ label, used, quota, unit, footnote, divide, upgradeCta }: EntitlementMeterCardProps) {
  const scale = divide || 1;
  const usedScaled = used / scale;
  const quotaScaled = quota / scale;
  const pct = Math.min(100, Math.round((usedScaled / Math.max(1, quotaScaled)) * 100));
  const near = pct >= 85 || usedScaled >= quotaScaled;
  return (
    <div className={`p-3 rounded-[10px] border ${near ? 'border-[var(--mw-color-warning)]/40' : 'border-[var(--mw-color-border-subtle)]'} bg-[var(--mw-color-background-inset)]`}>
      <p className="text-[var(--mw-color-text-muted)]">{label}</p>
      <p className="mt-1 font-mono-tech text-lg font-semibold tabular-nums">
        {usedScaled.toLocaleString(undefined, { maximumFractionDigits: 2 })} / {quotaScaled.toLocaleString(undefined, { maximumFractionDigits: 2 })} {unit}
      </p>
      <div className="mt-1.5 h-1.5 rounded-full bg-[var(--mw-color-background-elevated)] overflow-hidden">
        <div className={`h-full rounded-full ${near ? 'bg-[var(--mw-color-warning)]' : 'bg-[var(--mw-color-accent-primary)]'}`} style={{ width: `${pct}%` }} />
      </div>
      <p className="text-[11px] text-[var(--mw-color-text-muted)] mt-1">{footnote}</p>
      {near && upgradeCta && (
        <MwButton variant="secondary" size="sm" className="mt-2 w-full" onClick={upgradeCta}>
          Upgrade plan
        </MwButton>
      )}
    </div>
  );
}

export const BillingPage: React.FC<BillingPageProps> = ({
  state,
  initialPlanId,
  initialInterval,
  onRefresh,
  onNavigate,
  onToast,
}) => {
  const [summary, setSummary] = useState<BillingSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [interval, setInterval] = useState<BillingInterval>(initialInterval || 'monthly');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [manageLink, setManageLink] = useState<string | null>(null);
  const [receiptEmail, setReceiptEmail] = useState<string>('');
  const [sendingEmail, setSendingEmail] = useState(false);
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
  const [highlightedPlan] = useState(initialPlanId || '');

  const loadSummary = useCallback(async () => {
    try {
      const data = await apiRequest<BillingSummary>('/api/v1/billing/summary');
      setSummary(data);
      setError('');
      setReceiptEmail((prev) => prev || data.organization.billingEmail);
    } catch (err) {
      setError(friendlyError(err, 'Unable to load billing summary.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSummary();
  }, [loadSummary]);

  const [billingTick, setBillingTick] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setBillingTick(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // Deep-linked plan preselection (upgrade banners carry ?plan=...) scrolls to
  // the plans section so the highlighted card is on screen.
  useEffect(() => {
    if (!highlightedPlan) return;
    const el = document.getElementById('mw-plans-section');
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [highlightedPlan]);

  const startCheckout = async (payload: { planId?: string; addonId?: string; interval?: BillingInterval }) => {
    const key = payload.addonId ? `addon:${payload.addonId}` : `plan:${payload.planId}`;
    setBusyKey(key);
    try {
      const res = await apiRequest<{
        free: boolean;
        testMode: boolean;
        mode: 'live' | 'test';
        authorizationUrl?: string;
        transaction?: PaymentTransaction;
        subscription?: Subscription;
      }>('/api/v1/billing/checkout', {
        method: 'POST',
        body: JSON.stringify({
          ...payload,
          interval: payload.planId ? payload.interval || interval : undefined,
          email: summary?.organization.billingEmail,
        }),
      });
      await loadSummary();
      await onRefresh();
      if (res.free) {
        onToast(`Switched to ${summary?.plan.name || 'the selected plan'} with no charge.`);
        return;
      }
      if (res.authorizationUrl) {
        if (res.mode === 'live' && !res.authorizationUrl.startsWith(window.location.origin)) {
          onToast('Redirecting to secure Paystack checkout…');
        } else {
          onToast('Opening checkout…');
        }
        if (isSafeExternalUrl(res.authorizationUrl)) {
          window.location.assign(res.authorizationUrl);
        } else {
          onToast('Unable to open checkout: invalid return URL.', 'error');
        }
        return;
      }
      onToast('Checkout initialized.');
    } catch (err) {
      onToast(friendlyError(err, 'Unable to start checkout'), 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const cancelSubscription = async (subscriptionId: string) => {
    setBusyKey(`cancel:${subscriptionId}`);
    try {
      const res = await apiRequest<{ subscription: Subscription; manageLink?: string | null }>(
        `/api/v1/billing/subscriptions/${subscriptionId}/cancel`,
        { method: 'POST' }
      );
      if (res.manageLink) setManageLink(res.manageLink);
      setConfirmCancelId(null);
      await loadSummary();
      await onRefresh();
      onToast(
        res.manageLink
          ? 'Cancellation recorded. Paystack requires you to confirm via the hosted management link.'
          : 'Subscription will not renew. Access remains active through the period end.'
      );
    } catch (err) {
      onToast(friendlyError(err, 'Unable to cancel subscription'), 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const sendTestReceipt = async (e: React.FormEvent) => {
    e.preventDefault();
    setSendingEmail(true);
    try {
      const res = await apiRequest<{ status: string; to: string[] }>('/api/v1/emails/test', {
        method: 'POST',
        body: JSON.stringify({ to: receiptEmail }),
      });
      await onRefresh();
      onToast(
        res.status === 'sent'
          ? 'Test email accepted for delivery.'
          : 'Test email saved to the sandbox outbox (no external delivery).'
      );
    } catch (err) {
      onToast(friendlyError(err, 'Unable to send test email'), 'error');
    } finally {
      setSendingEmail(false);
    }
  };

  const totalRevenue = useMemo(() => summary?.revenue, [summary]);

  if (loading) {
    return (
      <div className="space-y-4 mw-enter">
        <MwSectionHeader eyebrow="Commercial billing" title="Plans, Paystack & entitlements" />
        <div className="grid sm:grid-cols-3 gap-4">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-36 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] mw-skeleton-shimmer" />
          ))}
        </div>
      </div>
    );
  }

  if (error || !summary) {
    return (
      <div className="space-y-4">
        <MwSectionHeader eyebrow="Commercial billing" title="Plans, Paystack & entitlements" />
        <MwEmptyState
          title="Billing summary unavailable"
          description={error || 'Unable to load billing data.'}
          action={<MwButton onClick={() => { setLoading(true); loadSummary(); }}>Retry</MwButton>}
        />
      </div>
    );
  }

  const activeSub = summary.subscription;
  const balances = summary.balances;
  const paidPlans = BILLING_PLANS.filter((p) => p.monthlyPriceUsd > 0);
  const apiQuotaPct = Math.min(
    100,
    Math.round((balances.apiCallsUsed / Math.max(1, balances.apiCallsIncluded)) * 100)
  );
  const scrollToPlans = () => {
    document.getElementById('mw-plans-section')?.scrollIntoView({ behavior: 'smooth' });
  };

  return (
    <div className="space-y-6 sm:space-y-8 mw-enter min-w-0">
      <MwSectionHeader
        eyebrow="Commercial billing"
        title="Plans, Paystack & entitlements"
        description="Subscribe to plans, purchase verification runs and API credits, and reconcile Paystack payments against the double-entry ledger."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <MwStatusText
              status={`Payments ${summary.paystack.mode === 'live' ? 'live' : 'in test mode'}`}
              tone={summary.paystack.mode === 'live' ? 'success' : 'warning'}
              live={summary.paystack.mode === 'live'}
            />
            <MwStatusText
              status={`Email ${summary.email.mode === 'live' ? 'delivery active' : 'sandbox mode'}`}
              tone={summary.email.mode === 'live' ? 'success' : 'warning'}
            />
            <MwButton variant="secondary" size="sm" onClick={() => loadSummary()}>
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </MwButton>
          </div>
        }
      />

      {summary.paystack.mode === 'test' && (
        <div className="rounded-[12px] border border-[var(--mw-color-warning)]/40 bg-[var(--mw-color-background-surface)] p-4 flex items-start gap-3">
          <AlertTriangle className="w-4 h-4 text-[var(--mw-color-warning)] shrink-0 mt-0.5" />
          <div className="space-y-1 text-xs min-w-0">
            <p className="font-semibold text-[var(--mw-color-text-primary)]">
              Payments are in test mode — no real charges can be made
            </p>
            <p className="text-[var(--mw-color-text-secondary)] leading-relaxed">
              Subscriptions and add-ons run through a secure sandbox checkout so you can test the complete billing flow safely. No card is charged until live payments are enabled for this deployment.
            </p>
          </div>
        </div>
      )}

      {manageLink && (
        <div className="rounded-[12px] border border-[var(--mw-color-info)]/40 bg-[var(--mw-color-background-surface)] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <p className="text-[var(--mw-color-text-secondary)]">
            Paystack did not return an email token for this subscription. Confirm cancellation on Paystack's hosted management page.
          </p>
          <a
            href={safeExternalUrl(manageLink)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 font-semibold text-[var(--mw-color-accent-primary)] hover:underline whitespace-nowrap"
          >
            Open Paystack management <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      )}

      {/* Revenue + Entitlement strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-px bg-[var(--mw-color-border-subtle)] border border-[var(--mw-color-border-subtle)] rounded-[14px] overflow-hidden">
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Total platform revenue</p>
          <p className="mt-1.5 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums text-[var(--mw-color-success)] truncate">
            {formatUsd(totalRevenue?.totalPlatformRevenueUsd || 0)}
          </p>
          <p className="text-[11px] text-[var(--mw-color-text-muted)] mt-1">
            Subscriptions + add-ons + settled fees · MRR {formatUsd(totalRevenue?.mrrUsd || 0)}
          </p>
        </div>
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Subscription revenue</p>
          <p className="mt-1.5 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums truncate">
            {formatUsd(totalRevenue?.subscriptionRevenueUsd || 0)}
          </p>
          <p className="text-[11px] text-[var(--mw-color-text-muted)] mt-1">
            {totalRevenue?.activeSubscriptions || 0} active subscription(s)
          </p>
        </div>
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Add-on & verification revenue</p>
          <p className="mt-1.5 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums truncate">
            {formatUsd(totalRevenue?.addonRevenueUsd || 0)}
          </p>
          <p className="text-[11px] text-[var(--mw-color-text-muted)] mt-1">Prepaid verification and API credits</p>
        </div>
        <div className="p-4 sm:p-5 bg-[var(--mw-color-background-surface)] min-w-0">
          <p className="text-xs text-[var(--mw-color-text-muted)]">Settlement fee revenue</p>
          <p className="mt-1.5 text-xl sm:text-2xl font-semibold font-mono-tech tabular-nums truncate">
            {formatUsd(totalRevenue?.settlementFeeRevenueUsd || 0)}
          </p>
          <p className="text-[11px] text-[var(--mw-color-text-muted)] mt-1">8% transparent fee on settled contracts</p>
        </div>
      </div>

      {/* Current subscription + balances */}
      <div className="grid lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-xs text-[var(--mw-color-text-muted)]">Current plan · {summary.organization.name}</p>
              <h3 className="text-xl font-semibold mt-1 flex items-center gap-2">
                {summary.plan.name}
                {summary.plan.featured && (
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--mw-color-accent-ink)] bg-[var(--mw-color-accent-primary)] px-1.5 py-0.5 rounded">
                    Flagship
                  </span>
                )}
              </h3>
              <p className="text-xs text-[var(--mw-color-text-secondary)] mt-1 max-w-xl">{summary.plan.tagline}</p>
            </div>
            {activeSub ? (
              <div className="text-right space-y-1">
                <MwStatusText status={activeSub.status.replace(/_/g, ' ')} tone={subStatusTone(activeSub.status)} live={activeSub.status === 'active'} />
                <p className="text-[11px] font-mono-tech text-[var(--mw-color-text-muted)]">
                  {activeSub.interval} · {formatUsd(activeSub.amountUsd)} · renews {formatShortDate(activeSub.currentPeriodEnd)}
                </p>
                <p className="text-[11px] text-[var(--mw-color-text-muted)]">
                  {daysRemaining(activeSub.currentPeriodEnd)} day(s) remaining · {activeSub.createdVia.replace(/_/g, ' ')} ({activeSub.mode})
                </p>
              </div>
            ) : (
              <div className="text-right space-y-1">
                <p className="text-xs text-[var(--mw-color-text-muted)]">No active paid subscription on file.</p>
                {(() => {
                  const org = state.organization;
                  if (!org?.trialStartAt || !org?.trialEndsAt || !trialActive({ organization: org })) return null;
                  const ms = new Date(org.trialEndsAt).getTime() - billingTick;
                  const days = Math.floor(ms / 86_400_000);
                  const hours = Math.floor((ms % 86_400_000) / 3_600_000);
                  return (
                    <button
                      type="button"
                      onClick={() => onNavigate?.('/app/billing?plan=enterprise_growth')}
                      className="text-[11px] font-mono-tech text-[var(--mw-color-accent-primary)] hover:underline"
                    >
                      Trial ends in {days}d {hours}h · upgrade to keep access
                    </button>
                  );
                })()}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="p-3 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]">
              <p className="text-[var(--mw-color-text-muted)]">Verification runs</p>
              <p className="mt-1 font-mono-tech text-lg font-semibold tabular-nums">{balances.verificationRunsRemaining}</p>
              <p className="text-[11px] text-[var(--mw-color-text-muted)]">{balances.verificationRunsUsed} used all-time</p>
            </div>
            <div className="p-3 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]">
              <p className="text-[var(--mw-color-text-muted)]">API calls this cycle</p>
              <p className="mt-1 font-mono-tech text-lg font-semibold tabular-nums">
                {balances.apiCallsUsed.toLocaleString()}
                <span className="text-[11px] font-normal text-[var(--mw-color-text-muted)]"> / {balances.apiCallsIncluded.toLocaleString()}</span>
              </p>
              <div className="mt-1.5 h-1.5 rounded-full bg-[var(--mw-color-background-elevated)] overflow-hidden">
                <div className="h-full rounded-full bg-[var(--mw-color-accent-primary)]" style={{ width: `${apiQuotaPct}%` }} />
              </div>
            </div>
            <div className="p-3 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]">
              <p className="text-[var(--mw-color-text-muted)]">Prepaid API credits</p>
              <p className="mt-1 font-mono-tech text-lg font-semibold tabular-nums">{balances.apiCreditsRemaining.toLocaleString()}</p>
              <p className="text-[11px] text-[var(--mw-color-text-muted)]">Covers metered overage</p>
            </div>
            <div className="p-3 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)]">
              <p className="text-[var(--mw-color-text-muted)]">Seats</p>
              <p className="mt-1 font-mono-tech text-lg font-semibold tabular-nums">
                {balances.seatsUsed} / {balances.seatsIncluded}
              </p>
              <p className="text-[11px] text-[var(--mw-color-text-muted)]">Named workspace members</p>
            </div>
            <EntitlementMeterCard
              label="Object storage"
              used={balances.storageBytesUsed}
              quota={balances.storageQuotaBytes}
              unit="GB"
              footnote="Uploaded deliverables this cycle"
              divide={1024 * 1024 * 1024}
              upgradeCta={scrollToPlans}
            />
            <EntitlementMeterCard
              label="Platform emails"
              used={balances.emailsSentThisCycle}
              quota={balances.emailsIncluded}
              unit="emails"
              footnote="Outbox sends this cycle"
              upgradeCta={scrollToPlans}
            />
            <EntitlementMeterCard
              label="Audit exports"
              used={balances.exportsRunThisCycle}
              quota={balances.exportsIncluded}
              unit="exports"
              footnote="CSV / JSON exports this cycle"
              upgradeCta={scrollToPlans}
            />
            <EntitlementMeterCard
              label="Active workspaces"
              used={balances.activeWorkspaces}
              quota={balances.workspacesIncluded}
              unit="workspaces"
              footnote="Live collaborations"
              upgradeCta={scrollToPlans}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <p className="text-[11px] text-[var(--mw-color-text-muted)]">
              Billing contact: <span className="font-mono-tech text-[var(--mw-color-text-secondary)]">{summary.organization.billingEmail}</span>
            </p>
            <div className="flex flex-wrap gap-2">
              {onNavigate && (
                <MwButton variant="secondary" size="sm" onClick={() => onNavigate('/developers')}>
                  <Zap className="w-3.5 h-3.5" /> Metered API
                </MwButton>
              )}
              {activeSub && ['active', 'past_due', 'non_renewing'].includes(activeSub.status) && (
                <MwButton
                  variant="destructive"
                  size="sm"
                  disabled={busyKey === `cancel:${activeSub.id}`}
                  onClick={() => setConfirmCancelId(activeSub.id)}
                >
                  {busyKey === `cancel:${activeSub.id}` ? 'Cancelling…' : 'Cancel at period end'}
                </MwButton>
              )}
            </div>
          </div>
        </section>

        <section className="lg:col-span-5 min-w-0 rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 sm:p-6 space-y-4">
          <h3 className="text-base font-semibold flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[var(--mw-color-accent-primary)]" /> Payment rails & email delivery
          </h3>
          <div className="space-y-3 text-xs">
            <div className="p-3 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--mw-color-text-primary)]">Paystack</span>
                <MwStatusText status={summary.paystack.modeLabel} tone={summary.paystack.mode === 'live' ? 'success' : 'warning'} />
              </div>
              <p className="text-[var(--mw-color-text-secondary)]">
                Checkout currency: <strong className="font-mono-tech">{summary.paystack.currency}</strong> · Business countries: {summary.paystack.businessCountries.join(', ')}
              </p>
              <p className="text-[11px] text-[var(--mw-color-text-muted)]">
                Payment confirmations are {summary.paystack.webhookSignatureConfigured ? 'protected by a signed webhook secret.' : 'verified server-side on every callback.'}
              </p>
              <p className="text-[11px] text-[var(--mw-color-text-muted)]">
                Specialists are always paid through their verified operator payout rail, separate from your subscription billing.
              </p>
            </div>
            <form onSubmit={sendTestReceipt} className="p-3 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--mw-color-text-primary)] flex items-center gap-1.5">
                  <Mail className="w-3.5 h-3.5" /> Transactional email
                </span>
                <MwStatusText status={summary.email.configured ? 'Delivery active' : 'Sandbox mode'} tone={summary.email.configured ? 'success' : 'warning'} />
              </div>
              <p className="font-mono-tech text-[11px] text-[var(--mw-color-text-muted)] break-all">From: {summary.email.from}</p>
              <div className="flex gap-2">
                <input
                  type="email"
                  value={receiptEmail}
                  onChange={(e) => setReceiptEmail(e.target.value)}
                  aria-label="Test receipt email recipient"
                  className="flex-1 min-w-0 h-[34px] px-2.5 rounded-[7px] bg-[var(--mw-color-background-surface)] border border-[var(--mw-color-border-subtle)] text-xs"
                  required
                />
                <MwButton type="submit" variant="secondary" size="sm" disabled={sendingEmail}>
                  {sendingEmail ? 'Sending…' : 'Send test'}
                </MwButton>
              </div>
              <p className="text-[11px] text-[var(--mw-color-text-muted)]">
                Every platform event renders a themed MESHWORK email. When email delivery is active, receipts are sent immediately; in sandbox mode they are kept in the Email Outbox and never reported as delivered.
              </p>
            </form>
          </div>
        </section>
      </div>

      {/* Plans */}
      <section id="mw-plans-section" className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
          <div>
            <p className="text-xs font-medium text-[var(--mw-color-text-muted)]">Pricing plans</p>
            <h3 className="text-lg sm:text-xl font-semibold tracking-tight">Choose how your organization buys</h3>
            <p className="text-xs text-[var(--mw-color-text-secondary)] mt-1">
              All plans include the 8% transparent settlement fee on completed contracts. Paystack collects subscription and add-on payments.
            </p>
          </div>
          <div className="inline-flex items-center gap-1 p-1 rounded-[10px] bg-[var(--mw-color-background-inset)] border border-[var(--mw-color-border-subtle)] self-start">
            {(['monthly', 'annual'] as const).map((opt) => (
              <button
                key={opt}
                type="button"
                onClick={() => setInterval(opt)}
                className={`px-3 py-1.5 rounded-[7px] text-xs font-medium capitalize transition-colors ${
                  interval === opt
                    ? 'bg-[var(--mw-color-background-elevated)] text-[var(--mw-color-text-primary)]'
                    : 'text-[var(--mw-color-text-muted)] hover:text-[var(--mw-color-text-primary)]'
                }`}
              >
                {opt === 'annual' ? 'Annual · 2 months free' : 'Monthly'}
              </button>
            ))}
          </div>
        </div>

        <div className="grid md:grid-cols-3 gap-5">
          {BILLING_PLANS.map((plan) => {
            const isCurrent = summary.plan.id === plan.id;
            const isBusy = busyKey === `plan:${plan.id}`;
            const price = formatPlanPrice(plan, interval);
            const cadence = plan.monthlyPriceUsd === 0 ? 'no subscription fee' : interval === 'annual' ? 'per year' : 'per month';
            return (
              <div
                key={plan.id}
                className={`relative flex flex-col rounded-[14px] p-8 sm:p-10 border overflow-hidden ${
                  plan.featured
                    ? 'border-[var(--mw-color-accent-primary)] bg-[var(--mw-color-background-surface)]'
                    : 'border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)]'
                } ${highlightedPlan === plan.id ? 'ring-1 ring-[var(--mw-color-accent-primary)]/40' : ''}`}
              >
                {plan.featured && <span aria-hidden="true" className="absolute inset-x-0 top-0 h-[2px] bg-[var(--mw-color-accent-primary)]" />}
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-[var(--mw-color-text-muted)]">{plan.audience}</p>
                  {isCurrent && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--mw-color-success)]">
                      <Check className="w-3.5 h-3.5" /> Current plan
                    </span>
                  )}
                </div>
                <h3 className="text-xl font-semibold text-[var(--mw-color-text-primary)] mt-1">{plan.name}</h3>
                <div className="mt-4 pb-4 border-b border-[var(--mw-color-border-subtle)]">
                  <span className="text-3xl font-semibold font-mono-tech tabular-nums">{price}</span>
                  <span className="text-xs text-[var(--mw-color-text-muted)] ml-2">{cadence}</span>
                  {plan.monthlyPriceUsd > 0 && interval === 'annual' && (
                    <p className="text-[11px] text-[var(--mw-color-text-muted)] mt-1">
                      Equivalent to {formatUsd(Math.round((plan.annualPriceUsd / 12) * 100) / 100)}/month
                    </p>
                  )}
                </div>
                <ul className="mt-4 space-y-2 text-xs text-[var(--mw-color-text-secondary)] flex-1">
                  {plan.features.map((feat) => (
                    <li key={feat} className="flex items-start gap-2">
                      <Check className="w-3.5 h-3.5 text-[var(--mw-color-accent-primary)] shrink-0 mt-0.5" />
                      <span>{feat}</span>
                    </li>
                  ))}
                </ul>
                <div className="mt-6">
                  <MwButton
                    variant={plan.featured ? 'primary' : 'secondary'}
                    className="w-full"
                    disabled={isBusy || (isCurrent && activeSub?.status === 'active' && !['cancelled', 'non_renewing'].includes(activeSub.status))}
                    onClick={() => startCheckout({ planId: plan.id, interval })}
                  >
                    {isBusy
                      ? 'Initializing checkout…'
                      : isCurrent && activeSub?.status === 'active'
                      ? 'Active plan'
                      : plan.monthlyPriceUsd === 0
                      ? 'Switch to Operator Exchange'
                      : `${plan.ctaLabel} · ${price}${interval === 'annual' ? '/yr' : '/mo'}`}
                    {!isBusy && <ArrowRight className="w-3.5 h-3.5" />}
                  </MwButton>
                  {plan.monthlyPriceUsd > 0 && (
                    <p className="mt-2 text-[11px] text-[var(--mw-color-text-muted)] flex items-center gap-1.5">
                      <CreditCard className="w-3 h-3.5" /> Secure Paystack checkout · {summary.paystack.mode === 'live' ? 'live payments' : 'sandbox (no charge)'}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Add-ons */}
      <section className="space-y-4">
        <div>
          <p className="text-xs font-medium text-[var(--mw-color-text-muted)]">Commercial add-ons</p>
          <h3 className="text-lg sm:text-xl font-semibold tracking-tight">Monetized verification runs, compliance packs and API credits</h3>
          <p className="text-xs text-[var(--mw-color-text-secondary)] mt-1">
            Prepaid packages work alongside every plan. Purchased runs and API credits are credited to your organization immediately after payment confirmation.
          </p>
        </div>
        <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {BILLING_ADDONS.map((addon) => {
            const isBusy = busyKey === `addon:${addon.id}`;
            const Icon =
              addon.category === 'verification'
                ? Sparkles
                : addon.category === 'compliance'
                ? ShieldCheck
                : addon.category === 'storage'
                ? Database
                : addon.category === 'seats'
                ? Users
                : addon.category === 'email'
                ? Mail
                : addon.category === 'exports'
                ? Download
                : addon.category === 'workspace'
                ? Layers
                : Zap;
            return (
              <div
                key={addon.id}
                className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] p-5 flex flex-col gap-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-xs font-semibold text-[var(--mw-color-text-primary)]">
                    <Icon className="w-4 h-4 text-[var(--mw-color-accent-primary)] shrink-0" />
                    {addon.name}
                  </span>
                  <span className="font-mono-tech text-sm font-semibold tabular-nums whitespace-nowrap">${addon.priceUsd.toLocaleString()}</span>
                </div>
                <p className="text-xs text-[var(--mw-color-text-secondary)] leading-relaxed flex-1">{addon.description}</p>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-[11px] text-[var(--mw-color-text-muted)]">{addon.unitLabel}</span>
                  <MwButton
                    variant="secondary"
                    size="sm"
                    disabled={isBusy}
                    onClick={() => startCheckout({ addonId: addon.id })}
                  >
                    {isBusy ? 'Starting…' : 'Buy with Paystack'}
                  </MwButton>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Transactions */}
      <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden">
        <div className="px-5 sm:px-6 py-4 border-b border-[var(--mw-color-border-subtle)] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold flex items-center gap-2">
              <CreditCard className="w-4 h-4 text-[var(--mw-color-text-muted)]" /> Paystack payment transactions ({summary.transactions.length})
            </h3>
            <p className="text-xs text-[var(--mw-color-text-muted)] mt-0.5">
              Live and sandbox records are labelled clearly. Every confirmed payment is finalised once, with a ledger entry and paid invoice.
            </p>
          </div>
        </div>
        {summary.transactions.length === 0 ? (
          <div className="p-6">
            <MwEmptyState title="No payment transactions yet" description="Start a subscription or purchase an add-on to create your first Paystack transaction." />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-xs">
              <thead>
                <tr className="text-left text-[var(--mw-color-text-muted)] border-b border-[var(--mw-color-border-subtle)]">
                  <th className="py-3 px-5 sm:px-6 font-medium whitespace-nowrap">Reference / Item</th>
                  <th className="py-3 px-4 font-medium whitespace-nowrap">Amount</th>
                  <th className="py-3 px-4 font-medium whitespace-nowrap">Mode</th>
                  <th className="py-3 px-4 font-medium whitespace-nowrap">Status</th>
                  <th className="py-3 px-4 font-medium whitespace-nowrap">Invoice</th>
                  <th className="py-3 px-5 sm:px-6 font-medium text-right whitespace-nowrap">Created / Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
                {summary.transactions.map((tx) => {
                  const invoice = summary.invoices.find((inv) => inv.id === tx.settlementInvoiceId);
                  return (
                    <tr key={tx.id} className="hover:bg-[var(--mw-color-background-elevated)]/30">
                      <td className="py-3 px-5 sm:px-6">
                        <p className="font-mono-tech text-[var(--mw-color-text-primary)]">{tx.reference}</p>
                        <p className="text-[11px] text-[var(--mw-color-text-muted)]">{itemNameForTransaction(tx)} · {tx.customerEmail}</p>
                      </td>
                      <td className="py-3 px-4 font-mono-tech tabular-nums whitespace-nowrap">
                        ${tx.amountUsd.toLocaleString()} <span className="text-[10px] text-[var(--mw-color-text-muted)]">{tx.currency}</span>
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <MwStatusText status={tx.mode === 'live' ? 'Live' : 'Sandbox'} tone={tx.mode === 'live' ? 'success' : 'warning'} />
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <MwStatusText status={tx.status} tone={txStatusTone(tx.status)} />
                      </td>
                      <td className="py-3 px-4 font-mono-tech text-[11px] text-[var(--mw-color-text-muted)] whitespace-nowrap">
                        {invoice ? invoice.invoiceNumber : '—'}
                      </td>
                      <td className="py-3 px-5 sm:px-6 text-right whitespace-nowrap">
                        <p className="text-[var(--mw-color-text-muted)] tabular-nums">{formatShortDate(tx.createdAt)}</p>
                        {tx.status === 'pending' && (
                          <a
                            href={`/billing/checkout?reference=${encodeURIComponent(tx.reference)}`}
                            className="text-[11px] font-medium text-[var(--mw-color-accent-primary)] hover:underline"
                          >
                            {tx.mode === 'test' ? 'Open sandbox checkout →' : 'Complete payment →'}
                          </a>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="grid lg:grid-cols-2 gap-6 items-start">
        {/* Invoices */}
        <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden">
          <div className="px-5 sm:px-6 py-4 border-b border-[var(--mw-color-border-subtle)]">
            <h3 className="text-base font-semibold flex items-center gap-2">
              <Receipt className="w-4 h-4 text-[var(--mw-color-text-muted)]" /> Billing invoices ({summary.invoices.length})
            </h3>
            <p className="text-xs text-[var(--mw-color-text-muted)] mt-0.5">Paid subscription and add-on invoices. Contract invoices live under Contracts.</p>
          </div>
          {summary.invoices.length === 0 ? (
            <div className="p-6">
              <MwEmptyState title="No invoices yet" description="Paid billing invoices will appear here after a confirmed Paystack payment." />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[540px] text-xs">
                <thead>
                  <tr className="text-left text-[var(--mw-color-text-muted)] border-b border-[var(--mw-color-border-subtle)]">
                    <th className="py-3 px-5 font-medium whitespace-nowrap">Invoice</th>
                    <th className="py-3 px-4 font-medium whitespace-nowrap">Item</th>
                    <th className="py-3 px-4 font-medium text-right whitespace-nowrap">Total</th>
                    <th className="py-3 px-5 font-medium text-right whitespace-nowrap">Status / Paid</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--mw-color-border-subtle)]">
                  {summary.invoices.map((inv) => (
                    <tr key={inv.id} className="hover:bg-[var(--mw-color-background-elevated)]/30">
                      <td className="py-3 px-5 font-mono-tech text-[var(--mw-color-text-primary)] whitespace-nowrap">{inv.invoiceNumber}</td>
                      <td className="py-3 px-4">
                        <p className="text-[var(--mw-color-text-secondary)]">{inv.lineItems[0]?.label || inv.kind}</p>
                        <p className="text-[11px] font-mono-tech text-[var(--mw-color-text-muted)]">{inv.paystackReference}</p>
                      </td>
                      <td className="py-3 px-4 text-right font-mono-tech tabular-nums whitespace-nowrap">${inv.totalUsd.toLocaleString()}</td>
                      <td className="py-3 px-5 text-right whitespace-nowrap">
                        <MwStatusText status={inv.status} tone={inv.status === 'paid' ? 'success' : 'warning'} />
                        <p className="text-[11px] text-[var(--mw-color-text-muted)] tabular-nums mt-0.5">{formatShortDate(inv.paidAt || inv.issuedAt)}</p>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Paystack webhook log */}
        <section className="rounded-[14px] border border-[var(--mw-color-border-subtle)] bg-[var(--mw-color-background-surface)] overflow-hidden">
          <div className="px-5 sm:px-6 py-4 border-b border-[var(--mw-color-border-subtle)]">
            <h3 className="text-base font-semibold">Payment confirmation log ({summary.webhookEvents.length})</h3>
            <p className="text-xs text-[var(--mw-color-text-muted)] mt-0.5">
              Every confirmed payment, renewal or failed charge from Paystack is verified and recorded once. Duplicate notifications are safely ignored.
            </p>
          </div>
          {summary.webhookEvents.length === 0 ? (
            <div className="p-6">
              <MwEmptyState
                title="No payment confirmations yet"
                description="Renewals and payment confirmations from Paystack will appear here once your account is connected. Sandbox checkouts complete locally."
              />
            </div>
          ) : (
            <div className="divide-y divide-[var(--mw-color-border-subtle)] max-h-[320px] overflow-y-auto">
              {summary.webhookEvents.map((evt) => (
                <div key={evt.id} className="px-5 sm:px-6 py-3 text-xs space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-tech text-[var(--mw-color-text-primary)]">{evt.eventType}</span>
                    <MwStatusText
                      status={evt.status}
                      tone={evt.status === 'processed' ? 'success' : evt.status === 'error' || evt.status === 'rejected' ? 'danger' : 'warning'}
                    />
                  </div>
                  <p className="text-[var(--mw-color-text-secondary)]">{evt.note}</p>
                  <p className="font-mono-tech text-[10px] text-[var(--mw-color-text-muted)] break-all">
                    {evt.eventKey} · {evt.signatureScheme} · {formatShortDate(evt.receivedAt)}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <MwModal
        open={Boolean(confirmCancelId)}
        onClose={() => setConfirmCancelId(null)}
        title="Cancel subscription at period end?"
        description="Access remains active until the current period ends. Paystack-linked subscriptions may ask you to confirm via Paystack."
        maxWidthClass="max-w-md"
      >
        <div className="space-y-4 text-sm text-[var(--mw-color-text-secondary)]">
          <p>
            {activeSub
              ? `${activeSub.planName} (${activeSub.interval}) will not renew after ${formatShortDate(activeSub.currentPeriodEnd)}. No further automatic charges will be scheduled.`
              : 'No active subscription.'}
          </p>
          <div className="flex justify-end gap-2">
            <MwButton variant="ghost" type="button" onClick={() => setConfirmCancelId(null)}>Keep plan</MwButton>
            <MwButton
              variant="destructive"
              type="button"
              disabled={Boolean(busyKey)}
              onClick={() => confirmCancelId && cancelSubscription(confirmCancelId)}
            >
              {busyKey ? 'Cancelling…' : 'Confirm cancellation'}
            </MwButton>
          </div>
        </div>
      </MwModal>
    </div>
  );
};
