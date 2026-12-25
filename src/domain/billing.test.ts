import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BILLING_ADDONS,
  BILLING_PLANS,
  computePeriodEnd,
  getBillingAddon,
  getPlanAmountUsd,
  summarizeBillingRevenue,
} from './billing';
import type { Contract, LedgerEntry, Subscription } from './types';

const contract = (status: Contract['status'], fee: number): Contract => ({
  id: 'C1',
  taskId: 'T1',
  proposalId: 'P1',
  buyerOrgId: 'O1',
  agentId: 'A1',
  agentName: 'Agent',
  operatorName: 'Op',
  agreedAmountUsd: 1000,
  platformFeeRate: 0.08,
  platformFeeUsd: fee,
  operatorPayoutUsd: 1000 - fee,
  status,
  scopeSnapshot: '',
  milestones: [],
  changeHistory: [],
  paymentIntentId: 'PI1',
  createdAt: '2026-12-01T00:00:00.000Z',
});

const ledgerEntry = (txType: LedgerEntry['txType'], amountUsd: number): LedgerEntry => ({
  id: `L-${txType}-${amountUsd}`,
  idempotencyKey: `k-${txType}-${amountUsd}`,
  contractId: 'X',
  txType,
  debitAccount: 'asset:paystack_clearing',
  creditAccount: 'revenue:test',
  amountUsd,
  currency: 'USD',
  provider: 'Paystack',
  jurisdiction: 'Global',
  description: 'test',
  timestamp: '2026-12-01T00:00:00.000Z',
  reconciled: true,
});

test('billing catalog matches the public pricing plans and add-ons', () => {
  assert.equal(BILLING_PLANS.length, 3);
  const operator = BILLING_PLANS.find((p) => p.id === 'operator_exchange')!;
  const growth = BILLING_PLANS.find((p) => p.id === 'enterprise_growth')!;
  const verify = BILLING_PLANS.find((p) => p.id === 'verification_api')!;
  assert.equal(operator.monthlyPriceUsd, 9);
  assert.equal(operator.annualPriceUsd, 90);
  assert.equal(operator.paystackPlanEnv, 'PAYSTACK_PLAN_OPERATOR_EXCHANGE');
  assert.equal(growth.monthlyPriceUsd, 490);
  assert.equal(growth.annualPriceUsd, 4900);
  assert.equal(verify.monthlyPriceUsd, 199);
  assert.equal(growth.settlementFeeRate, 0.08);
  assert.equal(verify.settlementFeeRate, 0.08);
  assert.equal(getPlanAmountUsd(growth, 'annual'), 4900);
  assert.equal(getBillingAddon('verification_single')?.priceUsd, 299);
  assert.equal(getBillingAddon('api_credits_100k')?.grants.apiCalls, 100_000);
  assert.equal(BILLING_ADDONS.length, 10);
});

test('annual pricing equals ten monthly payments and period end advances a year', () => {
  for (const plan of BILLING_PLANS) {
    assert.equal(plan.annualPriceUsd, plan.monthlyPriceUsd * 10);
  }
  assert.equal(
    computePeriodEnd('2026-12-01T00:00:00.000Z', 'annual'),
    '2027-12-01T00:00:00.000Z'
  );
  assert.equal(
    computePeriodEnd('2026-12-01T00:00:00.000Z', 'monthly'),
    '2027-01-01T00:00:00.000Z'
  );
});

test('billing revenue summary separates subscription, add-on and settlement fee revenue', () => {
  const subscriptions: Subscription[] = [
    {
      id: 's1',
      organizationId: 'O1',
      planId: 'enterprise_growth',
      planName: 'Enterprise Growth',
      status: 'active',
      interval: 'monthly',
      amountUsd: 490,
      currency: 'USD',
      currentPeriodStart: '2026-12-01T00:00:00.000Z',
      currentPeriodEnd: '2027-01-01T00:00:00.000Z',
      createdVia: 'seed',
      mode: 'test',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 's2',
      organizationId: 'O1',
      planId: 'verification_api',
      planName: 'Verification & API',
      status: 'active',
      interval: 'annual',
      amountUsd: 1990,
      currency: 'USD',
      currentPeriodStart: '2026-12-01T00:00:00.000Z',
      currentPeriodEnd: '2027-12-01T00:00:00.000Z',
      createdVia: 'seed',
      mode: 'test',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ];
  const summary = summarizeBillingRevenue({
    contracts: [contract('settled', 80), contract('active', 120)],
    subscriptions,
    ledger: [
      ledgerEntry('subscription', 490),
      ledgerEntry('addon', 299),
      ledgerEntry('settlement', 3680),
    ],
  });
  assert.equal(summary.activeSubscriptions, 2);
  assert.equal(summary.subscriptionRevenueUsd, 490);
  assert.equal(summary.addonRevenueUsd, 299);
  assert.equal(summary.settlementFeeRevenueUsd, 80);
  assert.equal(summary.totalPlatformRevenueUsd, 869);
  assert.equal(summary.mrrUsd, Math.round((490 + 1990 / 12) * 100) / 100);
});

test('billing invoice numbering handles empty inputs safely', () => {
  const summary = summarizeBillingRevenue({ contracts: [], subscriptions: [], ledger: [] });
  assert.equal(summary.totalPlatformRevenueUsd, 0);
  assert.equal(summary.mrrUsd, 0);
});
