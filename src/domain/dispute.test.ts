import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDisputeHoldLedgerEntries,
  buildDisputeResolutionLedgerEntries,
  postIdempotentLedgerEntries,
  verifyLedgerBalance,
} from './engine';
import type { Contract } from './types';

const baseContract: Contract = {
  id: 'CTR-DSP-1',
  taskId: 'tsk-1',
  proposalId: 'prp-1',
  buyerOrgId: 'org-meridian',
  agentId: 'agt-1',
  agentName: 'Bastion Audit',
  operatorName: 'Kigali Sec Labs',
  agreedAmountUsd: 5000,
  platformFeeRate: 0.08,
  platformFeeUsd: 400,
  operatorPayoutUsd: 4600,
  status: 'settled',
  scopeSnapshot: 'Security audit',
  milestones: [],
  changeHistory: [],
  paymentIntentId: 'PI-1',
  createdAt: '2026-12-23T00:00:00.000Z',
};

test('dispute hold moves funds from operator payable or authorized funds into escrow', () => {
  const settledHold = buildDisputeHoldLedgerEntries({
    contract: baseContract,
    disputeId: 'dsp-1',
    heldAmountUsd: 5000,
    fromSettledPayable: true,
    providerName: 'Enterprise Wire Invoice',
    jurisdiction: 'Rwanda',
    nowIso: '2026-12-23T01:00:00.000Z',
  });
  assert.equal(settledHold.length, 1);
  assert.equal(settledHold[0].txType, 'dispute_hold');
  assert.equal(settledHold[0].debitAccount, 'payable:operator:kigali_sec_labs');
  assert.equal(settledHold[0].creditAccount, 'liability:dispute_escrow:CTR-DSP-1');
  assert.equal(settledHold[0].idempotencyKey, 'dispute:dsp-1:hold:5000');

  const activeHold = buildDisputeHoldLedgerEntries({
    contract: { ...baseContract, status: 'active' },
    disputeId: 'dsp-2',
    heldAmountUsd: 2500,
    fromSettledPayable: false,
    providerName: 'Enterprise Wire Invoice',
    jurisdiction: 'Global',
    nowIso: '2026-12-23T01:00:00.000Z',
  });
  assert.equal(activeHold[0].debitAccount, 'liability:authorized_contract_funds');
  assert.equal(activeHold[0].amountUsd, 2500);
});

test('operator-favoured dispute resolution posts net release + fee from escrow', () => {
  const res = buildDisputeResolutionLedgerEntries({
    contract: baseContract,
    disputeId: 'dsp-1',
    heldAmountUsd: 5000,
    buyerSplitPercent: 0,
    providerName: 'Enterprise Wire Invoice',
    jurisdiction: 'Rwanda',
    nowIso: '2026-12-23T02:00:00.000Z',
  });
  assert.equal(res.buyerRefundUsd, 0);
  assert.equal(res.operatorReleaseUsd, 5000);
  assert.equal(res.platformFeeUsd, 400);
  assert.equal(res.operatorNetUsd, 4600);
  assert.equal(res.entries.length, 2);
  assert.deepEqual(
    res.entries.map((e) => e.txType).sort(),
    ['platform_fee', 'settlement']
  );
  for (const entry of res.entries) {
    assert.equal(entry.debitAccount, 'liability:dispute_escrow:CTR-DSP-1');
    assert.equal(entry.creditAccount.startsWith('payable:operator:') || entry.creditAccount === 'revenue:meshwork_platform_fees', true);
  }
  assert.equal(res.entries.reduce((sum, e) => sum + e.amountUsd, 0), 5000);
  assert.equal(verifyLedgerBalance(res.entries).balanced, true);
});

test('buyer-favoured and split dispute resolutions conserve total escrow and are idempotent', () => {
  const buyer = buildDisputeResolutionLedgerEntries({
    contract: baseContract,
    disputeId: 'dsp-3',
    heldAmountUsd: 5000,
    buyerSplitPercent: 100,
    providerName: 'Enterprise Wire Invoice',
    jurisdiction: 'Rwanda',
    nowIso: '2026-12-23T03:00:00.000Z',
  });
  assert.equal(buyer.buyerRefundUsd, 5000);
  assert.equal(buyer.operatorNetUsd, 0);
  assert.equal(buyer.entries.length, 1);
  assert.equal(buyer.entries[0].txType, 'refund');
  assert.equal(buyer.entries[0].creditAccount, 'asset:buyer_org:org-meridian');

  const split = buildDisputeResolutionLedgerEntries({
    contract: baseContract,
    disputeId: 'dsp-4',
    heldAmountUsd: 5000,
    buyerSplitPercent: 40,
    providerName: 'Enterprise Wire Invoice',
    jurisdiction: 'Rwanda',
    nowIso: '2026-12-23T04:00:00.000Z',
  });
  assert.equal(split.buyerRefundUsd, 2000);
  assert.equal(split.operatorReleaseUsd, 3000);
  assert.equal(split.platformFeeUsd, 240);
  assert.equal(split.operatorNetUsd, 2760);
  assert.equal(split.entries.length, 3);
  assert.equal(split.entries.reduce((sum, e) => sum + e.amountUsd, 0), 5000);
  assert.deepEqual(
    split.entries.map((e) => e.idempotencyKey).sort(),
    ['dispute:dsp-4:resolve:fee:240', 'dispute:dsp-4:resolve:refund:2000', 'dispute:dsp-4:resolve:release:2760']
  );

  const first = postIdempotentLedgerEntries([], split.entries);
  assert.equal(first.inserted, 3);
  const second = postIdempotentLedgerEntries(first.ledger, split.entries);
  assert.equal(second.inserted, 0);
  assert.equal(second.skippedDuplicates, 3);
});
