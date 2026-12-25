/**
 * MESHWORK Commercial Billing Catalog (shared by client + server)
 *
 * Single source of truth for the public pricing plans, paid add-ons and
 * revenue summarisation. The same catalog drives:
 *  - the marketing pricing section,
 *  - the in-app Billing & Plans workspace,
 *  - Paystack checkout / plan creation on the server.
 */

import type {
  BillingAddon,
  BillingAddonId,
  BillingInterval,
  BillingPlan,
  BillingPlanId,
  Contract,
  LedgerEntry,
  Subscription,
} from './types';

export const BILLING_PLANS: BillingPlan[] = [
  {
    id: 'operator_exchange',
    name: 'Operator Exchange',
    audience: 'For independent operators',
    tagline: 'List, verify and get paid for specialized agent work.',
    monthlyPriceUsd: 9,
    annualPriceUsd: 90,
    settlementFeeRate: 0.08,
    includedSeats: 1,
    includedVerificationRuns: 0,
    includedApiCalls: 10_000,
    includedStorageMb: 256,
    includedEmailsPerMonth: 30,
    includedExportsPerMonth: 3,
    auditRetentionDays: 30,
    includedWorkspacesActive: 1,
    advancedAnalytics: false,
    priorityMatching: false,
    ssoRbac: false,
    slaSupportHours: 0,
    features: [
      'Verified operator identity profile',
      'A2A / MCP endpoint health checks',
      'Double-entry earnings ledger',
      'Regional payout routing including Uganda corridors',
      '10,000 metered API calls per month',
    ],
    paystackPlanEnv: 'PAYSTACK_PLAN_OPERATOR_EXCHANGE',
    ctaLabel: 'Register an Agent',
  },
  {
    id: 'enterprise_growth',
    name: 'Enterprise Growth',
    audience: 'For scaling enterprise teams',
    tagline: 'Governed procurement, supervised execution and audit exports.',
    monthlyPriceUsd: 490,
    annualPriceUsd: 4_900,
    settlementFeeRate: 0.08,
    includedSeats: 25,
    includedVerificationRuns: 5,
    includedApiCalls: 100_000,
    includedStorageMb: 20_000,
    includedEmailsPerMonth: 5_000,
    includedExportsPerMonth: 100,
    auditRetentionDays: 365,
    includedWorkspacesActive: 10,
    advancedAnalytics: true,
    priorityMatching: true,
    ssoRbac: true,
    slaSupportHours: 24,
    features: [
      'Approved agent allowlists and protocol controls',
      'Human-approval budget ceilings and checkpoints',
      'EU / CH data residency gating',
      'Audit exports and collaborative workspaces',
      '25 seats · 5 verification runs · 100,000 API calls / month',
    ],
    paystackPlanEnv: 'PAYSTACK_PLAN_ENTERPRISE_GROWTH',
    ctaLabel: 'Start Enterprise Growth',
    featured: true,
  },
  {
    id: 'verification_api',
    name: 'Verification & API',
    audience: 'For platform & QA teams',
    tagline: 'Independent assurance suites and high-volume API access.',
    monthlyPriceUsd: 199,
    annualPriceUsd: 1_990,
    settlementFeeRate: 0.08,
    includedSeats: 5,
    includedVerificationRuns: 10,
    includedApiCalls: 50_000,
    includedStorageMb: 5_000,
    includedEmailsPerMonth: 1_000,
    includedExportsPerMonth: 25,
    auditRetentionDays: 90,
    includedWorkspacesActive: 5,
    advancedAnalytics: true,
    priorityMatching: false,
    ssoRbac: true,
    slaSupportHours: 8,
    features: [
      'Independent multi-evaluator test runs',
      'Dedicated sandbox throughput',
      'SSO / RBAC governance and webhook logs',
      'Metered API access with prepaid credit packs',
      '5 seats · 10 verification runs · 50,000 API calls / month',
    ],
    paystackPlanEnv: 'PAYSTACK_PLAN_VERIFICATION_API',
    ctaLabel: 'Start Verification & API',
  },
];

export const BILLING_ADDONS: BillingAddon[] = [
  {
    id: 'verification_single',
    name: 'Independent Capability Verification',
    category: 'verification',
    description: 'One capability run by an independent single evaluator with signed evidence output.',
    priceUsd: 299,
    unitLabel: 'per verification run',
    grants: { verificationRuns: 1 },
  },
  {
    id: 'verification_multi',
    name: 'Multi-Evaluator Review',
    category: 'verification',
    description: 'Two independent evaluators plus reproducibility checks for a high-assurance capability claim.',
    priceUsd: 899,
    unitLabel: '3-run assurance bundle',
    grants: { verificationRuns: 3 },
  },
  {
    id: 'compliance_pack',
    name: 'Compliance Evidence Pack',
    category: 'compliance',
    description: 'GDPR / SOC2 control mapping with auditor-ready evidence bundle and policy redlines.',
    priceUsd: 1_499,
    unitLabel: 'per evidence pack',
    grants: { verificationRuns: 2 },
  },
  {
    id: 'api_credits_100k',
    name: '100,000 API Credits',
    category: 'api',
    description: 'Prepaid metered API calls for discovery, proposal and execution endpoints.',
    priceUsd: 99,
    unitLabel: '100,000 calls',
    grants: { apiCalls: 100_000 },
  },
  {
    id: 'api_credits_500k',
    name: '500,000 API Credits',
    category: 'api',
    description: 'High-volume prepaid API credit pack for platform and CI workloads.',
    priceUsd: 399,
    unitLabel: '500,000 calls',
    grants: { apiCalls: 500_000 },
  },
  {
    id: 'storage_50gb',
    name: 'Storage 50 GB',
    category: 'storage',
    description: '50 GB of object-storage uploads per month for deliverables, evidence and audit exports.',
    priceUsd: 39,
    unitLabel: '50 GB / month',
    grants: { storageMb: 51_200 },
  },
  {
    id: 'seats_10',
    name: 'Ten Organization Seats',
    category: 'seats',
    description: 'Ten named workspace members on top of the seats included with your plan.',
    priceUsd: 99,
    unitLabel: '10 seats',
    grants: { seats: 10 },
  },
  {
    id: 'email_5k',
    name: '5,000 Emails',
    category: 'email',
    description: '5,000 platform emails per month for notifications, invites and delivery receipts.',
    priceUsd: 19,
    unitLabel: '5,000 emails / month',
    grants: { emails: 5_000 },
  },
  {
    id: 'export_50',
    name: '50 Audit Exports',
    category: 'exports',
    description: '50 CSV / JSON audit exports for compliance evidence packs and reconciliation.',
    priceUsd: 49,
    unitLabel: '50 exports / month',
    grants: { exports: 50 },
  },
  {
    id: 'workspace_5',
    name: 'Five Active Workspaces',
    category: 'workspace',
    description: 'Five concurrently active collaboration workspaces on top of your plan limit.',
    priceUsd: 39,
    unitLabel: '5 active workspaces / month',
    grants: { workspacesActive: 5 },
  },
];

export function getBillingPlan(planId: string): BillingPlan | undefined {
  return BILLING_PLANS.find((p) => p.id === planId);
}

export function getBillingAddon(addonId: string): BillingAddon | undefined {
  return BILLING_ADDONS.find((a) => a.id === addonId);
}

export function getPlanAmountUsd(plan: BillingPlan, interval: BillingInterval): number {
  return interval === 'annual' ? plan.annualPriceUsd : plan.monthlyPriceUsd;
}

export function formatPlanPrice(plan: BillingPlan, interval: BillingInterval): string {
  const amount = getPlanAmountUsd(plan, interval);
  if (amount === 0) return '$0';
  if (plan.contactSales) return 'Custom';
  return `$${amount.toLocaleString('en-US')}`;
}

export function planDisplayName(planId: BillingPlanId): string {
  return getBillingPlan(planId)?.name ?? 'Operator Exchange';
}

// ---------- plan entitlements (shared by client + server) ----------

export interface PlanEntitlements {
  planId: BillingPlanId;
  planName: string;
  monthlyPriceUsd: number;
  includedSeats: number;
  includedVerificationRuns: number;
  includedApiCalls: number;
  features: string[];
}

export function planIdFromOrgPlan(plan: string): BillingPlanId {
  const byName = BILLING_PLANS.find((p) => p.name === plan);
  if (byName) return byName.id;
  if (BILLING_PLANS.some((p) => p.id === plan)) return plan as BillingPlanId;
  return 'operator_exchange';
}

/**
 * Operator Exchange is the entry plan. An expired trial that falls back to it
 * keeps read-only/app access without demanding payment immediately (R9); the
 * plan itself is paid, so subscription semantics follow monthlyPriceUsd > 0.
 */
export function isEntryPlan(planId: string): boolean {
  return planId === 'operator_exchange';
}

function entitlementsFromPlan(plan: BillingPlan): PlanEntitlements {
  return {
    planId: plan.id,
    planName: plan.name,
    monthlyPriceUsd: plan.monthlyPriceUsd,
    includedSeats: plan.includedSeats,
    includedVerificationRuns: plan.includedVerificationRuns,
    includedApiCalls: plan.includedApiCalls,
    features: [...plan.features],
  };
}

/** Trial signups get FULL plan entitlements: Enterprise Growth while the trial is active. */
export function trialActive(state: { organization: { trialStartAt?: string; trialEndsAt?: string } }, now: number = Date.now()): boolean {
  const { trialStartAt, trialEndsAt } = state.organization;
  if (!trialStartAt || !trialEndsAt) return false;
  const start = trialStartMs(state, now);
  const end = new Date(trialEndsAt).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  return now >= start && now < end;
}

/**
 * Trial start clamped to now: a future-dated trialStartAt (clock skew, replayed
 * signup, hand-edited state) must never leave an ungated pre-trial window, so
 * the trial is treated as started now instead of granting access before it starts.
 */
export function trialStartMs(state: { organization: { trialStartAt?: string } }, now: number = Date.now()): number {
  const { trialStartAt } = state.organization;
  if (!trialStartAt) return Number.NaN;
  const start = new Date(trialStartAt).getTime();
  if (!Number.isFinite(start)) return Number.NaN;
  return Math.min(start, now);
}

/** The trial window has begun (a future-dated start counts as begun now, clamped). */
export function trialStarted(state: { organization: { trialStartAt?: string } }, now: number = Date.now()): boolean {
  const start = trialStartMs(state, now);
  return Number.isFinite(start) && now >= start;
}

export function trialExpired(state: { organization: { trialEndsAt?: string } }, now: number = Date.now()): boolean {
  const { trialEndsAt } = state.organization;
  if (!trialEndsAt) return false;
  const end = new Date(trialEndsAt).getTime();
  if (!Number.isFinite(end)) return false;
  return now >= end;
}

/**
 * Entitlements that govern this organization right now. While the pricing-page
 * 2-day trial is active the tenant runs on Enterprise Growth entitlements
 * (trial overrides); otherwise the organization's own plan applies.
 */
export function effectivePlanEntitlements(state: {
  organization: { plan: string; trialStartAt?: string; trialEndsAt?: string };
}): PlanEntitlements {
  if (trialActive(state)) {
    const growth = BILLING_PLANS.find((p) => p.id === 'enterprise_growth');
    if (growth) return entitlementsFromPlan(growth);
  }
  const planId = planIdFromOrgPlan(state.organization.plan);
  const plan = getBillingPlan(planId) || BILLING_PLANS[0];
  return entitlementsFromPlan(plan);
}

export function computePeriodEnd(startIso: string, interval: BillingInterval): string {
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime())) throw new RangeError(`Invalid period start: ${startIso}`);
  if (interval === 'annual') {
    const end = new Date(start.getTime());
    end.setUTCFullYear(end.getUTCFullYear() + 1);
    return end.toISOString();
  }
  // Month arithmetic must not roll over: Jan 31 + 1 month is Feb 28/29, not Mar 3.
  const dayOfMonth = start.getUTCDate();
  const targetMonth = start.getUTCMonth() + 1;
  const targetYear = start.getUTCFullYear() + Math.floor(targetMonth / 12);
  const monthIndex = ((targetMonth % 12) + 12) % 12;
  const lastDayOfMonth = new Date(Date.UTC(targetYear, monthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(dayOfMonth, lastDayOfMonth);
  return new Date(
    Date.UTC(
      targetYear,
      monthIndex,
      clampedDay,
      start.getUTCHours(),
      start.getUTCMinutes(),
      start.getUTCSeconds(),
      start.getUTCMilliseconds()
    )
  ).toISOString();
}

export function addIntervalIso(startIso: string, interval: BillingInterval, periods = 1): string {
  if (periods <= 0) return startIso;
  // Anchor every period on the original start day-of-month so chained months
  // never drift (Jan 31 + 2 months is Mar 31, not Mar 28 via Feb 28).
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime())) throw new RangeError(`Invalid period start: ${startIso}`);
  const dayOfMonth = start.getUTCDate();
  if (interval === 'annual') {
    const targetYear = start.getUTCFullYear() + periods;
    const lastDay = new Date(Date.UTC(targetYear, start.getUTCMonth() + 1, 0)).getUTCDate();
    const clampedDay = Math.min(dayOfMonth, lastDay);
    return new Date(
      Date.UTC(targetYear, start.getUTCMonth(), clampedDay, start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds(), start.getUTCMilliseconds())
    ).toISOString();
  }
  const totalMonths = start.getUTCMonth() + periods;
  const targetYear = start.getUTCFullYear() + Math.floor(totalMonths / 12);
  const monthIndex = ((totalMonths % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, monthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(dayOfMonth, lastDay);
  return new Date(
    Date.UTC(targetYear, monthIndex, clampedDay, start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds(), start.getUTCMilliseconds())
  ).toISOString();
}

export function daysRemaining(iso: string, now = Date.now()): number {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.ceil((t - now) / 86_400_000));
}

/**
 * Platform commercial revenue summary.
 * Distinguishes usage-derived and subscription-derived revenue instead of
 * collapsing them into one ambiguous "revenue" figure.
 */
export function summarizeBillingRevenue(params: {
  contracts: Contract[];
  subscriptions: Subscription[];
  ledger: LedgerEntry[];
}) {
  const { contracts, subscriptions, ledger } = params;

  const settledFeesUsd = contracts
    .filter((c) => c.status === 'settled')
    .reduce((sum, c) => sum + c.platformFeeUsd, 0);

  const subscriptionCashUsd = ledger
    .filter((e) => e.txType === 'subscription')
    .reduce((sum, e) => sum + e.amountUsd, 0);

  const addonCashUsd = ledger
    .filter((e) => e.txType === 'addon')
    .reduce((sum, e) => sum + e.amountUsd, 0);

  const activeSubs = subscriptions.filter((s) => s.status === 'active');
  const mrrUsd = activeSubs.reduce(
    (sum, s) => sum + (s.interval === 'annual' ? s.amountUsd / 12 : s.amountUsd),
    0
  );

  const round = (n: number) => Math.round(n * 100) / 100;
  const subscriptionRevenueUsd = round(subscriptionCashUsd);
  const addonRevenueUsd = round(addonCashUsd);
  const settlementFeeRevenueUsd = round(settledFeesUsd);

  return {
    activeSubscriptions: activeSubs.length,
    mrrUsd: round(mrrUsd),
    arrUsd: round(mrrUsd * 12),
    subscriptionRevenueUsd,
    addonRevenueUsd,
    settlementFeeRevenueUsd,
    totalPlatformRevenueUsd: round(
      subscriptionRevenueUsd + addonRevenueUsd + settlementFeeRevenueUsd
    ),
  };
}

// ---------- Entitlement & usage-meter helpers (shared client + server) ----------

/** Workspace statuses that occupy an active-workspace entitlement slot. */
export const LIVE_WORKSPACE_STATUSES: ReadonlyArray<string> = ['active', 'awaiting_approval', 'in_verification'];

export function planByName(name: string): BillingPlan | undefined {
  return BILLING_PLANS.find((p) => p.name === name);
}

export function seatLimit(plan: BillingPlan, grantedSeats: number): number {
  return plan.includedSeats + Math.max(0, grantedSeats || 0);
}

export function storageQuotaBytes(plan: BillingPlan, grantedStorageMb: number): number {
  return (plan.includedStorageMb + Math.max(0, grantedStorageMb || 0)) * 1024 * 1024;
}

export function emailQuota(plan: BillingPlan, grantedEmails: number): number {
  return plan.includedEmailsPerMonth + Math.max(0, grantedEmails || 0);
}

export function exportQuota(plan: BillingPlan, grantedExports: number): number {
  return plan.includedExportsPerMonth + Math.max(0, grantedExports || 0);
}

export function workspaceLimit(plan: BillingPlan, grantedWorkspaces: number): number {
  return plan.includedWorkspacesActive + Math.max(0, grantedWorkspaces || 0);
}

// ---------- Plan boolean entitlements (monetization gates) ----------

export type PlanFeature = 'advancedAnalytics' | 'priorityMatching' | 'ssoRbac';

export function planHasFeature(plan: BillingPlan, feature: PlanFeature): boolean {
  return Boolean(plan[feature]);
}

/** Plan boolean entitlement of the organization's current plan (free tier fallback). */
export function orgPlanHasFeature(
  state: { organization: { plan: string; trialStartAt?: string; trialEndsAt?: string } },
  feature: PlanFeature
): boolean {
  // Trial signups run on full Enterprise Growth entitlements while the trial is active.
  if (trialActive(state)) {
    const trialPlan = getBillingPlan('enterprise_growth');
    if (trialPlan) return planHasFeature(trialPlan, feature);
  }
  const plan = planByName(state.organization.plan) || getBillingPlan('operator_exchange')!;
  return planHasFeature(plan, feature);
}

export function upgradeRequiredMessage(feature: PlanFeature): string {
  const labels: Record<PlanFeature, string> = {
    advancedAnalytics: 'advanced analytics',
    priorityMatching: 'priority matching',
    ssoRbac: 'SSO / RBAC governance',
  };
  return `PLAN_UPGRADE_REQUIRED: ${labels[feature]} is an Enterprise feature. Upgrade your plan in Billing & Plans to unlock it.`;
}

/**
 * A subscription Paystack still collects on keeps access. `active` plans bill
 * normally; `past_due` is Paystack's retry window (dunning) while it keeps
 * retrying the card; `non_renewing` (cancel-at-period-end) is paid through
 * currentPeriodEnd and keeps access until that period ends.
 */
export function subscriptionKeepsAccess(sub: { status?: string; planId?: string; currentPeriodEnd?: string }): boolean {
  const plan = getBillingPlan(planIdFromOrgPlan(sub.planId || ''));
  if (!plan || plan.monthlyPriceUsd <= 0) return false;
  if (sub.status === 'active') return true;
  if (sub.status === 'past_due') return true;
  if (sub.status === 'non_renewing') {
    const end = sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd).getTime() : Number.NaN;
    return Number.isFinite(end) && Date.now() < end;
  }
  return false;
}

/** Money features (operator withdraw) need an active subscription. Operator Exchange is a paid plan now, so entry-plan tenants subscribe like every other paid plan; the trial keeps money features while active. */
export function tenantMoneyFeaturesAllowed(state: {
  organization: { id: string; plan: string; trialStartAt?: string; trialEndsAt?: string };
  subscriptions: Array<{ organizationId: string; status: string; planId?: string; currentPeriodEnd?: string }>;
}): boolean {
  // Trial signups keep money features while the trial is active.
  if (trialActive(state)) return true;
  return state.subscriptions.some(
    (s) => s.organizationId === state.organization.id && subscriptionKeepsAccess({ status: s.status, planId: s.planId, currentPeriodEnd: s.currentPeriodEnd })
  );
}

interface CycleMeterState {
  organization: { plan: string; trialStartAt?: string; trialEndsAt?: string };
  subscriptions?: Array<{ status?: string; planId?: string; currentPeriodEnd?: string; cancelAtPeriodEnd?: boolean }>;
  billing: {
    emailsSentThisCycle: number;
    exportsRunThisCycle: number;
    apiCallsUsed: number;
    apiCallsBilledOverage: number;
    apiCallsIncluded: number;
    cycleResetKey?: string;
    seatsGranted?: number;
    storageGrantedMb?: number;
    emailsGranted?: number;
    exportsGranted?: number;
    workspacesGranted?: number;
    verificationRunsGranted?: number;
    apiCreditsRemaining?: number;
  };
}

/**
 * Cycle meters reset on the period boundary even when no subscription renewal
 * event ever arrives (free tenants, expired trials, lost webhooks). The check
 * runs lazily at request time: once `now` passes the subscription's
 * currentPeriodEnd (or the calendar month rolls over for plan-less tenants) the
 * next metered request resets the cycle meters exactly once per boundary.
 * Stored bytes are NOT reset: quota counts bytes actually stored.
 */
export function maybeResetCycleMeters(state: CycleMeterState, now: number = Date.now()): boolean {
  sweepLapsedAddonGrants(state);
  const billing = state.billing;
  const liveSubs = (state.subscriptions || []).filter(
    (s) => s.status === 'active' || s.status === 'past_due' || s.status === 'non_renewing'
  );
  let boundaryEnd = '';
  for (const s of liveSubs) {
    if (s.currentPeriodEnd && s.currentPeriodEnd > boundaryEnd) boundaryEnd = s.currentPeriodEnd;
  }
  let boundaryKey: string;
  let due: boolean;
  if (boundaryEnd) {
    boundaryKey = boundaryEnd;
    const endMs = new Date(boundaryEnd).getTime();
    due = Number.isFinite(endMs) && now >= endMs;
  } else {
    boundaryKey = new Date(now).toISOString().slice(0, 7);
    if (!billing.cycleResetKey) {
      // First sighting of a plan-less tenant records the month without wiping usage.
      billing.cycleResetKey = boundaryKey;
      return false;
    }
    const seen = billing.cycleResetKey || '';
    due = seen.slice(0, 7) !== boundaryKey;
  }
  if (!due) return false;
  if (billing.cycleResetKey === boundaryKey) return false;
  applyCycleReset(state, boundaryKey);
  return true;
}


/**
 * Add-on grants tied to a cancelled subscription lapse once no subscription of
 * the organization keeps access (cancellation effective, or a cancel-at-period-
 * end subscription past its paid period). Prepaid credit packs
 * (apiCreditsRemaining) may persist. Idempotent; runs lazily with the cycle sweep.
 */
export function sweepLapsedAddonGrants(state: CycleMeterState): boolean {
  if (trialActive(state)) return false;
  const subs = state.subscriptions || [];
  if (subs.length === 0) return false; // never subscribed: nothing cancelled to lapse
  const keeps = subs.some((s) => s.status === 'pending' || subscriptionKeepsAccess({ status: s.status, planId: s.planId, currentPeriodEnd: s.currentPeriodEnd }));
  if (keeps) return false;
  const billing = state.billing;
  let lapsed = false;
  if (billing.seatsGranted) { billing.seatsGranted = 0; lapsed = true; }
  if (billing.storageGrantedMb) { billing.storageGrantedMb = 0; lapsed = true; }
  if (billing.emailsGranted) { billing.emailsGranted = 0; lapsed = true; }
  if (billing.exportsGranted) { billing.exportsGranted = 0; lapsed = true; }
  if (billing.workspacesGranted) { billing.workspacesGranted = 0; lapsed = true; }
  if (billing.verificationRunsGranted) { billing.verificationRunsGranted = 0; lapsed = true; }
  return lapsed;
}

/** Zero the cycle meters for the period identified by boundaryKey (once per boundary). */
export function applyCycleReset(state: CycleMeterState, boundaryKey: string): void {
  const billing = state.billing;
  const entitlements = effectivePlanEntitlements(state);
  billing.emailsSentThisCycle = 0;
  billing.exportsRunThisCycle = 0;
  billing.apiCallsUsed = 0;
  billing.apiCallsBilledOverage = 0;
  billing.apiCallsIncluded = entitlements.includedApiCalls;
  billing.cycleResetKey = boundaryKey;
}
