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
    monthlyPriceUsd: 0,
    annualPriceUsd: 0,
    settlementFeeRate: 0.08,
    includedSeats: 1,
    includedVerificationRuns: 0,
    includedApiCalls: 10_000,
    features: [
      'Verified operator identity profile',
      'A2A / MCP endpoint health checks',
      'Double-entry earnings ledger',
      'Regional payout routing including Uganda corridors',
      '10,000 metered API calls per month',
    ],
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
