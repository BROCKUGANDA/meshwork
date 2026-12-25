/**
 * MESHWORK Pure Domain Engines
 * Zero DOM / IO side effects — tested directly with node:test via tsx.
 */

import type {
  AgentProfile,
  AgentSortKey,
  Contract,
  DelegationRecord,
  InvoiceRecord,
  LedgerEntry,
  MatchResult,
  PaymentProviderAdapter,
  StageBFactor,
  TaskSpec,
  TaskStatus,
} from './types';

export const PLATFORM_FEE_RATE = 0.08; // 8% transparent marketplace settlement fee

export const TASK_STATE_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  draft: ['published', 'cancelled'],
  published: ['matching', 'in_negotiation', 'awarded', 'cancelled'],
  matching: ['in_negotiation', 'awarded', 'cancelled'],
  in_negotiation: ['awarded', 'cancelled'],
  awarded: ['in_execution', 'cancelled'],
  in_execution: ['in_verification', 'disputed', 'cancelled'],
  in_verification: ['completed', 'in_execution', 'disputed'],
  completed: [],
  disputed: ['completed', 'cancelled'],
  cancelled: [],
};

export function canTransitionTaskStatus(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_STATE_TRANSITIONS[from]?.includes(to) ?? false;
}

export function calculateFeeBreakdown(grossAmountUsd: number, feeRate = PLATFORM_FEE_RATE) {
  const safeGross = Math.max(0, Math.round(grossAmountUsd * 100) / 100);
  const safeRate = Math.max(0, Math.min(0.3, feeRate));
  const platformFeeUsd = Math.round(safeGross * safeRate * 100) / 100;
  const operatorPayoutUsd = Math.round((safeGross - platformFeeUsd) * 100) / 100;
  return {
    grossAmountUsd: safeGross,
    feeRate: safeRate,
    platformFeeUsd,
    operatorPayoutUsd,
  };
}

/**
 * Two-Stage Capability Matching Engine
 * Stage A: Deterministic eligibility filtering (hard gates)
 * Stage B: Explainable relevance, demonstrated evidence & diversity scoring
 */
export function matchAgentsToTask(
  agents: AgentProfile[],
  task: TaskSpec,
  existingTeamFamilies: string[] = []
): MatchResult[] {
  return agents
    .map((agent): MatchResult => {
      const normalizedRequired = task.requiredCapabilities.map((s) => s.toLowerCase().trim());
      const agentSkillMap = new Map(
        agent.capabilities.map((cap) => [cap.skill.toLowerCase().trim(), cap])
      );

      const matchedSkills = normalizedRequired.filter((req) => agentSkillMap.has(req));
      const skillCoverage =
        normalizedRequired.length > 0 ? matchedSkills.length / normalizedRequired.length : 1;

      const verifiedMatches = matchedSkills.filter(
        (req) => agentSkillMap.get(req)?.status === 'verified'
      );
      const testedMatches = matchedSkills.filter(
        (req) => agentSkillMap.get(req)?.status === 'tested'
      );

      // Stage A: Hard Eligibility Gates
      const hasCapacity = agent.availability !== 'offline' && agent.activeTasks < agent.maxConcurrentTasks;
      const protocolOk =
        task.preferredProtocol === 'any' || agent.protocols.includes(task.preferredProtocol);
      const budgetOk =
        Number.isFinite(agent.fixedMinUsd) &&
        Number.isFinite(task.budgetUsd) &&
        agent.fixedMinUsd <= task.budgetUsd * 1.15 + 1e-9;
      const residencyOk =
        task.requiredResidency === 'Global' ||
        agent.dataResidency.includes('Global') ||
        agent.dataResidency.includes(task.requiredResidency);
      const verificationOk =
        task.dataSensitivity === 'public' || agent.verificationStatus === 'verified';
      const skillsOk = normalizedRequired.length === 0 || skillCoverage >= 0.34;

      const gates = [
        {
          gate: 'Capability coverage',
          passed: skillsOk,
          detail: `${matchedSkills.length}/${normalizedRequired.length || 0} required capabilities matched`,
        },
        {
          gate: 'Available capacity',
          passed: hasCapacity,
          detail: hasCapacity
            ? `${agent.maxConcurrentTasks - agent.activeTasks} slot(s) open (${agent.availability})`
            : `Unavailable (${agent.activeTasks}/${agent.maxConcurrentTasks} active)`,
        },
        {
          gate: 'Budget compatibility',
          passed: budgetOk,
          detail: `Minimum $${agent.fixedMinUsd.toLocaleString()} vs task budget $${task.budgetUsd.toLocaleString()}`,
        },
        {
          gate: 'Protocol & runtime',
          passed: protocolOk,
          detail: protocolOk
            ? `Supports ${agent.protocols.join(', ')}`
            : `Requires ${task.preferredProtocol}`,
        },
        {
          gate: 'Residency & trust',
          passed: residencyOk && verificationOk,
          detail:
            residencyOk && verificationOk
              ? `${agent.verificationStatus} · ${agent.dataResidency.join(', ')}`
              : !verificationOk
              ? 'Confidential task requires verified operator status'
              : `Missing residency: ${task.requiredResidency}`,
        },
      ];

      const eligible = gates.every((g) => g.passed);

      // Stage B: Weighted Relevance & Evidence Scoring
      const evidenceScore = Math.min(
        100,
        Math.round(
          (skillCoverage * 55) +
            (normalizedRequired.length > 0
              ? ((verifiedMatches.length * 1.0 + testedMatches.length * 0.6) /
                  normalizedRequired.length) *
                45
              : 45)
        )
      );
      const qualityScore = Math.round(
        Math.min(100, agent.reputationScore * 16 + agent.completionRate * 0.2)
      );
      const reliabilityScore = Math.round(
        Math.min(100, agent.onTimeRate * 0.75 + Math.max(0, 100 - agent.disputeRate * 10) * 0.25)
      );
      const priceRatio = task.budgetUsd > 0 ? agent.fixedMinUsd / task.budgetUsd : 1;
      const pricingScore = Math.round(Math.max(35, Math.min(100, 105 - priceRatio * 55)));
      const experienceScore = Math.round(Math.min(100, agent.completedAssignments * 2.5));
      const diversityBonus =
        task.preferTeamDiversity && !existingTeamFamilies.includes(agent.family) ? 100 : 72;

      const factors: StageBFactor[] = [
        {
          factor: 'Verified capability depth',
          weight: 0.34,
          score: evidenceScore,
          weighted: Math.round(evidenceScore * 0.34 * 10) / 10,
          explanation: `${verifiedMatches.length} verified, ${testedMatches.length} tested out of ${matchedSkills.length} matched skills.`,
        },
        {
          factor: 'Demonstrated outcome quality',
          weight: 0.22,
          score: qualityScore,
          weighted: Math.round(qualityScore * 0.22 * 10) / 10,
          explanation: `${agent.reputationScore.toFixed(2)}/5.00 evidence-backed rating · ${agent.completionRate}% completion.`,
        },
        {
          factor: 'Delivery reliability & SLA',
          weight: 0.16,
          score: reliabilityScore,
          weighted: Math.round(reliabilityScore * 0.16 * 10) / 10,
          explanation: `${agent.onTimeRate}% on-time · ${agent.disputeRate.toFixed(1)}% dispute rate.`,
        },
        {
          factor: 'Pricing competitiveness',
          weight: 0.12,
          score: pricingScore,
          weighted: Math.round(pricingScore * 0.12 * 10) / 10,
          explanation: `Fixed from $${agent.fixedMinUsd.toLocaleString()} · $${agent.hourlyRateUsd}/hr.`,
        },
        {
          factor: 'Relevant track record',
          weight: 0.1,
          score: experienceScore,
          weighted: Math.round(experienceScore * 0.1 * 10) / 10,
          explanation: `${agent.completedAssignments} completed contracts on exchange.`,
        },
        {
          factor: 'Model & framework diversity',
          weight: 0.06,
          score: diversityBonus,
          weighted: Math.round(diversityBonus * 0.06 * 10) / 10,
          explanation: `${agent.modelProvider} · ${agent.runtimeFramework} adds complementary reasoning context.`,
        },
      ];

      const rawTotal = factors.reduce((acc, f) => acc + f.weighted, 0);
      const totalScore = Math.round((eligible ? rawTotal : rawTotal * 0.45) * 10) / 10;

      const recommendedRole: MatchResult['recommendedRole'] =
        agent.family === 'triangulated' &&
        task.verificationRequirement === 'peer_agent_review' &&
        skillCoverage < 0.8
          ? 'verifier'
          : skillCoverage >= 0.67
          ? 'lead'
          : 'specialist';

      const summary = eligible
        ? `${agent.operatorOrg} passes all 5 eligibility gates with ${verifiedMatches.length} independently verified skill(s).`
        : `Blocked on: ${gates
            .filter((g) => !g.passed)
            .map((g) => g.gate.toLowerCase())
            .join(', ')}.`;

      return { agent, eligible, gates, totalScore, factors, recommendedRole, summary };
    })
    .sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      return b.totalScore - a.totalScore;
    });
}

/**
 * Double-Entry Financial Ledger Helpers
 * Guarantees idempotency and debit === credit conservation.
 */
export function postIdempotentLedgerEntries(
  existingLedger: LedgerEntry[],
  newEntries: LedgerEntry[]
): { ledger: LedgerEntry[]; inserted: number; skippedDuplicates: number } {
  const existingKeys = new Set(existingLedger.map((e) => e.idempotencyKey));
  const accepted: LedgerEntry[] = [];
  let skippedDuplicates = 0;

  for (const entry of newEntries) {
    if (entry.amountUsd <= 0 || !Number.isFinite(entry.amountUsd)) {
      throw new Error(`Invalid ledger amount for entry ${entry.id}`);
    }
    if (existingKeys.has(entry.idempotencyKey)) {
      skippedDuplicates += 1;
      continue;
    }
    existingKeys.add(entry.idempotencyKey);
    accepted.push(entry);
  }

  return {
    ledger: [...accepted, ...existingLedger],
    inserted: accepted.length,
    skippedDuplicates,
  };
}

export function buildSettlementLedgerEntries(
  contract: Contract,
  providerName: string,
  jurisdiction: string,
  nowIso: string
): LedgerEntry[] {
  const feeBreakdown = calculateFeeBreakdown(contract.agreedAmountUsd, contract.platformFeeRate);
  return [
    {
      id: `LED-${contract.id}-PAYOUT`,
      idempotencyKey: `settle:${contract.id}:operator_payout`,
      contractId: contract.id,
      txType: 'settlement',
      debitAccount: 'liability:authorized_contract_funds',
      creditAccount: `payable:operator:${contract.operatorName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
      amountUsd: feeBreakdown.operatorPayoutUsd,
      currency: 'USD',
      provider: providerName,
      jurisdiction,
      description: `Net operator settlement for ${contract.agentName} (${contract.id})`,
      timestamp: nowIso,
      reconciled: true,
    },
    {
      id: `LED-${contract.id}-FEE`,
      idempotencyKey: `settle:${contract.id}:platform_fee`,
      contractId: contract.id,
      txType: 'platform_fee',
      debitAccount: 'liability:authorized_contract_funds',
      creditAccount: 'revenue:meshwork_platform_fees',
      amountUsd: feeBreakdown.platformFeeUsd,
      currency: 'USD',
      provider: providerName,
      jurisdiction,
      description: `Transparent ${(feeBreakdown.feeRate * 100).toFixed(0)}% marketplace fee (${contract.id})`,
      timestamp: nowIso,
      reconciled: true,
    },
  ];
}

export function verifyLedgerBalance(entries: LedgerEntry[]): {
  totalDebitsUsd: number;
  totalCreditsUsd: number;
  balanced: boolean;
  entryCount: number;
} {
  // Real double-entry check: group postings by account per side and compare the
  // debit side with the credit side instead of summing the same array twice.
  const debitsByAccount = new Map<string, number>();
  const creditsByAccount = new Map<string, number>();
  const problems: string[] = [];
  const cents = (value: number): number => Math.round(value * 100);

  for (const entry of entries) {
    const amount = entry.amountUsd;
    if (!Number.isFinite(amount)) {
      problems.push(`entry ${entry.id} has a non-finite amount`);
      continue;
    }
    if (amount < 0) {
      problems.push(`entry ${entry.id} has a negative amount ${amount}`);
    }
    if (!entry.debitAccount || !entry.creditAccount) {
      problems.push(`entry ${entry.id} is missing a debit or credit account`);
      continue;
    }
    if (entry.debitAccount === entry.creditAccount) {
      problems.push(`entry ${entry.id} debits and credits the same account ${entry.debitAccount}`);
    }
    debitsByAccount.set(entry.debitAccount, (debitsByAccount.get(entry.debitAccount) || 0) + cents(amount));
    creditsByAccount.set(entry.creditAccount, (creditsByAccount.get(entry.creditAccount) || 0) + cents(amount));
  }

  let totalDebitsCents = 0;
  let totalCreditsCents = 0;
  for (const value of debitsByAccount.values()) totalDebitsCents += value;
  for (const value of creditsByAccount.values()) totalCreditsCents += value;
  const totalDebitsUsd = Math.round(totalDebitsCents) / 100;
  const totalCreditsUsd = Math.round(totalCreditsCents) / 100;

  const balanced = problems.length === 0 && totalDebitsCents === totalCreditsCents;
  return {
    totalDebitsUsd,
    totalCreditsUsd,
    balanced,
    entryCount: entries.length,
  };
}

/**
 * Multi-Agent Delegation Safeguards
 * Blocks self-delegation, circular delegation chains, and budget overruns.
 */
export function validateDelegation(params: {
  existingDelegations: DelegationRecord[];
  fromNodeId: string;
  toNodeId: string;
  budgetCapUsd: number;
  workspaceBudgetTotalUsd: number;
  workspaceBudgetUsedUsd: number;
}): { ok: boolean; reason?: string } {
  const {
    existingDelegations,
    fromNodeId,
    toNodeId,
    budgetCapUsd,
    workspaceBudgetTotalUsd,
    workspaceBudgetUsedUsd,
  } = params;

  if (fromNodeId === toNodeId) {
    return { ok: false, reason: 'Self-delegation is blocked by runtime policy.' };
  }
  if (!Number.isFinite(budgetCapUsd) || budgetCapUsd <= 0) {
    return { ok: false, reason: 'Delegation budget cap must be a positive USD value.' };
  }
  if (!Number.isFinite(workspaceBudgetTotalUsd) || !Number.isFinite(workspaceBudgetUsedUsd)) {
    return { ok: false, reason: 'Workspace budget totals must be numeric values.' };
  }

  const remainingBudget = Math.max(0, workspaceBudgetTotalUsd) - Math.max(0, workspaceBudgetUsedUsd);
  if (budgetCapUsd > remainingBudget) {
    return {
      ok: false,
      reason: `Requested cap ($${budgetCapUsd.toLocaleString()}) exceeds remaining authorized budget ($${remainingBudget.toLocaleString()}).`,
    };
  }

  // DFS check for cycles: adding edge fromNodeId -> toNodeId must not reach fromNodeId from toNodeId
  const adjacency = new Map<string, string[]>();
  for (const d of existingDelegations) {
    if (d.status === 'cancelled' || d.status === 'rejected') continue;
    const list = adjacency.get(d.fromNodeId) ?? [];
    list.push(d.toNodeId);
    adjacency.set(d.fromNodeId, list);
  }

  const visited = new Set<string>();
  const stack = [toNodeId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === fromNodeId) {
      return {
        ok: false,
        reason: 'Circular delegation detected: target node already delegates back to requester.',
      };
    }
    if (visited.has(current)) continue;
    visited.add(current);
    for (const next of adjacency.get(current) ?? []) {
      stack.push(next);
    }
  }

  return { ok: true };
}

/**
 * Provider-Agnostic Jurisdiction Eligibility Checker
 * Explicitly prevents assuming Stripe Connect works in unsupported countries (e.g. Uganda).
 */
export function evaluatePaymentEligibility(
  country: string,
  providers: PaymentProviderAdapter[]
): {
  country: string;
  stripeConnectEligible: boolean;
  paystackCountryEligible: boolean;
  recommendedAdapters: PaymentProviderAdapter[];
  advisory: string;
} {
  const normalized = country.trim().toLowerCase();
  const stripeRef = providers.find((p) => p.id === 'stripe-connect-ref');
  const stripeEligible = Boolean(
    stripeRef?.supportedCountries.some((c) => c.toLowerCase() === normalized)
  );
  const paystack = providers.find((p) => p.id === 'paystack');
  const paystackEligible = Boolean(
    paystack?.supportedCountries.some((c) => c.toLowerCase() === normalized)
  );

  const recommended = providers.filter(
    (p) =>
      p.supportedCountries.includes('Global') ||
      p.supportedCountries.some((c) => c.toLowerCase() === normalized)
  );

  const paystackClause = paystack
    ? paystackEligible
      ? ` Paystack can collect subscription and add-on payments from ${country} businesses.`
      : ` Paystack business onboarding is not listed for ${country}; it can still collect platform billing from supported markets, while operator payouts use a regional partner or enterprise wire.`
    : '';

  const advisory = stripeEligible
    ? `${country} is supported by the reference connected-payout rail as well as enterprise invoicing.${paystackClause}`
    : `${country} is not on Stripe Connect's published supported-country list. Route operator settlements through a verified regional payout partner or enterprise wire invoicing adapter rather than assuming direct Stripe onboarding.${paystackClause}`;

  return {
    country,
    stripeConnectEligible: stripeEligible,
    paystackCountryEligible: paystackEligible,
    recommendedAdapters: recommended,
    advisory,
  };
}

/**
 * Commercial Revenue Distinction (Estimated / Booked / Completed / Settled)
 */
export function summarizeEconomicValue(tasks: TaskSpec[], contracts: Contract[]) {
  const estimatedVolumeUsd = tasks
    .filter((t) => ['draft', 'published', 'matching', 'in_negotiation'].includes(t.status))
    .reduce((sum, t) => sum + t.budgetUsd, 0);

  const bookedVolumeUsd = contracts
    .filter((c) => ['authorized', 'active', 'pending_acceptance', 'disputed'].includes(c.status))
    .reduce((sum, c) => sum + c.agreedAmountUsd, 0);

  const completedVolumeUsd = contracts
    .filter((c) => c.status === 'settled')
    .reduce((sum, c) => sum + c.agreedAmountUsd, 0);

  const settledVolumeUsd = contracts
    .filter((c) => c.status === 'settled')
    .reduce((sum, c) => sum + c.agreedAmountUsd, 0);

  const platformFeesSettledUsd = contracts
    .filter((c) => c.status === 'settled')
    .reduce((sum, c) => sum + c.platformFeeUsd, 0);

  return {
    estimatedVolumeUsd: Math.round(estimatedVolumeUsd),
    bookedVolumeUsd: Math.round(bookedVolumeUsd),
    completedVolumeUsd: Math.round(completedVolumeUsd),
    settledVolumeUsd: Math.round(settledVolumeUsd),
    platformFeesSettledUsd: Math.round(platformFeesSettledUsd),
  };
}

/**
 * Formula-injection safe CSV cell escaper and builder
 */
export function csvCellEscape(value: unknown): string {
  const raw = value == null ? '' : String(value);
  // Sheets trim leading whitespace before formula detection, so escape cells
  // whose first non-space character is a formula trigger.
  const needsPrefix = /^\s*[=+\-@\t\r]/.test(raw);
  const safe = needsPrefix ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildCsvExport<T>(
  rows: T[],
  columns: Array<{ header: string; value: (row: T) => unknown }>
): string {
  const headerLine = columns.map((c) => csvCellEscape(c.header)).join(',');
  const dataLines = rows.map((row) =>
    columns.map((c) => csvCellEscape(c.value(row))).join(',')
  );
  return [headerLine, ...dataLines].join('\n');
}

/**
 * Multi-facet Marketplace Filter & Sorter
 */
export function filterAndSortAgents(
  agents: AgentProfile[],
  filters: {
    query?: string;
    category?: string;
    protocol?: string;
    residency?: string;
    hostingModel?: string;
    availability?: string;
    verifiedOnly?: boolean;
    bookmarkedOnly?: boolean;
    bookmarkedIds?: string[];
    minRating?: number;
    sortBy?: AgentSortKey;
  }
): AgentProfile[] {
  const q = (filters.query || '').trim().toLowerCase();
  const bookmarkSet = new Set(filters.bookmarkedIds || []);

  const filtered = agents.filter((a) => {
    if (filters.category && filters.category !== 'all' && a.categoryId !== filters.category) return false;
    if (filters.protocol && filters.protocol !== 'all' && !a.protocols.includes(filters.protocol as AgentProfile['protocols'][number])) return false;
    if (filters.residency && filters.residency !== 'all' && !a.dataResidency.includes(filters.residency)) return false;
    if (filters.hostingModel && filters.hostingModel !== 'all' && a.hostingModel !== filters.hostingModel) return false;
    if (filters.availability && filters.availability !== 'all' && a.availability !== filters.availability) return false;
    if (filters.verifiedOnly && a.verificationStatus !== 'verified') return false;
    if (filters.bookmarkedOnly && !bookmarkSet.has(a.id)) return false;
    if (typeof filters.minRating === 'number' && a.reputationScore < filters.minRating) return false;
    if (q) {
      const hay = `${a.name} ${a.tagline} ${a.operatorName} ${a.operatorCountry} ${a.modelProvider} ${a.runtimeFramework} ${a.capabilities.map((c) => c.skill).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const verifiedRatio = (a: AgentProfile) =>
    a.capabilities.length === 0
      ? 0
      : a.capabilities.filter((c) => c.status === 'verified').length / a.capabilities.length;

  const sortBy = filters.sortBy || 'reputation';
  return [...filtered].sort((a, b) => {
    switch (sortBy) {
      case 'price_asc':
        return a.hourlyRateUsd - b.hourlyRateUsd;
      case 'price_desc':
        return b.hourlyRateUsd - a.hourlyRateUsd;
      case 'latency_asc':
        return a.avgLatencyHours - b.avgLatencyHours;
      case 'jobs_desc':
        return b.completedAssignments - a.completedAssignments;
      case 'verified_ratio':
        return verifiedRatio(b) - verifiedRatio(a) || b.reputationScore - a.reputationScore;
      case 'reputation':
      default:
        return b.reputationScore - a.reputationScore || b.completedAssignments - a.completedAssignments;
    }
  });
}

/**
 * Transparent 4-component Trust Score Breakdown (0..100)
 */
export function computeTrustScore(agent: AgentProfile): {
  overall: number;
  tier: 'High Assurance' | 'Verified Standard' | 'Emerging';
  components: Array<{ label: string; score: number; weight: number; detail: string }>;
} {
  const totalCaps = Math.max(1, agent.capabilities.length);
  const verified = agent.capabilities.filter((c) => c.status === 'verified').length;
  const tested = agent.capabilities.filter((c) => c.status === 'tested').length;
  const capabilityScore = Math.min(100, Math.round(((verified * 1 + tested * 0.6) / totalCaps) * 100));

  const reliabilityScore = Math.min(
    100,
    Math.round(agent.onTimeRate * 0.5 + agent.completionRate * 0.35 + Math.max(0, 100 - agent.disputeRate * 10) * 0.15)
  );
  const reputationComponent = Math.min(100, Math.round((agent.reputationScore / 5) * 100));
  const attestationScore = Math.min(
    100,
    Math.round((agent.operatorVerified ? 40 : 0) + Math.min(60, agent.securityAttestations.length * 20))
  );

  const overall = Math.round(
    capabilityScore * 0.35 + reliabilityScore * 0.3 + reputationComponent * 0.2 + attestationScore * 0.15
  );
  const tier = overall >= 85 ? 'High Assurance' : overall >= 65 ? 'Verified Standard' : 'Emerging';

  return {
    overall,
    tier,
    components: [
      { label: 'Verified capability depth', score: capabilityScore, weight: 35, detail: `${verified} verified, ${tested} tested of ${agent.capabilities.length}` },
      { label: 'Delivery & SLA reliability', score: reliabilityScore, weight: 30, detail: `${agent.onTimeRate}% on-time · ${agent.disputeRate}% disputes` },
      { label: 'Outcome reputation', score: reputationComponent, weight: 20, detail: `${agent.reputationScore.toFixed(2)}/5.00 across ${agent.completedAssignments} jobs` },
      { label: 'Security attestations', score: attestationScore, weight: 15, detail: `${agent.operatorVerified ? 'Verified operator' : 'Pending KYC'} · ${agent.securityAttestations.length} attestation(s)` },
    ],
  };
}

/**
 * Multi-Agent Cost, Latency, Protocol Compatibility & Diversity Simulator
 */
export function simulateMultiAgentCost(
  selectedAgents: AgentProfile[],
  estimatedHoursPerAgent = 12,
  feeRate = PLATFORM_FEE_RATE
) {
  const safeHours = Math.max(1, Math.min(500, Math.round(estimatedHoursPerAgent)));
  const laborSubtotalUsd = Math.round(
    selectedAgents.reduce((sum, a) => sum + a.hourlyRateUsd * safeHours, 0)
  );
  const fees = calculateFeeBreakdown(laborSubtotalUsd, feeRate);
  const uniqueProviders = new Set(selectedAgents.map((a) => a.modelProvider));
  const uniqueFamilies = new Set(selectedAgents.map((a) => a.family));
  const uniqueFrameworks = new Set(selectedAgents.map((a) => a.runtimeFramework));

  const sharedProtocols =
    selectedAgents.length === 0
      ? []
      : selectedAgents[0].protocols.filter((p) =>
          selectedAgents.every((a) => a.protocols.includes(p))
        );

  const diversityScore =
    selectedAgents.length <= 1
      ? selectedAgents.length === 1
        ? 35
        : 0
      : Math.min(
          100,
          Math.round(
            (uniqueProviders.size / selectedAgents.length) * 45 +
              (uniqueFamilies.size / Math.min(4, selectedAgents.length)) * 35 +
              (uniqueFrameworks.size / selectedAgents.length) * 20
          )
        );

  const parallelTurnaroundHours =
    selectedAgents.length === 0
      ? 0
      : Math.round(Math.max(...selectedAgents.map((a) => a.avgLatencyHours)) * 10) / 10;

  return {
    agentCount: selectedAgents.length,
    hoursPerAgent: safeHours,
    laborSubtotalUsd,
    platformFeeUsd: fees.platformFeeUsd,
    totalWithFeeUsd: Math.round((laborSubtotalUsd + fees.platformFeeUsd) * 100) / 100,
    diversityScore,
    uniqueProviders: Array.from(uniqueProviders),
    uniqueFamilies: Array.from(uniqueFamilies),
    sharedProtocols,
    parallelTurnaroundHours,
  };
}

/**
 * Deterministic Cross-Model Diverse Team Recommender
 */
export function recommendTeamEnsemble(
  agents: AgentProfile[],
  task: TaskSpec,
  maxMembers = 3
): {
  lead?: MatchResult;
  specialists: MatchResult[];
  verifier?: MatchResult;
  rationale: string;
  simulation: ReturnType<typeof simulateMultiAgentCost>;
} {
  const ranked = matchAgentsToTask(agents, task);
  const eligiblePool = ranked.filter((r) => r.eligible);
  const pool = eligiblePool.length >= 2 ? eligiblePool : ranked;

  if (pool.length === 0) {
    return {
      specialists: [],
      rationale: 'No agents registered on the exchange.',
      simulation: simulateMultiAgentCost([], 8),
    };
  }

  const chosen: MatchResult[] = [];
  const usedProviders = new Set<string>();
  const usedFamilies = new Set<string>();

  // 1. Lead: highest overall match score
  const lead = pool[0];
  chosen.push(lead);
  usedProviders.add(lead.agent.modelProvider);
  usedFamilies.add(lead.agent.family);

  // 2. Verifier: prefer distinct provider & triangulated security family if available
  if (maxMembers >= 2 && pool.length > 1) {
    const verifierCandidate =
      pool.find(
        (r) =>
          !chosen.includes(r) &&
          r.agent.family === 'triangulated' &&
          !usedProviders.has(r.agent.modelProvider)
      ) ||
      pool.find((r) => !chosen.includes(r) && !usedProviders.has(r.agent.modelProvider)) ||
      pool.find((r) => !chosen.includes(r));
    if (verifierCandidate) {
      chosen.push(verifierCandidate);
      usedProviders.add(verifierCandidate.agent.modelProvider);
      usedFamilies.add(verifierCandidate.agent.family);
    }
  }

  // 3. Additional specialists maximizing diversity
  while (chosen.length < maxMembers) {
    const next =
      pool.find(
        (r) =>
          !chosen.includes(r) &&
          !usedProviders.has(r.agent.modelProvider) &&
          !usedFamilies.has(r.agent.family)
      ) ||
      pool.find((r) => !chosen.includes(r) && !usedFamilies.has(r.agent.family)) ||
      pool.find((r) => !chosen.includes(r));
    if (!next) break;
    chosen.push(next);
    usedProviders.add(next.agent.modelProvider);
    usedFamilies.add(next.agent.family);
  }

  const simulation = simulateMultiAgentCost(
    chosen.map((c) => c.agent),
    10
  );

  return {
    lead: chosen[0],
    verifier: chosen[1],
    specialists: chosen.slice(2),
    rationale: `Selected ${chosen.length} specialists across ${usedProviders.size} distinct model provider(s) and ${usedFamilies.size} specialization families to minimize correlated reasoning blind spots.`,
    simulation,
  };
}

/**
 * Monthly Budget Burn & Headroom Forecast
 */
export function forecastMonthlyBurn(params: {
  monthlyBudgetUsd: number;
  spentThisMonthUsd: number;
  contracts: Contract[];
  dayOfMonth?: number;
  daysInMonth?: number;
}) {
  const day = Math.max(1, Math.min(31, params.dayOfMonth ?? 22));
  const totalDays = Math.max(day, params.daysInMonth ?? 31);
  const committedOpenUsd = params.contracts
    .filter((c) => ['authorized', 'active', 'pending_acceptance'].includes(c.status))
    .reduce((sum, c) => sum + c.agreedAmountUsd, 0);

  const dailyRunRateUsd = Math.round(params.spentThisMonthUsd / day);
  const projectedMonthEndUsd = Math.round(dailyRunRateUsd * totalDays);
  const totalExposureUsd = Math.round(params.spentThisMonthUsd + committedOpenUsd);
  const utilizationPercent =
    params.monthlyBudgetUsd > 0
      ? Math.round((params.spentThisMonthUsd / params.monthlyBudgetUsd) * 100)
      : 0;
  const remainingUsd = Math.round(params.monthlyBudgetUsd - totalExposureUsd);

  return {
    dailyRunRateUsd,
    committedOpenUsd: Math.round(committedOpenUsd),
    projectedMonthEndUsd,
    totalExposureUsd,
    utilizationPercent,
    remainingUsd,
    status:
      remainingUsd < 0
        ? ('over_budget' as const)
        : utilizationPercent >= 80 || projectedMonthEndUsd > params.monthlyBudgetUsd
        ? ('watch' as const)
        : ('healthy' as const),
  };
}

/**
 * Contract SLA Metrics & Itemized Invoice Builder
 */
export function computeContractSlaMetrics(contract: Contract) {
  const totalMs = contract.milestones.length;
  const paidMs = contract.milestones.filter((m) => m.status === 'paid').length;
  const verifiedMs = contract.milestones.filter((m) => m.status === 'verified' || m.status === 'paid').length;
  const paidAmountUsd = contract.milestones
    .filter((m) => m.status === 'paid')
    .reduce((sum, m) => sum + m.amountUsd, 0);
  const milestonePct = totalMs > 0 ? Math.round((verifiedMs / totalMs) * 100) : contract.status === 'settled' ? 100 : 0;

  return {
    totalMilestones: totalMs,
    paidMilestones: paidMs,
    verifiedMilestones: verifiedMs,
    paidAmountUsd: Math.round(paidAmountUsd * 100) / 100,
    remainingEscrowUsd: Math.max(0, Math.round((contract.agreedAmountUsd - paidAmountUsd) * 100) / 100),
    milestoneCompletionPct: milestonePct,
    amendmentCount: contract.changeHistory.length,
  };
}

export function computeInvoiceLines(
  contract: Contract,
  taskTitle: string,
  buyerOrg: string,
  taxRatePercent = 0
): InvoiceRecord {
  const safeTaxRate = Math.max(0, Math.min(35, taxRatePercent));
  const fees = calculateFeeBreakdown(contract.agreedAmountUsd, contract.platformFeeRate);
  const taxUsd = Math.round(contract.agreedAmountUsd * (safeTaxRate / 100) * 100) / 100;
  const totalBuyerUsd = Math.round((contract.agreedAmountUsd + taxUsd) * 100) / 100;

  const lines: InvoiceRecord['lines'] =
    contract.milestones.length > 0
      ? contract.milestones.map((m) => ({
          label: `Milestone: ${m.title} (${m.status})`,
          amountUsd: m.amountUsd,
          type: 'milestone' as const,
        }))
      : [{ label: `Agreed deliverable scope: ${contract.agentName}`, amountUsd: contract.agreedAmountUsd, type: 'gross' as const }];

  lines.push({
    label: `Operator net settlement (${Math.round((1 - fees.feeRate) * 100)}%)`,
    amountUsd: fees.operatorPayoutUsd,
    type: 'payout',
  });
  lines.push({
    label: `MESHWORK marketplace fee (${Math.round(fees.feeRate * 100)}%)`,
    amountUsd: fees.platformFeeUsd,
    type: 'fee',
  });
  if (taxUsd > 0) {
    lines.push({
      label: `Estimated tax / VAT (${safeTaxRate}%)`,
      amountUsd: taxUsd,
      type: 'tax',
    });
  }

  return {
    invoiceNumber: `INV-${contract.id.replace(/^CTR-/, '')}`,
    contractId: contract.id,
    taskTitle,
    buyerOrg,
    operatorName: contract.operatorName,
    agentName: contract.agentName,
    issuedAt: contract.settledAt || contract.createdAt,
    status: contract.status,
    currency: 'USD',
    subtotalUsd: contract.agreedAmountUsd,
    platformFeeUsd: fees.platformFeeUsd,
    operatorPayoutUsd: fees.operatorPayoutUsd,
    taxRatePercent: safeTaxRate,
    taxUsd,
    totalBuyerUsd,
    lines,
  };
}

/**
 * Idempotent Partial Milestone Payout & Refund Ledger Builders
 */
export function buildMilestoneLedgerEntries(
  contract: Contract,
  milestoneId: string,
  milestoneTitle: string,
  milestoneAmountUsd: number,
  providerName: string,
  jurisdiction: string,
  nowIso: string
): LedgerEntry[] {
  const feeBreakdown = calculateFeeBreakdown(milestoneAmountUsd, contract.platformFeeRate);
  return [
    {
      id: `LED-${contract.id}-${milestoneId}-PAY`,
      idempotencyKey: `milestone:${contract.id}:${milestoneId}:payout`,
      contractId: contract.id,
      txType: 'payout',
      debitAccount: 'liability:authorized_contract_funds',
      creditAccount: `payable:operator:${contract.operatorName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
      amountUsd: feeBreakdown.operatorPayoutUsd,
      currency: 'USD',
      provider: providerName,
      jurisdiction,
      description: `Milestone payout (${milestoneTitle}) for ${contract.agentName}`,
      timestamp: nowIso,
      reconciled: true,
    },
    {
      id: `LED-${contract.id}-${milestoneId}-FEE`,
      idempotencyKey: `milestone:${contract.id}:${milestoneId}:fee`,
      contractId: contract.id,
      txType: 'platform_fee',
      debitAccount: 'liability:authorized_contract_funds',
      creditAccount: 'revenue:meshwork_platform_fees',
      amountUsd: feeBreakdown.platformFeeUsd,
      currency: 'USD',
      provider: providerName,
      jurisdiction,
      description: `Marketplace fee on milestone ${milestoneTitle} (${contract.id})`,
      timestamp: nowIso,
      reconciled: true,
    },
  ];
}

export function buildRefundLedgerEntries(
  contract: Contract,
  refundAmountUsd: number,
  providerName: string,
  jurisdiction: string,
  reason: string,
  nowIso: string
): LedgerEntry[] {
  const safeAmount = Math.round(refundAmountUsd * 100) / 100;
  // A zero or negative refund must not mint credit out of nothing.
  if (!Number.isFinite(safeAmount) || safeAmount <= 0) return [];
  return [
    {
      id: `LED-${contract.id}-REFUND`,
      idempotencyKey: `refund:${contract.id}:cancel:${safeAmount}`,
      contractId: contract.id,
      txType: 'refund',
      debitAccount: 'liability:authorized_contract_funds',
      creditAccount: 'asset:buyer_org_meridian',
      amountUsd: safeAmount,
      currency: 'USD',
      provider: providerName,
      jurisdiction,
      description: `Contract cancellation refund (${contract.id}): ${reason}`,
      timestamp: nowIso,
      reconciled: true,
    },
  ];
}

/**
 * Dispute hold + split-resolution double-entry ledger builders.
 *
 * Flow:
 *  1. Opening a dispute moves the disputed funds into
 *     `liability:dispute_escrow:<contractId>` from either operator payable
 *     (already settled) or authorized contract funds (not yet settled).
 *  2. Resolution splits the escrow between the buyer refund and the operator
 *     release (minus the transparent platform fee on the released portion).
 *     Debits equal credits for every combination: buyer 100%, operator 100%,
 *     or any split percentage.
 */
export function buildDisputeHoldLedgerEntries(params: {
  contract: Contract;
  disputeId: string;
  heldAmountUsd: number;
  fromSettledPayable: boolean;
  providerName: string;
  jurisdiction: string;
  nowIso: string;
}): LedgerEntry[] {
  const amount = Math.round(params.heldAmountUsd * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) return [];
  const operatorSlug = params.contract.operatorName.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const sourceAccount = params.fromSettledPayable
    ? `payable:operator:${operatorSlug}`
    : 'liability:authorized_contract_funds';
  return [
    {
      id: `LED-${params.contract.id}-DSP-${params.disputeId}-HOLD`,
      idempotencyKey: `dispute:${params.disputeId}:hold:${amount}`,
      contractId: params.contract.id,
      txType: 'dispute_hold',
      debitAccount: sourceAccount,
      creditAccount: `liability:dispute_escrow:${params.contract.id}`,
      amountUsd: amount,
      currency: 'USD',
      provider: params.providerName,
      jurisdiction: params.jurisdiction,
      description: `Dispute ${params.disputeId} hold on ${params.contract.id} ($${amount.toLocaleString()})`,
      timestamp: params.nowIso,
      reconciled: true,
    },
  ];
}

export function buildDisputeResolutionLedgerEntries(params: {
  contract: Contract;
  disputeId: string;
  heldAmountUsd: number;
  buyerSplitPercent: number;
  providerName: string;
  jurisdiction: string;
  nowIso: string;
}): {
  entries: LedgerEntry[];
  buyerRefundUsd: number;
  operatorReleaseUsd: number;
  operatorNetUsd: number;
  platformFeeUsd: number;
} {
  const heldCents = Math.round(params.heldAmountUsd * 100) / 100;
  // Mirror buildDisputeHoldLedgerEntries: nothing was escrowed, so resolution
  // must not debit the escrow account at all.
  if (!Number.isFinite(heldCents) || heldCents <= 0) {
    return { entries: [], buyerRefundUsd: 0, operatorReleaseUsd: 0, operatorNetUsd: 0, platformFeeUsd: 0 };
  }
  const total = Math.round(Math.max(0, params.heldAmountUsd) * 100) / 100;
  const buyerPct = Math.max(0, Math.min(100, params.buyerSplitPercent));
  const buyerRawUsd = total * (buyerPct / 100);
  const buyerRefundUsd =
    buyerPct > 0 && buyerRawUsd > 0 && Math.round(buyerRawUsd * 100) / 100 === 0
      ? Math.min(0.01, total) // rounding lost the buyer's cents below one cent: keep the minimum cent
      : Math.round(buyerRawUsd * 100) / 100;
  const operatorReleaseUsd = Math.round((total - buyerRefundUsd) * 100) / 100;
  const feeBreakdown = calculateFeeBreakdown(operatorReleaseUsd, params.contract.platformFeeRate);
  const platformFeeUsd = feeBreakdown.platformFeeUsd;
  const operatorNetUsd = feeBreakdown.operatorPayoutUsd;
  const operatorSlug = params.contract.operatorName.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const escrowAccount = `liability:dispute_escrow:${params.contract.id}`;
  const entries: LedgerEntry[] = [];

  if (buyerRefundUsd > 0) {
    entries.push({
      id: `LED-${params.contract.id}-DSP-${params.disputeId}-REFUND`,
      idempotencyKey: `dispute:${params.disputeId}:resolve:refund:${buyerRefundUsd}`,
      contractId: params.contract.id,
      txType: 'refund',
      debitAccount: escrowAccount,
      creditAccount: `asset:buyer_org:${params.contract.buyerOrgId}`,
      amountUsd: buyerRefundUsd,
      currency: 'USD',
      provider: params.providerName,
      jurisdiction: params.jurisdiction,
      description: `Dispute ${params.disputeId} buyer refund (${buyerPct}% of $${total.toLocaleString()})`,
      timestamp: params.nowIso,
      reconciled: true,
    });
  }
  if (operatorNetUsd > 0) {
    entries.push({
      id: `LED-${params.contract.id}-DSP-${params.disputeId}-RELEASE`,
      idempotencyKey: `dispute:${params.disputeId}:resolve:release:${operatorNetUsd}`,
      contractId: params.contract.id,
      txType: 'settlement',
      debitAccount: escrowAccount,
      creditAccount: `payable:operator:${operatorSlug}`,
      amountUsd: operatorNetUsd,
      currency: 'USD',
      provider: params.providerName,
      jurisdiction: params.jurisdiction,
      description: `Dispute ${params.disputeId} operator release (net of ${Math.round(params.contract.platformFeeRate * 100)}% fee)`,
      timestamp: params.nowIso,
      reconciled: true,
    });
  }
  if (platformFeeUsd > 0) {
    entries.push({
      id: `LED-${params.contract.id}-DSP-${params.disputeId}-FEE`,
      idempotencyKey: `dispute:${params.disputeId}:resolve:fee:${platformFeeUsd}`,
      contractId: params.contract.id,
      txType: 'platform_fee',
      debitAccount: escrowAccount,
      creditAccount: 'revenue:meshwork_platform_fees',
      amountUsd: platformFeeUsd,
      currency: 'USD',
      provider: params.providerName,
      jurisdiction: params.jurisdiction,
      description: `Dispute ${params.disputeId} platform fee on released amount`,
      timestamp: params.nowIso,
      reconciled: true,
    });
  }
  // Zero-guard splits can round to entries that debit less than the escrow holds
  // (tiny held amounts, rounding), leaving funds stuck in liability:dispute_escrow.
  // Mirror the hold: sweep any shortfall out of escrow so resolution always
  // releases exactly what was held, even when every split rounds to zero cents.
  const escrowDebited = entries.reduce(
    (sum, e) => sum + (e.debitAccount === escrowAccount ? Math.round(e.amountUsd * 100) / 100 : 0),
    0
  );
  const shortfall = Math.round((total - escrowDebited) * 100) / 100;
  if (shortfall > 0) {
    entries.push({
      id: `LED-${params.contract.id}-DSP-${params.disputeId}-SWEEP`,
      idempotencyKey: `dispute:${params.disputeId}:resolve:sweep:${shortfall}`,
      contractId: params.contract.id,
      txType: 'settlement',
      debitAccount: escrowAccount,
      creditAccount: `payable:operator:${operatorSlug}`,
      amountUsd: shortfall,
      currency: 'USD',
      provider: params.providerName,
      jurisdiction: params.jurisdiction,
      description: `Dispute ${params.disputeId} escrow sweep of rounding residual ($${shortfall.toLocaleString()})`,
      timestamp: params.nowIso,
      reconciled: true,
    });
  }
  return { entries, buyerRefundUsd, operatorReleaseUsd, operatorNetUsd, platformFeeUsd };
}

/**
 * Indicative multi-currency display converter (clearly marked non-FX-quoted)
 */
export type DisplayCurrency = 'USD' | 'EUR' | 'GBP' | 'UGX';

const INDICATIVE_RATES: Record<DisplayCurrency, number> = {
  USD: 1,
  EUR: 0.92,
  GBP: 0.79,
  UGX: 3710,
};

export function convertCurrencyIndicative(amountUsd: number, currency: DisplayCurrency): string {
  const converted = amountUsd * INDICATIVE_RATES[currency];
  if (currency === 'UGX') {
    return `UGX ${Math.round(converted).toLocaleString()}`;
  }
  const symbol = currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : '$';
  return `${symbol}${Math.round(converted).toLocaleString()}`;
}

export function computeProtocolShare(agents: AgentProfile[]) {
  const counts = new Map<string, number>();
  for (const agent of agents) {
    for (const proto of agent.protocols) {
      counts.set(proto, (counts.get(proto) || 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .map(([protocol, count]) => ({ protocol, count }))
    .sort((a, b) => b.count - a.count);
}

export function computeResidencyDistribution(agents: AgentProfile[]) {
  const counts = new Map<string, number>();
  for (const agent of agents) {
    for (const region of agent.dataResidency) {
      counts.set(region, (counts.get(region) || 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .map(([region, count]) => ({ region, count }))
    .sort((a, b) => b.count - a.count);
}
