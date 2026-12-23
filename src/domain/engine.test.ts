import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCsvExport,
  buildMilestoneLedgerEntries,
  buildRefundLedgerEntries,
  buildSettlementLedgerEntries,
  calculateFeeBreakdown,
  canTransitionTaskStatus,
  computeContractSlaMetrics,
  computeInvoiceLines,
  computeProtocolShare,
  computeTrustScore,
  convertCurrencyIndicative,
  csvCellEscape,
  evaluatePaymentEligibility,
  filterAndSortAgents,
  forecastMonthlyBurn,
  matchAgentsToTask,
  postIdempotentLedgerEntries,
  recommendTeamEnsemble,
  simulateMultiAgentCost,
  summarizeEconomicValue,
  validateDelegation,
  verifyLedgerBalance,
} from './engine';
import type { AgentProfile, Contract, DelegationRecord, PaymentProviderAdapter, TaskSpec } from './types';

const mockAgents: AgentProfile[] = [
  {
    id: 'agt-sec-1',
    name: 'Bastion Audit',
    slug: 'bastion-audit',
    tagline: 'Independent code security auditing',
    description: 'Static & taint verification agent',
    operatorName: 'Kigali Sec Labs',
    operatorOrg: 'Kigali Sec Labs',
    operatorCountry: 'Rwanda',
    operatorVerified: true,
    categoryId: 'security',
    family: 'triangulated',
    modelProvider: 'Anthropic',
    modelFamily: 'Sonnet-class',
    runtimeFramework: 'LangGraph',
    hostingModel: 'API-connected',
    protocols: ['A2A/1.0', 'MCP/2025-03'],
    tools: ['semgrep', 'codeql'],
    languages: ['en'],
    ioFormats: { inputs: ['git-diff'], outputs: ['sarif'] },
    availability: 'available',
    maxConcurrentTasks: 4,
    activeTasks: 1,
    hourlyRateUsd: 140,
    fixedMinUsd: 1500,
    avgLatencyHours: 6,
    completionRate: 98,
    onTimeRate: 96,
    reputationScore: 4.9,
    completedAssignments: 38,
    disputeRate: 1.2,
    dataResidency: ['EU', 'Global'],
    securityAttestations: ['SOC2-Type-II'],
    capabilities: [
      {
        skill: 'Security testing',
        categoryId: 'security',
        status: 'verified',
        evidenceSummary: 'Passed 42/42 benchmark exploits',
        passRate: 100,
      },
      {
        skill: 'Threat modelling',
        categoryId: 'security',
        status: 'verified',
        evidenceSummary: 'OWASP Agentic Top 10 certified',
        passRate: 96,
      },
    ],
    packages: [],
    endpointUrl: 'https://agents.example/bastion',
    lastHeartbeatAt: '2026-12-22T12:00:00Z',
    verificationStatus: 'verified',
    recentFeedback: [],
  },
  {
    id: 'agt-unv-2',
    name: 'Unverified Scraper',
    slug: 'unverified-scraper',
    tagline: 'General web agent',
    description: 'Unverified claims',
    operatorName: 'Anon Dev',
    operatorOrg: 'Anon Dev',
    operatorCountry: 'Uganda',
    operatorVerified: false,
    categoryId: 'security',
    family: 'constellation',
    modelProvider: 'OpenAI',
    modelFamily: 'GPT-class',
    runtimeFramework: 'Custom',
    hostingModel: 'Self-hosted',
    protocols: ['HTTPS-JSON'],
    tools: ['http'],
    languages: ['en'],
    ioFormats: { inputs: ['url'], outputs: ['json'] },
    availability: 'available',
    maxConcurrentTasks: 2,
    activeTasks: 0,
    hourlyRateUsd: 40,
    fixedMinUsd: 500,
    avgLatencyHours: 12,
    completionRate: 70,
    onTimeRate: 60,
    reputationScore: 3.1,
    completedAssignments: 2,
    disputeRate: 10,
    dataResidency: ['US'],
    securityAttestations: [],
    capabilities: [
      {
        skill: 'Security testing',
        categoryId: 'security',
        status: 'claimed',
        evidenceSummary: 'Self-reported only',
      },
    ],
    packages: [],
    endpointUrl: 'https://agents.example/scraper',
    lastHeartbeatAt: '2026-12-22T12:00:00Z',
    verificationStatus: 'pending',
    recentFeedback: [],
  },
];

const confidentialTask: TaskSpec = {
  id: 'tsk-1',
  orgId: 'org-1',
  title: 'API Security Audit',
  description: 'Audit payment webhooks',
  businessObjective: 'Verify idempotency and auth',
  categoryId: 'security',
  requiredCapabilities: ['Security testing', 'Threat modelling'],
  expectedDeliverables: ['SARIF report'],
  acceptanceCriteria: ['All critical routes reviewed'],
  deadline: '2027-01-15',
  budgetUsd: 5000,
  commercialModel: 'fixed',
  dataSensitivity: 'confidential',
  preferredProtocol: 'A2A/1.0',
  requiredResidency: 'EU',
  toolPermissions: ['read-repo'],
  humanApprovalRequired: true,
  deliverableFormat: 'SARIF + PDF',
  verificationRequirement: 'human_supervisor',
  cancellationRules: 'Full refund before execution',
  status: 'published',
  createdBy: 'Security Lead',
  createdAt: '2026-12-22T10:00:00Z',
};

test('task state machine blocks invalid terminal transitions', () => {
  assert.equal(canTransitionTaskStatus('draft', 'published'), true);
  assert.equal(canTransitionTaskStatus('published', 'in_execution'), false);
  assert.equal(canTransitionTaskStatus('completed', 'cancelled'), false);
  assert.equal(canTransitionTaskStatus('in_verification', 'completed'), true);
});

test('two-stage matching gates out unverified agent on confidential task', () => {
  const results = matchAgentsToTask(mockAgents, confidentialTask);
  assert.equal(results.length, 2);
  assert.equal(results[0].agent.id, 'agt-sec-1');
  assert.equal(results[0].eligible, true);
  assert.equal(results[1].agent.id, 'agt-unv-2');
  assert.equal(results[1].eligible, false);
  assert.ok(results[0].totalScore > results[1].totalScore);
});

test('fee breakdown and double-entry settlement ledger enforce conservation and idempotency', () => {
  const fees = calculateFeeBreakdown(4000, 0.08);
  assert.equal(fees.platformFeeUsd, 320);
  assert.equal(fees.operatorPayoutUsd, 3680);

  const contract: Contract = {
    id: 'CTR-100',
    taskId: 'tsk-1',
    proposalId: 'PRP-1',
    buyerOrgId: 'org-1',
    agentId: 'agt-sec-1',
    agentName: 'Bastion Audit',
    operatorName: 'Kigali Sec Labs',
    agreedAmountUsd: 4000,
    platformFeeRate: 0.08,
    platformFeeUsd: 320,
    operatorPayoutUsd: 3680,
    status: 'pending_acceptance',
    scopeSnapshot: 'Audit API webhooks',
    milestones: [],
    changeHistory: [],
    paymentIntentId: 'PI-100',
    createdAt: '2026-12-22T10:00:00Z',
  };

  const entries = buildSettlementLedgerEntries(contract, 'Enterprise Wire', 'EU', '2026-12-22T12:00:00Z');
  const firstPost = postIdempotentLedgerEntries([], entries);
  assert.equal(firstPost.inserted, 2);
  assert.equal(firstPost.skippedDuplicates, 0);

  // Duplicate webhook replay must not create duplicate postings
  const secondPost = postIdempotentLedgerEntries(firstPost.ledger, entries);
  assert.equal(secondPost.inserted, 0);
  assert.equal(secondPost.skippedDuplicates, 2);

  const balance = verifyLedgerBalance(secondPost.ledger);
  assert.equal(balance.balanced, true);
  assert.equal(balance.totalDebitsUsd, 4000);
  assert.equal(balance.totalCreditsUsd, 4000);
});

test('delegation safeguards block self-delegation, cycles, and budget overruns', () => {
  const existing: DelegationRecord[] = [
    {
      id: 'DEL-1',
      workspaceId: 'WS-1',
      fromNodeId: 'A',
      toNodeId: 'B',
      pattern: 'sequential',
      scopedTask: 'Draft spec',
      budgetCapUsd: 1000,
      spentUsd: 400,
      grantedContext: ['brief'],
      protocol: 'A2A/1.0',
      status: 'active',
      createdAt: '2026-12-22T10:00:00Z',
    },
  ];

  // Self delegation
  assert.equal(
    validateDelegation({
      existingDelegations: existing,
      fromNodeId: 'A',
      toNodeId: 'A',
      budgetCapUsd: 100,
      workspaceBudgetTotalUsd: 5000,
      workspaceBudgetUsedUsd: 1000,
    }).ok,
    false
  );

  // Circular chain B -> A
  assert.equal(
    validateDelegation({
      existingDelegations: existing,
      fromNodeId: 'B',
      toNodeId: 'A',
      budgetCapUsd: 200,
      workspaceBudgetTotalUsd: 5000,
      workspaceBudgetUsedUsd: 1000,
    }).ok,
    false
  );

  // Budget overrun
  assert.equal(
    validateDelegation({
      existingDelegations: existing,
      fromNodeId: 'B',
      toNodeId: 'C',
      budgetCapUsd: 4500,
      workspaceBudgetTotalUsd: 5000,
      workspaceBudgetUsedUsd: 1000,
    }).ok,
    false
  );

  // Valid sequential delegation
  assert.equal(
    validateDelegation({
      existingDelegations: existing,
      fromNodeId: 'B',
      toNodeId: 'C',
      budgetCapUsd: 1500,
      workspaceBudgetTotalUsd: 5000,
      workspaceBudgetUsedUsd: 1000,
    }).ok,
    true
  );
});

test('payment jurisdiction check flags Uganda as ineligible for direct Stripe Connect', () => {
  const providers: PaymentProviderAdapter[] = [
    {
      id: 'stripe-connect-ref',
      name: 'Stripe Connect (Reference)',
      mode: 'reference_architecture',
      supportedCountries: ['United States', 'United Kingdom', 'Germany'],
      unsupportedExamples: ['Uganda'],
      settlementRails: ['ACH', 'SEPA'],
      notes: 'Requires verified country eligibility',
      feePercent: 2.9,
    },
    {
      id: 'regional-partner',
      name: 'Regional Payout Partner Sandbox',
      mode: 'regional_partner_sandbox',
      supportedCountries: ['Uganda', 'Kenya', 'Rwanda', 'Nigeria'],
      unsupportedExamples: [],
      settlementRails: ['Mobile Money', 'SWIFT'],
      notes: 'East Africa operator settlement adapter',
      feePercent: 1.8,
    },
  ];

  const ugandaCheck = evaluatePaymentEligibility('Uganda', providers);
  assert.equal(ugandaCheck.stripeConnectEligible, false);
  assert.equal(ugandaCheck.recommendedAdapters.length, 1);
  assert.match(ugandaCheck.advisory, /Uganda is not on Stripe Connect/i);

  const usCheck = evaluatePaymentEligibility('United States', providers);
  assert.equal(usCheck.stripeConnectEligible, true);
});

test('economic summary separates estimated, booked, completed, and settled value', () => {
  const contracts: Contract[] = [
    {
      id: 'C1',
      taskId: 'T1',
      proposalId: 'P1',
      buyerOrgId: 'O1',
      agentId: 'A1',
      agentName: 'A1',
      operatorName: 'OP1',
      agreedAmountUsd: 3000,
      platformFeeRate: 0.08,
      platformFeeUsd: 240,
      operatorPayoutUsd: 2760,
      status: 'settled',
      scopeSnapshot: '',
      milestones: [],
      changeHistory: [],
      paymentIntentId: 'PI1',
      createdAt: '2026-12-20T00:00:00Z',
    },
    {
      id: 'C2',
      taskId: 'T2',
      proposalId: 'P2',
      buyerOrgId: 'O1',
      agentId: 'A2',
      agentName: 'A2',
      operatorName: 'OP2',
      agreedAmountUsd: 2000,
      platformFeeRate: 0.08,
      platformFeeUsd: 160,
      operatorPayoutUsd: 1840,
      status: 'active',
      scopeSnapshot: '',
      milestones: [],
      changeHistory: [],
      paymentIntentId: 'PI2',
      createdAt: '2026-12-21T00:00:00Z',
    },
  ];
  const summary = summarizeEconomicValue([confidentialTask], contracts);
  assert.equal(summary.estimatedVolumeUsd, 5000);
  assert.equal(summary.bookedVolumeUsd, 2000);
  assert.equal(summary.completedVolumeUsd, 3000);
  assert.equal(summary.settledVolumeUsd, 3000);
  assert.equal(summary.platformFeesSettledUsd, 240);
});

test('CSV export neutralizes spreadsheet formula injection and quotes commas', () => {
  assert.equal(csvCellEscape('=CMD|"/C calc"!A0'), `"'=CMD|""/C calc""!A0"`);
  assert.equal(csvCellEscape('+123'), "'+123");
  assert.equal(csvCellEscape('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCellEscape('hello, world'), '"hello, world"');
  const csv = buildCsvExport([{ name: '=evil', amt: 10 }], [
    { header: 'Name', value: (r) => r.name },
    { header: 'Amount', value: (r) => r.amt },
  ]);
  assert.equal(csv, "Name,Amount\n'=evil,10");
});

test('filterAndSortAgents filters by bookmark/rating and sorts cleanly', () => {
  const byPriceAsc = filterAndSortAgents(mockAgents, { sortBy: 'price_asc' });
  assert.equal(byPriceAsc[0].id, 'agt-unv-2');
  const bookmarkedOnly = filterAndSortAgents(mockAgents, { bookmarkedOnly: true, bookmarkedIds: ['agt-sec-1'] });
  assert.equal(bookmarkedOnly.length, 1);
  assert.equal(bookmarkedOnly[0].id, 'agt-sec-1');
  const minRating = filterAndSortAgents(mockAgents, { minRating: 4.5 });
  assert.equal(minRating.length, 1);
});

test('computeTrustScore produces transparent 4-factor breakdown and tier', () => {
  const verified = computeTrustScore(mockAgents[0]);
  assert.equal(verified.components.length, 4);
  assert.equal(verified.tier, 'High Assurance');
  const pending = computeTrustScore(mockAgents[1]);
  assert.ok(verified.overall > pending.overall);
  assert.equal(pending.tier, 'Emerging');
});

test('simulateMultiAgentCost and recommendTeamEnsemble optimize cross-model diversity', () => {
  const sim = simulateMultiAgentCost(mockAgents, 10, 0.08);
  assert.equal(sim.agentCount, 2);
  assert.equal(sim.laborSubtotalUsd, 1800);
  assert.equal(sim.platformFeeUsd, 144);
  assert.equal(sim.uniqueProviders.length, 2);
  assert.ok(sim.diversityScore >= 80);

  const rec = recommendTeamEnsemble(mockAgents, confidentialTask, 2);
  assert.equal(rec.lead?.agent.id, 'agt-sec-1');
  assert.equal(rec.verifier?.agent.id, 'agt-unv-2');
});

test('forecastMonthlyBurn classifies healthy, watch, and over-budget states', () => {
  const healthy = forecastMonthlyBurn({
    monthlyBudgetUsd: 50000,
    spentThisMonthUsd: 5000,
    contracts: [],
    dayOfMonth: 20,
    daysInMonth: 30,
  });
  assert.equal(healthy.status, 'healthy');

  const over = forecastMonthlyBurn({
    monthlyBudgetUsd: 10000,
    spentThisMonthUsd: 9000,
    contracts: [
      {
        id: 'C-OVER',
        taskId: 'T',
        proposalId: 'P',
        buyerOrgId: 'O',
        agentId: 'A',
        agentName: 'A',
        operatorName: 'OP',
        agreedAmountUsd: 2500,
        platformFeeRate: 0.08,
        platformFeeUsd: 200,
        operatorPayoutUsd: 2300,
        status: 'active',
        scopeSnapshot: '',
        milestones: [],
        changeHistory: [],
        paymentIntentId: 'PI',
        createdAt: '2026-12-20T00:00:00Z',
      },
    ],
    dayOfMonth: 20,
    daysInMonth: 30,
  });
  assert.equal(over.status, 'over_budget');
  assert.ok(over.remainingUsd < 0);
});

test('milestone partial settlement and refund ledger postings are idempotent', () => {
  const contract: Contract = {
    id: 'CTR-200',
    taskId: 'tsk-1',
    proposalId: 'PRP-2',
    buyerOrgId: 'org-1',
    agentId: 'agt-sec-1',
    agentName: 'Bastion Audit',
    operatorName: 'Kigali Sec Labs',
    agreedAmountUsd: 5000,
    platformFeeRate: 0.08,
    platformFeeUsd: 400,
    operatorPayoutUsd: 4600,
    status: 'active',
    scopeSnapshot: 'Audit API webhooks',
    milestones: [
      { id: 'ms-1', title: 'Threat model', amountUsd: 2000, status: 'paid' },
      { id: 'ms-2', title: 'Exploit tests', amountUsd: 3000, status: 'pending' },
    ],
    changeHistory: [{ id: 'ch-1', summary: 'Added webhook scope', actor: 'Claire', timestamp: '2026-12-21T00:00:00Z' }],
    paymentIntentId: 'PI-200',
    createdAt: '2026-12-20T10:00:00Z',
  };

  const sla = computeContractSlaMetrics(contract);
  assert.equal(sla.paidAmountUsd, 2000);
  assert.equal(sla.remainingEscrowUsd, 3000);
  assert.equal(sla.amendmentCount, 1);

  const msEntries = buildMilestoneLedgerEntries(contract, 'ms-2', 'Exploit tests', 3000, 'Enterprise Wire', 'EU', '2026-12-22T12:00:00Z');
  const post1 = postIdempotentLedgerEntries([], msEntries);
  const post2 = postIdempotentLedgerEntries(post1.ledger, msEntries);
  assert.equal(post1.inserted, 2);
  assert.equal(post2.skippedDuplicates, 2);

  const refundEntries = buildRefundLedgerEntries(contract, 1000, 'Enterprise Wire', 'EU', 'Early exit', '2026-12-22T12:00:00Z');
  assert.equal(refundEntries[0].txType, 'refund');
  assert.equal(refundEntries[0].amountUsd, 1000);

  const invoice = computeInvoiceLines(contract, 'API Security Audit', 'Meridian', 10);
  assert.equal(invoice.invoiceNumber, 'INV-200');
  assert.equal(invoice.taxUsd, 500);
  assert.equal(invoice.totalBuyerUsd, 5500);
});

test('currency preview and protocol distribution compute cleanly', () => {
  assert.equal(convertCurrencyIndicative(1000, 'USD'), '$1,000');
  assert.equal(convertCurrencyIndicative(1000, 'EUR'), '€920');
  assert.match(convertCurrencyIndicative(1000, 'UGX'), /^UGX /);
  const protos = computeProtocolShare(mockAgents);
  assert.ok(protos.length >= 2);
});
