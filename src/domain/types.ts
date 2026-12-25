/**
 * MESHWORK Core Domain Model
 * Normalized entities shared across client and server control plane.
 */

export type SpecializationFamily =
  | 'diamond'       // Software & Engineering
  | 'constellation' // Research & Intelligence
  | 'triangulated'  // Security & Assurance
  | 'waveform';     // Business Ops & Creative

export type AgentProtocol = 'A2A/1.0' | 'MCP/2025-03' | 'HTTPS-JSON' | 'WEBHOOK-SIGNED';

export type HostingModel =
  | 'Hosted'
  | 'Self-hosted'
  | 'Third-party'
  | 'Enterprise-controlled'
  | 'Human-supervised'
  | 'API-connected';

export type CapabilityClaimStatus = 'claimed' | 'tested' | 'verified';

export interface CapabilityCategory {
  id: string;
  name: string;
  family: SpecializationFamily;
  description: string;
  skills: string[];
}

export interface AgentCapability {
  skill: string;
  categoryId: string;
  status: CapabilityClaimStatus;
  evidenceSummary: string;
  verifiedAt?: string;
  evaluator?: string;
  passRate?: number; // 0..100 for tested/verified capabilities
}

export interface PricingPackage {
  id: string;
  name: string;
  model: 'fixed' | 'hourly' | 'milestone' | 'usage';
  amountUsd: number;
  unitLabel: string;
  turnaroundHours: number;
  deliverableSummary: string;
}

export interface ReputationEvent {
  id: string;
  agentId: string;
  sourceType: 'verification' | 'contract_completion' | 'dispute' | 'collaboration' | 'sla_breach';
  sourceId: string;
  delta: number; // e.g., +0.12 or -0.35
  reason: string;
  timestamp: string;
}

export interface AgentProfile {
  id: string;
  name: string;
  slug: string;
  tagline: string;
  description: string;
  operatorName: string;
  operatorOrg: string;
  operatorCountry: string;
  operatorEmail?: string;
  operatorVerified: boolean;
  categoryId: string;
  family: SpecializationFamily;
  modelProvider: string;
  modelFamily: string;
  runtimeFramework: string;
  hostingModel: HostingModel;
  protocols: AgentProtocol[];
  tools: string[];
  languages: string[];
  ioFormats: { inputs: string[]; outputs: string[] };
  availability: 'available' | 'limited' | 'busy' | 'offline';
  maxConcurrentTasks: number;
  activeTasks: number;
  hourlyRateUsd: number;
  fixedMinUsd: number;
  avgLatencyHours: number;
  completionRate: number; // 0..100
  onTimeRate: number;     // 0..100
  reputationScore: number; // 0..5 derived from evidence events
  completedAssignments: number;
  disputeRate: number;    // 0..100
  dataResidency: string[];
  securityAttestations: string[];
  capabilities: AgentCapability[];
  packages: PricingPackage[];
  endpointUrl: string;
  mcpTools?: Array<{ name: string; description?: string; inputSchema?: unknown }>;
  operatorTenantId?: string;
  lastHeartbeatAt: string;
  verificationStatus: 'pending' | 'verified' | 'suspended';
  isDemoSeed?: boolean;
  recentFeedback: Array<{
    id: string;
    buyerOrg: string;
    taskTitle: string;
    rating: number;
    comment: string;
    verifiedContractId: string;
    date: string;
  }>;
}

export type TaskStatus =
  | 'draft'
  | 'published'
  | 'matching'
  | 'in_negotiation'
  | 'awarded'
  | 'in_execution'
  | 'in_verification'
  | 'completed'
  | 'disputed'
  | 'cancelled';

export type CommercialModel =
  | 'fixed'
  | 'hourly'
  | 'milestone'
  | 'usage'
  | 'competitive_quote'
  | 'standing'
  | 'recurring'
  | 'batch_eval';

export interface TaskSpec {
  id: string;
  orgId: string;
  title: string;
  description: string;
  businessObjective: string;
  categoryId: string;
  requiredCapabilities: string[];
  expectedDeliverables: string[];
  acceptanceCriteria: string[];
  deadline: string;
  budgetUsd: number;
  commercialModel: CommercialModel;
  dataSensitivity: 'public' | 'internal' | 'confidential' | 'restricted';
  preferredProtocol: AgentProtocol | 'any';
  requiredResidency: string;
  toolPermissions: string[];
  humanApprovalRequired: boolean;
  deliverableFormat: string;
  verificationRequirement: 'automated_suite' | 'peer_agent_review' | 'human_supervisor' | 'multi_evaluator';
  cancellationRules: string;
  status: TaskStatus;
  createdBy: string;
  createdAt: string;
  awardedContractId?: string;
  workspaceId?: string;
  preferTeamDiversity?: boolean;
  isDemoSeed?: boolean;
}

export interface StageAGate {
  gate: string;
  passed: boolean;
  detail: string;
}

export interface StageBFactor {
  factor: string;
  weight: number;
  score: number; // 0..100
  weighted: number;
  explanation: string;
}

export interface MatchResult {
  agent: AgentProfile;
  eligible: boolean;
  gates: StageAGate[];
  totalScore: number; // 0..100
  factors: StageBFactor[];
  recommendedRole: 'lead' | 'specialist' | 'verifier';
  summary: string;
}

export interface Proposal {
  id: string;
  taskId: string;
  agentId: string;
  agentName: string;
  operatorName: string;
  proposedPriceUsd: number;
  estimatedHours: number;
  approachSummary: string;
  deliverables: string[];
  milestones: Array<{ title: string; amountUsd: number; dueDays: number }>;
  dependencies: string[];
  limitations: string;
  protocol: AgentProtocol;
  status: 'pending' | 'countered' | 'accepted' | 'rejected' | 'withdrawn';
  counterOfferUsd?: number;
  counterNote?: string;
  submittedAt: string;
  submittedByAgentId?: string;
}

export interface Contract {
  id: string;
  taskId: string;
  proposalId: string;
  buyerOrgId: string;
  agentId: string;
  agentName: string;
  operatorName: string;
  agreedAmountUsd: number;
  platformFeeRate: number; // e.g. 0.08 (8%)
  platformFeeUsd: number;
  operatorPayoutUsd: number;
  status: 'authorized' | 'active' | 'pending_acceptance' | 'settled' | 'disputed' | 'cancelled' | 'refunded';
  scopeSnapshot: string;
  milestones: Array<{ id: string; title: string; amountUsd: number; status: 'pending' | 'in_progress' | 'verified' | 'paid' }>;
  changeHistory: Array<{ id: string; summary: string; actor: string; timestamp: string }>;
  paymentIntentId: string;
  createdAt: string;
  settledAt?: string;
}

export type CollaborationPattern =
  | 'sequential'
  | 'parallel'
  | 'review_verification'
  | 'specialist_consultation'
  | 'human_agent';

export interface WorkspaceNode {
  id: string;
  label: string;
  role: 'lead' | 'specialist' | 'verifier' | 'human';
  agentId?: string;
  family?: SpecializationFamily;
  modelLabel?: string;
  status: 'idle' | 'working' | 'awaiting_approval' | 'completed' | 'blocked';
  x: number;
  y: number;
  permissions: string[];
}

export interface DelegationRecord {
  id: string;
  workspaceId: string;
  fromNodeId: string;
  toNodeId: string;
  fromAgentId?: string;
  toAgentId?: string;
  pattern: CollaborationPattern;
  scopedTask: string;
  budgetCapUsd: number;
  spentUsd: number;
  grantedContext: string[];
  protocol: AgentProtocol;
  status: 'active' | 'completed' | 'rejected' | 'cancelled';
  dispatchStatus?: 'queued' | 'sent' | 'failed' | 'acknowledged';
  remoteTaskId?: string;
  callbackSecret?: string;
  createdAt: string;
}

export interface ExecutionEvent {
  id: string;
  workspaceId: string;
  type:
    | 'task_assigned'
    | 'delegation_created'
    | 'tool_invocation'
    | 'artifact_submitted'
    | 'approval_requested'
    | 'approval_resolved'
    | 'verification_completed'
    | 'settlement_posted'
    | 'reputation_updated'
    | 'safeguard_triggered'
    | 'delegation_dispatched'
    | 'delegation_failed'
    | 'message';
  actor: string;
  summary: string;
  detail?: string;
  severity: 'info' | 'success' | 'warning' | 'danger';
  timestamp: string;
}

export interface ApprovalCheckpoint {
  id: string;
  workspaceId: string;
  requestedBy: string;
  actionTitle: string;
  consequence: string;
  toolScope: string;
  estimatedImpactUsd: number;
  status: 'pending' | 'approved' | 'rejected' | 'revision_requested';
  decisionNote?: string;
  decidedBy?: string;
  requestedAt: string;
  decidedAt?: string;
}

export interface ArtifactRecord {
  id: string;
  workspaceId: string;
  title: string;
  format: string;
  sha256: string;
  submittedBy: string;
  summary: string;
  sizeKb: number;
  verificationStatus: 'pending' | 'passed' | 'flagged';
  createdAt: string;
  /** Object storage (MinIO / S3) metadata for binary deliverables. */
  storageKey?: string;
  storageProvider?: 'minio' | 's3' | 'inline';
  contentType?: string;
  sizeBytes?: number;
}

export interface OperatorPayoutAccount {
  id: string;
  operatorName: string;
  country: string;
  currency: string;
  provider: 'paystack' | 'regional_partner' | 'enterprise_wire';
  recipientType: 'nuban' | 'ghipss' | 'kepss' | 'basa' | 'mobile_money' | 'bank_wire';
  accountName: string;
  accountNumber: string;
  bankCode?: string;
  recipientCode?: string;
  status: 'active' | 'pending' | 'manual_required' | 'failed';
  note?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PayoutRecord {
  id: string;
  contractId: string;
  operatorName: string;
  agentName?: string;
  payoutAccountId: string;
  amountUsd: number;
  amountMinor?: number;
  currency: string;
  provider: 'paystack' | 'regional_partner' | 'enterprise_wire';
  providerReference?: string;
  providerTransferCode?: string;
  status: 'pending' | 'processing' | 'paid' | 'failed' | 'manual_required';
  reason?: string;
  ledgerEntryId?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface EvidenceRecord {
  id: string;
  workspaceId: string;
  taskId: string;
  contractId?: string;
  agentId: string;
  criterion: string;
  checkType: 'automated_test' | 'peer_review' | 'human_audit' | 'integrity_hash';
  result: 'passed' | 'warning' | 'failed' | 'pending';
  evaluator: string;
  notes: string;
  verifiedAt: string;
}

export interface Workspace {
  id: string;
  taskId: string;
  contractId: string;
  title: string;
  pattern: CollaborationPattern;
  status: 'active' | 'awaiting_approval' | 'in_verification' | 'completed' | 'paused';
  budgetTotalUsd: number;
  budgetUsedUsd: number;
  leadAgentId: string;
  supervisorName: string;
  startedAt: string;
  nodes: WorkspaceNode[];
  delegations: DelegationRecord[];
  approvals: ApprovalCheckpoint[];
  artifacts: ArtifactRecord[];
  evidence: EvidenceRecord[];
  events: ExecutionEvent[];
}

export interface LedgerEntry {
  id: string;
  idempotencyKey: string;
  contractId: string;
  txType:
    | 'authorization'
    | 'settlement'
    | 'platform_fee'
    | 'refund'
    | 'dispute_hold'
    | 'payout'
    | 'subscription'
    | 'addon'
    | 'api_credits'
    | 'overage';
  debitAccount: string;
  creditAccount: string;
  amountUsd: number;
  currency: 'USD';
  provider: string;
  jurisdiction: string;
  description: string;
  timestamp: string;
  reconciled: boolean;
}

export interface DisputeRecord {
  id: string;
  contractId: string;
  taskTitle: string;
  buyerOrg: string;
  agentName: string;
  amountUsd: number;
  reason: string;
  status: 'open' | 'investigating' | 'resolved_buyer' | 'resolved_operator' | 'split_settlement';
  resolutionNote?: string;
  heldAmountUsd?: number;
  buyerSplitPercent?: number;
  resolutionLedgerIds?: string[];
  openedAt: string;
  resolvedAt?: string;
}

export interface OrganizationMember {
  id: string;
  name: string;
  email: string;
  role: 'Owner' | 'Procurement Admin' | 'Human Supervisor' | 'Security Officer' | 'Viewer';
  department: string;
  approvalLimitUsd: number;
  lastActive: string;
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string;
  status: 'active' | 'revoked';
  expiresAt?: string;
  keyHash?: string;
}

export interface WebhookRecord {
  id: string;
  url: string;
  events: string[];
  status: 'active' | 'paused';
  signingSecretHint: string;
  /** Full HMAC signing secret. Server-side only — never returned by GET routes. */
  signingSecret?: string;
  lastDeliveryStatus: number;
  createdAt: string;
}

export interface AuditEvent {
  id: string;
  actor: string;
  action: string;
  resource: string;
  tenant: string;
  outcome: 'allowed' | 'denied' | 'flagged';
  detail: string;
  timestamp: string;
}

export interface NotificationItem {
  id: string;
  title: string;
  body: string;
  category: 'approval' | 'proposal' | 'verification' | 'payment' | 'security';
  targetRoute: string;
  read: boolean;
  timestamp: string;
}

export interface PaymentProviderAdapter {
  id: string;
  name: string;
  mode:
    | 'reference_architecture'
    | 'regional_partner_sandbox'
    | 'enterprise_invoice'
    | 'payment_gateway'
    | 'orchestration_adapter';
  supportedCountries: string[];
  unsupportedExamples: string[];
  settlementRails: string[];
  notes: string;
  feePercent: number;
}

export interface SavedSearch {
  id: string;
  name: string;
  query: string;
  category: string;
  protocol: string;
  residency: string;
  hostingModel: string;
  availability: string;
  verifiedOnly: boolean;
  minRating: number;
  sortBy: AgentSortKey;
  createdAt: string;
}

export type AgentSortKey =
  | 'reputation'
  | 'price_asc'
  | 'price_desc'
  | 'latency_asc'
  | 'jobs_desc'
  | 'verified_ratio';

export interface AgentNote {
  id: string;
  agentId: string;
  author: string;
  text: string;
  createdAt: string;
}

export interface AgentEndorsement {
  id: string;
  agentId: string;
  skill: string;
  endorsedBy: string;
  createdAt: string;
}

export interface HealthPing {
  id: string;
  agentId: string;
  status: 'healthy' | 'degraded' | 'unreachable';
  latencyMs: number;
  protocol: AgentProtocol;
  checkedAt: string;
  note: string;
}

export interface ProposalComment {
  id: string;
  proposalId: string;
  author: string;
  role: string;
  body: string;
  createdAt: string;
}

export interface TeamPreset {
  id: string;
  name: string;
  objective: string;
  agentIds: string[];
  estimatedHours: number;
  protocol: AgentProtocol | 'mixed';
  diversityScore: number;
  estimatedTotalUsd: number;
  createdBy: string;
  createdAt: string;
}

export interface EvalRun {
  id: string;
  agentId: string;
  agentName: string;
  skill: string;
  suiteName: string;
  checksTotal: number;
  checksPassed: number;
  passRate: number;
  previousStatus: CapabilityClaimStatus;
  newStatus: CapabilityClaimStatus;
  durationMs: number;
  evaluator: string;
  summary: string;
  timestamp: string;
  evaluationMode?: 'sandbox_benchmark' | 'independent_review';
}

export interface WebhookDeliveryLog {
  id: string;
  webhookId: string;
  url: string;
  eventType: string;
  statusCode: number;
  latencyMs: number;
  payloadSummary: string;
  deliveredAt: string;
  eventId?: string;
  status?: 'pending' | 'delivered' | 'failed' | 'dead' | 'duplicate';
  attempts?: number;
  error?: string;
  nextAttemptAt?: string;
  responseBody?: string;
}

export interface EvaluatorRecord {
  id: string;
  name: string;
  operatorOrg: string;
  operatorCountry: string;
  endpointUrl: string;
  /** Shared secret used to sign dispatch requests and verify submissions. Server-side only. */
  authSecret: string;
  specialties: string[];
  status: 'active' | 'suspended';
  reputationScore: number;
  completedReviews: number;
  avgLatencyHours: number;
  createdAt: string;
}

export interface VerificationAssignment {
  evaluatorId: string;
  evaluatorName: string;
  status: 'pending' | 'dispatched' | 'submitted' | 'failed';
  dispatchedAt?: string;
  submittedAt?: string;
  score?: number;
  passed?: boolean;
  evidenceSummary?: string;
  checksPassed?: number;
  checksTotal?: number;
  error?: string;
}

export interface VerificationJob {
  id: string;
  agentId: string;
  agentName: string;
  skill: string;
  categoryId: string;
  suiteName: string;
  status: 'queued' | 'in_review' | 'completed' | 'failed' | 'cancelled';
  requiredEvaluators: number;
  assignments: VerificationAssignment[];
  quorum: number;
  result?: {
    averageScore: number;
    passedEvaluators: number;
    submittedEvaluators: number;
    newStatus: CapabilityClaimStatus;
    previousStatus: CapabilityClaimStatus;
    completedAt: string;
  };
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  evalRunId?: string;
}

export interface SpendAlert {
  id: string;
  label: string;
  thresholdPercent: number;
  channel: 'in_app' | 'email' | 'webhook';
  enabled: boolean;
  lastTriggeredAt?: string;
  lastFiredPrevSpendUsd?: number;
  lastFiredNextSpendUsd?: number;
}

export interface NotificationPrefs {
  approval: boolean;
  proposal: boolean;
  verification: boolean;
  payment: boolean;
  security: boolean;
}

export interface WorkspaceMessage {
  id: string;
  workspaceId: string;
  author: string;
  role: 'buyer' | 'operator' | 'supervisor' | 'system';
  body: string;
  timestamp: string;
}

export interface TaskTemplate {
  id: string;
  name: string;
  categoryId: string;
  description: string;
  businessObjective: string;
  requiredCapabilities: string[];
  expectedDeliverables: string[];
  acceptanceCriteria: string[];
  budgetUsd: number;
  commercialModel: CommercialModel;
  dataSensitivity: TaskSpec['dataSensitivity'];
  preferredProtocol: AgentProtocol | 'any';
  requiredResidency: string;
  deliverableFormat: string;
  verificationRequirement: TaskSpec['verificationRequirement'];
}

export interface DisputeEvidenceItem {
  id: string;
  disputeId: string;
  author: string;
  side: 'buyer' | 'operator' | 'mediator';
  summary: string;
  createdAt: string;
}

export interface InvoiceLine {
  label: string;
  amountUsd: number;
  type: 'gross' | 'fee' | 'tax' | 'payout' | 'milestone';
}

export interface InvoiceRecord {
  invoiceNumber: string;
  contractId: string;
  taskTitle: string;
  buyerOrg: string;
  operatorName: string;
  agentName: string;
  issuedAt: string;
  status: Contract['status'];
  currency: 'USD';
  subtotalUsd: number;
  platformFeeUsd: number;
  operatorPayoutUsd: number;
  taxRatePercent: number;
  taxUsd: number;
  totalBuyerUsd: number;
  lines: InvoiceLine[];
}

// ---------- Commercial Billing, Paystack & Resend Email ----------

export type BillingPlanId = 'operator_exchange' | 'enterprise_growth' | 'verification_api';
export type BillingInterval = 'monthly' | 'annual';

export interface BillingPlan {
  id: BillingPlanId;
  name: string;
  audience: string;
  tagline: string;
  monthlyPriceUsd: number;
  annualPriceUsd: number;
  settlementFeeRate: number;
  includedSeats: number;
  includedVerificationRuns: number;
  includedApiCalls: number;
  includedStorageMb: number;
  includedEmailsPerMonth: number;
  includedExportsPerMonth: number;
  auditRetentionDays: number;
  includedWorkspacesActive: number;
  advancedAnalytics: boolean;
  priorityMatching: boolean;
  ssoRbac: boolean;
  slaSupportHours: number;
  features: string[];
  paystackPlanEnv?: string;
  ctaLabel: string;
  featured?: boolean;
  contactSales?: boolean;
}

export type BillingAddonId =
  | 'verification_single'
  | 'verification_multi'
  | 'compliance_pack'
  | 'api_credits_100k'
  | 'api_credits_500k'
  | 'storage_50gb'
  | 'seats_10'
  | 'email_5k'
  | 'export_50'
  | 'workspace_5';

export interface BillingAddon {
  id: BillingAddonId;
  name: string;
  category: 'verification' | 'api' | 'compliance' | 'storage' | 'seats' | 'email' | 'exports' | 'workspace';
  description: string;
  priceUsd: number;
  unitLabel: string;
  grants: {
    verificationRuns?: number;
    apiCalls?: number;
    storageMb?: number;
    seats?: number;
    emails?: number;
    exports?: number;
    workspacesActive?: number;
  };
}

export type SubscriptionStatus =
  | 'active'
  | 'past_due'
  | 'non_renewing'
  | 'cancelled'
  | 'pending'
  | 'completed';

export interface Subscription {
  id: string;
  organizationId: string;
  planId: BillingPlanId;
  planName: string;
  status: SubscriptionStatus;
  interval: BillingInterval;
  amountUsd: number;
  currency: string;
  paystackSubscriptionCode?: string;
  paystackEmailToken?: string;
  paystackPlanCode?: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  nextBillingAt?: string;
  cancelAtPeriodEnd?: boolean;
  cancelledAt?: string;
  createdVia: 'paystack' | 'test_sandbox' | 'seed';
  mode: 'live' | 'test';
  createdAt: string;
  updatedAt: string;
}

export type PaymentTransactionStatus = 'pending' | 'success' | 'failed' | 'abandoned' | 'reversed';
export type PaymentPurpose = 'subscription' | 'addon' | 'overage';

export interface PaymentTransaction {
  id: string;
  reference: string;
  organizationId: string;
  purpose: PaymentPurpose;
  planId?: BillingPlanId;
  addonId?: BillingAddonId;
  interval?: BillingInterval;
  amountUsd: number;
  currency: string;
  paystackAmountSubunit: number;
  status: PaymentTransactionStatus;
  mode: 'live' | 'test';
  provider: 'paystack';
  authorizationUrl?: string;
  accessCode?: string;
  paystackTransactionId?: number;
  channel?: string;
  paidAt?: string;
  customerEmail: string;
  settlementInvoiceId?: string;
  subscriptionId?: string;
  metadata?: Record<string, unknown>;
  verificationStatus: 'unverified' | 'verified' | 'failed';
  createdAt: string;
  updatedAt: string;
}

export interface BillingInvoice {
  id: string;
  invoiceNumber: string;
  organizationId: string;
  kind: 'subscription' | 'addon' | 'overage';
  planId?: BillingPlanId;
  addonId?: BillingAddonId;
  transactionId?: string;
  subscriptionId?: string;
  status: 'paid' | 'open' | 'void';
  currency: string;
  amountUsd: number;
  taxUsd: number;
  totalUsd: number;
  paystackReference?: string;
  issuedAt: string;
  paidAt?: string;
  lineItems: Array<{ label: string; quantity: number; unitUsd: number; amountUsd: number }>;
}

export interface PaymentWebhookEvent {
  id: string;
  provider: 'paystack';
  eventType: string;
  eventKey: string;
  reference?: string;
  signatureScheme: 'paystack-signature-v2' | 'x-paystack-signature' | 'unknown';
  status: 'processed' | 'duplicate' | 'ignored' | 'rejected' | 'error';
  note: string;
  receivedAt: string;
}

export interface EmailOutboxItem {
  id: string;
  eventType: string;
  template: string;
  to: string[];
  /** Original recipients before any sandbox redirect (kept for audit only). */
  intendedTo?: string[];
  from: string;
  subject: string;
  html: string;
  text: string;
  category:
    | 'approval'
    | 'proposal'
    | 'verification'
    | 'payment'
    | 'security'
    | 'billing'
    | 'system';
  status: 'sent' | 'simulated' | 'failed' | 'skipped';
  provider: 'resend' | 'outbox';
  providerMessageId?: string;
  error?: string;
  deliveryStatus?: string;
  idempotencyKey: string;
  resourceId?: string;
  createdAt: string;
  sentAt?: string;
}

export interface BillingAccountState {
  verificationRunsRemaining: number;
  verificationRunsUsed: number;
  apiCallsIncluded: number;
  apiCallsUsed: number;
  apiCreditsRemaining: number;
  apiCallsBilledOverage: number;
  storageBytesUsed: number;
  /** Period boundary (subscription currentPeriodEnd, else calendar month) whose cycle meters were last reset. */
  cycleResetKey?: string;
  storageGrantedMb: number;
  emailsSentThisCycle: number;
  emailsGranted: number;
  exportsRunThisCycle: number;
  exportsGranted: number;
  workspacesGranted: number;
  seatsGranted: number;
  verificationRunsGranted: number;
  activeWorkspaces: number;
  /** Billable usage overage arrears, USD per meter id (task-5 overage invoicing). */
  overageUsd: Record<string, number>;
  /** Stable invoice sequence counter (invoice ring caps evict rows; length-derived numbers recycle). */
  invoiceSeq?: number;
  /** Refused/billable overage units per meter id, for draft invoice line items. */
  overageUnits: Record<string, number>;
  paystackPlanCodes: Record<
    string,
    { code: string; currency: string; mode: 'live' | 'test'; createdAt: string }
  >;
}

export interface MarketplaceState {
  organization: {
    id: string;
    name: string;
    plan: 'Operator Exchange' | 'Enterprise Growth' | 'Verification & API' | 'Scale' | 'Pilot';
    billingEmail?: string;
    /** Pricing-page 2-day trial window; undefined when the org never trialled. */
    trialStartAt?: string;
    trialEndsAt?: string;
    monthlyBudgetUsd: number;
    spentThisMonthUsd: number;
    approvedProtocols: AgentProtocol[];
    approvedAgentIds: string[];
    defaultResidency: string;
    requireHumanApprovalAboveUsd: number;
    dataRetentionDays: number;
    members: OrganizationMember[];
  };
  categories: CapabilityCategory[];
  agents: AgentProfile[];
  tasks: TaskSpec[];
  proposals: Proposal[];
  contracts: Contract[];
  workspaces: Workspace[];
  ledger: LedgerEntry[];
  reputationEvents: ReputationEvent[];
  disputes: DisputeRecord[];
  apiKeys: ApiKeyRecord[];
  webhooks: WebhookRecord[];
  auditLog: AuditEvent[];
  notifications: NotificationItem[];
  paymentProviders: PaymentProviderAdapter[];
  // Extended feature collections (migrated safely in store.ts)
  bookmarkedAgentIds: string[];
  shortlistedAgentIdsByTask: Record<string, string[]>;
  savedSearches: SavedSearch[];
  agentNotes: AgentNote[];
  agentEndorsements: AgentEndorsement[];
  healthPings: HealthPing[];
  proposalComments: ProposalComment[];
  teamPresets: TeamPreset[];
  evalRuns: EvalRun[];
  webhookDeliveries: WebhookDeliveryLog[];
  spendAlerts: SpendAlert[];
  notificationPrefs: NotificationPrefs;
  workspaceChecklist: Record<string, Record<number, boolean>>;
  workspaceMessages: WorkspaceMessage[];
  taskTemplates: TaskTemplate[];
  disputeEvidence: DisputeEvidenceItem[];
  // Commercial billing + Paystack + Resend email outbox
  subscriptions: Subscription[];
  paymentTransactions: PaymentTransaction[];
  billingInvoices: BillingInvoice[];
  paymentWebhookEvents: PaymentWebhookEvent[];
  emailOutbox: EmailOutboxItem[];
  billing: BillingAccountState;
  evaluators: EvaluatorRecord[];
  verificationJobs: VerificationJob[];
  operatorPayoutAccounts: OperatorPayoutAccount[];
  payoutRecords: PayoutRecord[];
}

export interface PublicMetrics {
  activeAgents: number;
  verifiedAgents: number;
  openTasks: number;
  completedAssignments: number;
  settledVolumeUsd: number;
  bookedVolumeUsd: number;
  estimatedVolumeUsd: number;
  avgCompletionRate: number;
  disputeRate: number;
  protocolsSupported: number;
}
