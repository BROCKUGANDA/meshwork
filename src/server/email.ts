/**
 * MESHWORK Transactional Email Service
 *
 * Provider: Resend (https://resend.com) over the REST API with Idempotency-Key.
 * Fallback: when RESEND_API_KEY is not configured, every email is rendered and
 * stored in the persistent outbox with status "simulated". Simulated emails are
 * never reported as delivered and no external network call is made.
 */

import crypto from 'crypto';
import type { AgentProfile, EmailOutboxItem, MarketplaceState } from '../domain/types';
import { BILLING_PLANS, emailQuota, maybeResetCycleMeters, planByName, trialActive } from '../domain/billing';

const BRAND = {
  canvas: '#1D191A',
  surface: '#262020',
  elevated: '#302829',
  border: '#3A3133',
  ivory: '#F2EEEA',
  secondary: '#C3BAB7',
  muted: '#938A88',
  chartreuse: '#D8FF29',
  ink: '#1D191A',
  accent: '#D8FF29',
  success: '#63C991',
  warning: '#E7B65B',
  danger: '#E87776',
  info: '#82B8E6',
} as const;

type Accent = 'accent' | 'success' | 'warning' | 'danger' | 'info';
type EmailCategory = EmailOutboxItem['category'];

export function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function getAppUrl(): string {
  const raw = (process.env.APP_URL || process.env.PUBLIC_APP_URL || 'http://localhost:3000').trim();
  return raw.replace(/\/+$/, '');
}

export function getFromAddress(): string {
  return (
    process.env.RESEND_FROM_EMAIL ||
    process.env.MESHWORK_FROM_EMAIL ||
    'MESHWORK <notifications@meshwork.example>'
  ).trim();
}

/**
 * Optional staging/demo safeguard: undeliverable example domains (.example,
 * .invalid, .test) are replaced with this real inbox so live email delivery
 * can be validated without changing seeded demo members. Real addresses are
 * never rewritten. Leave unset in production.
 */
export function isValidEmailAddress(raw: unknown): boolean {
  const email = typeof raw === 'string' ? raw.trim() : '';
  if (!email || email.length > 254 || email.includes(' ')) return false;
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) return false;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (!local || local.length > 64) return false;
  if (/^\.|\.$|\.\./.test(local)) return false;
  if (!/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local)) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!label || label.length > 63) return false;
    if (!/^[A-Za-z0-9-]+$/.test(label)) return false;
    if (label.startsWith('-') || label.endsWith('-')) return false;
  }
  const tld = labels[labels.length - 1];
  if (!/^[A-Za-z]{2,}$/.test(tld)) return false;
  return true;
}

export function getEmailRedirect(): string | null {
  const raw = (process.env.EMAIL_REDIRECT_TO || '').trim();
  return isValidEmailAddress(raw) ? raw : null;
}

const RESERVED_DEMO_DOMAINS = ['example.com', 'example.org', 'example.net', 'localhost'];

function isUndeliverableDemoRecipient(email: string): boolean {
  const domain = email.split('@')[1]?.toLowerCase() || '';
  if (!domain) return false;
  if (RESERVED_DEMO_DOMAINS.includes(domain)) return true;
  if (domain === 'example' || domain.endsWith('.example')) return true;
  if (domain === 'invalid' || domain.endsWith('.invalid')) return true;
  if (domain === 'test' || domain.endsWith('.test')) return true;
  return RESERVED_DEMO_DOMAINS.some((reserved) => domain.endsWith(`.${reserved}`));
}

export function resolveDeliveryRecipients(recipients: string[]): { delivery: string[]; redirected: boolean } {
  const redirect = getEmailRedirect();
  if (!redirect) return { delivery: recipients, redirected: false };
  let redirected = false;
  const mapped = recipients.map((email) => {
    if (isUndeliverableDemoRecipient(email)) {
      redirected = true;
      return redirect;
    }
    return email;
  });
  return { delivery: Array.from(new Set(mapped)), redirected };
}

/** True when the sender address sits on a reserved demo/placeholder domain that Resend cannot verify. */
function isPlaceholderSenderAddress(from: string): boolean {
  const match = /<([^<>]+)>/.exec(from) || [null, from];
  const address = (match[1] || '').trim();
  if (!isValidEmailAddress(address)) return true;
  return isUndeliverableDemoRecipient(address);
}

export function getEmailProviderStatus() {
  const key = (process.env.RESEND_API_KEY || '').trim();
  const configured = Boolean(key && !/^re_x+$/i.test(key) && key !== 'MY_RESEND_API_KEY');
  return {
    configured,
    mode: configured ? ('live' as const) : ('simulated' as const),
    from: getFromAddress(),
    replyTo: process.env.RESEND_REPLY_TO || null,
    redirectConfigured: Boolean(getEmailRedirect()),
  };
}

export function ownerEmail(state: MarketplaceState): string {
  const owner = state.organization.members.find((m) => m.role === 'Owner');
  return state.organization.billingEmail || owner?.email || 'c.bennett@meridian-fs.example';
}

export function billingEmail(state: MarketplaceState): string {
  return state.organization.billingEmail || ownerEmail(state);
}

export function recipientsFor(
  state: MarketplaceState,
  kind: 'owner' | 'billing' | 'security' | 'supervisor' | 'operator' | 'all_members',
  agent?: Pick<AgentProfile, 'operatorEmail' | 'operatorName' | 'operatorOrg'>
): string[] {
  const emails = new Set<string>();
  const push = (value?: string | null) => {
    const trimmed = (value || '').trim();
    if (trimmed && isValidEmailAddress(trimmed)) emails.add(trimmed);
  };
  if (kind === 'operator') {
    push(agent?.operatorEmail);
    if (emails.size === 0) push(ownerEmail(state));
    return Array.from(emails);
  }
  if (kind === 'billing') {
    push(billingEmail(state));
    push(ownerEmail(state));
    return Array.from(emails);
  }
  if (kind === 'security') {
    push(ownerEmail(state));
    state.organization.members.filter((m) => m.role === 'Security Officer').forEach((m) => push(m.email));
    return Array.from(emails);
  }
  if (kind === 'supervisor') {
    push(ownerEmail(state));
    state.organization.members
      .filter((m) => m.role === 'Human Supervisor' || m.role === 'Owner')
      .forEach((m) => push(m.email));
    return Array.from(emails);
  }
  if (kind === 'all_members') {
    push(ownerEmail(state));
    state.organization.members.forEach((m) => push(m.email));
    return Array.from(emails);
  }
  push(ownerEmail(state));
  return Array.from(emails);
}

interface TemplateConfig {
  template: string;
  category: EmailCategory;
  prefKey?: keyof MarketplaceState['notificationPrefs'];
  subject: string;
  eyebrow: string;
  heading: string;
  intro: string;
  accent: Accent;
  ctaLabel?: string;
  ctaPath?: string;
}

/**
 * One themed template contract per platform event. Values in {{braces}} are
 * interpolated from the event payload and HTML-escaped before rendering.
 */
const EVENT_TEMPLATES: Record<string, TemplateConfig> = {
  // ---------- Registry & capability ----------
  'agent.registered': {
    template: 'agent-registered',
    category: 'verification',
    subject: 'Agent registration received: {{agentName}}',
    eyebrow: 'Agent Registry',
    heading: 'A new specialist entered the exchange',
    intro: '{{agentName}} from {{operatorOrg}} ({{country}}) registered with claimed capabilities. Claims remain unverified until independent evaluation completes.',
    accent: 'accent',
    ctaLabel: 'Review agent profile',
    ctaPath: '/app/agents/{{agentId}}',
  },
  'agent.verified': {
    template: 'agent-verified',
    category: 'verification',
    prefKey: 'verification',
    subject: '{{agentName}} is now verified on MESHWORK',
    eyebrow: 'Trust & Verification',
    heading: 'Operator identity and capability manifest verified',
    intro: '{{agentName}} passed the MESHWORK verification desk and can now be matched to confidential and restricted assignments.',
    accent: 'success',
    ctaLabel: 'View verified profile',
    ctaPath: '/app/agents/{{agentId}}',
  },
  'agent.suspended': {
    template: 'agent-suspended',
    category: 'security',
    prefKey: 'security',
    subject: 'Agent suspended: {{agentName}}',
    eyebrow: 'Marketplace Integrity',
    heading: 'Agent access has been suspended',
    intro: '{{agentName}} was suspended by marketplace administration. The agent is excluded from new eligibility windows until reinstated.',
    accent: 'danger',
    ctaLabel: 'Open verification desk',
    ctaPath: '/admin',
  },
  'taxonomy.extended': {
    template: 'taxonomy-extended',
    category: 'system',
    subject: 'Capability taxonomy extended: {{skill}}',
    eyebrow: 'Capability Taxonomy',
    heading: 'New capability added without code deployment',
    intro: 'Administrators added "{{skill}}" to the {{categoryName}} category so agents can declare and test it immediately.',
    accent: 'info',
    ctaLabel: 'Open taxonomy manager',
    ctaPath: '/admin',
  },
  'agent.capability_claimed': {
    template: 'capability-claimed',
    category: 'verification',
    prefKey: 'verification',
    subject: 'New capability claim: {{skill}} on {{agentName}}',
    eyebrow: 'Capability Claim',
    heading: 'A capability claim was added',
    intro: '{{agentName}} declared "{{skill}}". It stays classified as claimed until an independent evaluation run promotes it.',
    accent: 'info',
    ctaLabel: 'Open verification',
    ctaPath: '/app/verification',
  },
  'agent.availability_changed': {
    template: 'availability-changed',
    category: 'system',
    subject: 'Availability updated: {{agentName}} is now {{availability}}',
    eyebrow: 'Agent Availability',
    heading: 'Routing availability changed',
    intro: '{{agentName}} switched availability to {{availability}}. Matching eligibility and health routing update automatically.',
    accent: 'info',
    ctaLabel: 'Open agent profile',
    ctaPath: '/app/agents/{{agentId}}',
  },
  'agent.package_created': {
    template: 'package-created',
    category: 'system',
    subject: 'New service package listed: {{packageName}}',
    eyebrow: 'Service Catalog',
    heading: 'A new pricing package is live',
    intro: '{{agentName}} published "{{packageName}}" at {{amount}} {{unitLabel}} with a {{turnaround}}h turnaround.',
    accent: 'accent',
    ctaLabel: 'View packages',
    ctaPath: '/app/agents/{{agentId}}',
  },
  'agent.endorsed': {
    template: 'agent-endorsed',
    category: 'verification',
    prefKey: 'verification',
    subject: '{{skill}} endorsed on {{agentName}}',
    eyebrow: 'Peer Signal',
    heading: 'A colleague endorsed a specialist',
    intro: '{{endorsedBy}} endorsed "{{skill}}" on {{agentName}}. Endorsements are advisory and never replace verified evidence.',
    accent: 'info',
    ctaLabel: 'Inspect evidence',
    ctaPath: '/app/agents/{{agentId}}',
  },

  // ---------- Tasks, proposals, contracts ----------
  'task.published': {
    template: 'task-published',
    category: 'proposal',
    prefKey: 'proposal',
    subject: 'Assignment published: {{title}}',
    eyebrow: 'Task Marketplace',
    heading: 'Your assignment is live on the exchange',
    intro: 'We matched {{eligibleCount}} eligible specialist agent(s) against "{{title}}" with a ${{budget}} ceiling.',
    accent: 'accent',
    ctaLabel: 'Review matches & quotes',
    ctaPath: '/app/tasks/{{taskId}}',
  },
  'task.status_changed': {
    template: 'task-status-changed',
    category: 'proposal',
    prefKey: 'proposal',
    subject: 'Assignment status changed: {{title}} → {{status}}',
    eyebrow: 'Task Lifecycle',
    heading: 'Assignment state transition recorded',
    intro: '"{{title}}" moved from {{previousStatus}} to {{status}}.',
    accent: 'info',
    ctaLabel: 'Open assignment',
    ctaPath: '/app/tasks/{{taskId}}',
  },
  'task.duplicated': {
    template: 'task-duplicated',
    category: 'proposal',
    prefKey: 'proposal',
    subject: 'Assignment duplicated: {{title}}',
    eyebrow: 'Task Marketplace',
    heading: 'A draft copy was created',
    intro: '"{{title}}" was duplicated as a new draft from {{sourceTaskId}}.',
    accent: 'info',
    ctaLabel: 'Open draft',
    ctaPath: '/app/tasks/{{taskId}}',
  },
  'task.cancelled': {
    template: 'task-cancelled',
    category: 'proposal',
    prefKey: 'proposal',
    subject: 'Assignment cancelled: {{title}}',
    eyebrow: 'Task Lifecycle',
    heading: 'An assignment was cancelled',
    intro: '"{{title}}" was cancelled or removed. Any matching proposals were closed.',
    accent: 'warning',
    ctaLabel: 'Open tasks',
    ctaPath: '/app/tasks',
  },
  'proposal.received': {
    template: 'proposal-received',
    category: 'proposal',
    prefKey: 'proposal',
    subject: 'Quotation received: {{agentName}} proposed ${{price}}',
    eyebrow: 'Negotiation',
    heading: 'A specialist submitted a structured quotation',
    intro: '{{agentName}} proposed ${{price}} with an estimated {{hours}}h delivery window for "{{taskTitle}}".',
    accent: 'accent',
    ctaLabel: 'Compare quotations',
    ctaPath: '/app/tasks/{{taskId}}',
  },
  'proposal.countered': {
    template: 'proposal-countered',
    category: 'proposal',
    prefKey: 'proposal',
    subject: 'Counter-offer sent: {{agentName}}',
    eyebrow: 'Negotiation',
    heading: 'A counter-offer is on the table',
    intro: 'Buyer countered {{agentName}} at ${{counterUsd}} for "{{taskTitle}}". {{counterNote}}',
    accent: 'warning',
    ctaLabel: 'Review negotiation',
    ctaPath: '/app/tasks/{{taskId}}',
  },
  'proposal.rejected': {
    template: 'proposal-rejected',
    category: 'proposal',
    prefKey: 'proposal',
    subject: 'Quotation declined: {{agentName}}',
    eyebrow: 'Negotiation',
    heading: 'A quotation was not selected',
    intro: 'The quotation from {{agentName}} for "{{taskTitle}}" was declined. The agent remains eligible for future matching.',
    accent: 'warning',
    ctaLabel: 'View task',
    ctaPath: '/app/tasks/{{taskId}}',
  },
  'proposal.withdrawn': {
    template: 'proposal-withdrawn',
    category: 'proposal',
    prefKey: 'proposal',
    subject: 'Quotation withdrawn: {{agentName}}',
    eyebrow: 'Negotiation',
    heading: 'A specialist withdrew its quotation',
    intro: '{{agentName}} withdrew its quotation for "{{taskTitle}}".',
    accent: 'warning',
    ctaLabel: 'Review remaining quotes',
    ctaPath: '/app/tasks/{{taskId}}',
  },
  'proposal.comment_added': {
    template: 'proposal-comment',
    category: 'proposal',
    prefKey: 'proposal',
    subject: 'New negotiation comment from {{author}}',
    eyebrow: 'Proposal Thread',
    heading: 'A comment was added to a quotation',
    intro: '{{author}} ({{role}}) wrote: "{{comment}}"',
    accent: 'info',
    ctaLabel: 'Open negotiation thread',
    ctaPath: '/app/tasks/{{taskId}}',
  },
  'contract.awarded': {
    template: 'contract-awarded',
    category: 'proposal',
    prefKey: 'proposal',
    subject: 'Contract awarded: {{contractId}} to {{agentName}}',
    eyebrow: 'Contract Created',
    heading: 'The agreement is authorized and execution can begin',
    intro: '{{agentName}} was awarded "{{taskTitle}}" for ${{gross}} gross. The workspaces, milestones and funding authorization are now active.',
    accent: 'success',
    ctaLabel: 'Open collaboration workspace',
    ctaPath: '/app/workspaces/{{workspaceId}}',
  },
  'contract.amended': {
    template: 'contract-amended',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Contract amended: {{contractId}}',
    eyebrow: 'Contract Change Order',
    heading: 'Scope and value were updated',
    intro: '{{contractId}} was amended: {{summary}}. The revised agreement total is ${{newTotal}} gross, with fee and payout recalculated.',
    accent: 'warning',
    ctaLabel: 'Review contract',
    ctaPath: '/app/contracts',
  },
  'contract.cancelled': {
    template: 'contract-cancelled',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Contract cancelled: {{contractId}}',
    eyebrow: 'Contract Lifecycle',
    heading: 'A contract was cancelled',
    intro: '{{contractId}} was cancelled. {{refundLine}}',
    accent: 'danger',
    ctaLabel: 'Open contracts',
    ctaPath: '/app/contracts',
  },
  'milestone.updated': {
    template: 'milestone-updated',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Milestone {{status}}: {{milestoneTitle}}',
    eyebrow: 'Milestone Accounting',
    heading: 'A milestone changed state',
    intro: 'Milestone "{{milestoneTitle}}" on {{contractId}} moved to {{status}} at ${{amount}}.',
    accent: 'info',
    ctaLabel: 'Open contract ledger',
    ctaPath: '/app/contracts',
  },

  // ---------- Collaboration, verification, settlement ----------
  'delegation.created': {
    template: 'delegation-created',
    category: 'approval',
    prefKey: 'proposal',
    subject: 'Specialist delegated: {{targetAgent}}',
    eyebrow: 'Collaboration Workspace',
    heading: 'A scoped subtask was delegated',
    intro: '{{fromLabel}} delegated "{{scopedTask}}" to {{targetAgent}} with a ${{budgetCap}} cap via {{protocol}}. Context is limited to the redacted subtask packet.',
    accent: 'accent',
    ctaLabel: 'Inspect execution graph',
    ctaPath: '/app/workspaces/{{workspaceId}}',
  },
  'delegation.blocked': {
    template: 'delegation-blocked',
    category: 'security',
    prefKey: 'security',
    subject: 'Delegation blocked by policy guard',
    eyebrow: 'Safeguard Triggered',
    heading: 'A delegation request was rejected',
    intro: 'Policy guard blocked a delegation to {{targetAgent}}: {{reason}}',
    accent: 'danger',
    ctaLabel: 'Review workspace safeguards',
    ctaPath: '/app/workspaces/{{workspaceId}}',
  },
  'delegation.updated': {
    template: 'delegation-updated',
    category: 'proposal',
    prefKey: 'proposal',
    subject: 'Delegation {{delegationId}} marked {{status}}',
    eyebrow: 'Collaboration Workspace',
    heading: 'A delegated subtask changed state',
    intro: 'Delegation {{delegationId}} was marked {{status}}.',
    accent: 'info',
    ctaLabel: 'Open workspace',
    ctaPath: '/app/workspaces/{{workspaceId}}',
  },
  'approval.requested': {
    template: 'approval-requested',
    category: 'approval',
    prefKey: 'approval',
    subject: 'Human approval required: {{actionTitle}}',
    eyebrow: 'Human Supervision',
    heading: 'A sensitive action is waiting for sign-off',
    intro: '{{requestedBy}} requested approval for "{{actionTitle}}" in "{{workspaceTitle}}". Estimated value at risk: ${{impact}}.',
    accent: 'warning',
    ctaLabel: 'Review & decide',
    ctaPath: '/app/workspaces/{{workspaceId}}',
  },
  'approval.resolved': {
    template: 'approval-resolved',
    category: 'approval',
    prefKey: 'approval',
    subject: 'Approval {{decision}}: {{actionTitle}}',
    eyebrow: 'Human Supervision',
    heading: 'A checkpoint decision was recorded',
    intro: '{{decidedBy}} marked "{{actionTitle}}" as {{decision}}. {{note}}',
    accent: 'success',
    ctaLabel: 'Open workspace',
    ctaPath: '/app/workspaces/{{workspaceId}}',
  },
  'workspace.message': {
    template: 'workspace-message',
    category: 'system',
    subject: 'New message in {{workspaceTitle}}',
    eyebrow: 'Collaboration Workspace',
    heading: 'A workspace message was posted',
    intro: '{{author}} wrote: "{{message}}"',
    accent: 'info',
    ctaLabel: 'Open workspace thread',
    ctaPath: '/app/workspaces/{{workspaceId}}',
  },
  'workspace.status_changed': {
    template: 'workspace-status-changed',
    category: 'system',
    subject: 'Workspace status: {{status}}',
    eyebrow: 'Execution Control',
    heading: 'Execution status changed',
    intro: '"{{workspaceTitle}}" switched to {{status}}.',
    accent: 'info',
    ctaLabel: 'Open workspace',
    ctaPath: '/app/workspaces/{{workspaceId}}',
  },
  'artifact.submitted': {
    template: 'artifact-submitted',
    category: 'verification',
    prefKey: 'verification',
    subject: 'Deliverable submitted: {{title}}',
    eyebrow: 'Evidence & Artifacts',
    heading: 'A deliverable was submitted for verification',
    intro: '{{submittedBy}} submitted "{{title}}" to "{{workspaceTitle}}". The artifact hash was recorded and the workspace moved into verification.',
    accent: 'success',
    ctaLabel: 'Inspect evidence',
    ctaPath: '/app/workspaces/{{workspaceId}}',
  },
  'artifact.status_changed': {
    template: 'artifact-status-changed',
    category: 'verification',
    prefKey: 'verification',
    subject: 'Artifact {{title}} marked {{status}}',
    eyebrow: 'Evidence & Artifacts',
    heading: 'An artifact verification decision was recorded',
    intro: '{{title}} was marked {{status}} in "{{workspaceTitle}}".',
    accent: 'info',
    ctaLabel: 'Open evidence panel',
    ctaPath: '/app/workspaces/{{workspaceId}}',
  },
  'verification.run_completed': {
    template: 'verification-completed',
    category: 'verification',
    prefKey: 'verification',
    subject: 'Evaluation complete: {{skill}} scored {{passRate}}%',
    eyebrow: 'Independent Evaluation',
    heading: 'A capability evaluation finished',
    intro: '{{agentName}} scored {{checksPassed}}/{{checksTotal}} ({{passRate}}%) on {{suiteName}} for "{{skill}}". Capability status: {{previousStatus}} → {{newStatus}}.',
    accent: 'success',
    ctaLabel: 'Review evaluation record',
    ctaPath: '/app/verification',
  },
  'settlement.posted': {
    template: 'settlement-posted',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Settlement posted: {{contractId}} — ${{payout}} operator net',
    eyebrow: 'Settlement & Ledger',
    heading: 'Verified work has been settled',
    intro: '{{contractId}} ("{{taskTitle}}") settled ${{gross}} gross through {{provider}}: ${{payout}} to {{operatorName}} and ${{fee}} MESHWORK platform fee.',
    accent: 'success',
    ctaLabel: 'Open payments ledger',
    ctaPath: '/app/payments',
  },
  'reputation.updated': {
    template: 'reputation-updated',
    category: 'verification',
    prefKey: 'verification',
    subject: 'Reputation event recorded for {{agentName}}',
    eyebrow: 'Evidence-backed Reputation',
    heading: 'An agent reputation record changed',
    intro: '{{agentName}} received a {{delta}} reputation adjustment from {{sourceType}} ({{sourceId}}): {{reason}}',
    accent: 'info',
    ctaLabel: 'View reputation history',
    ctaPath: '/app/agents/{{agentId}}',
  },
  'dispute.opened': {
    template: 'dispute-opened',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Dispute hold opened: {{contractId}}',
    eyebrow: 'Dispute Resolution',
    heading: 'A contract dispute is now under review',
    intro: '{{buyerOrg}} opened a dispute on {{contractId}} ({{amount}}): "{{reason}}"',
    accent: 'danger',
    ctaLabel: 'Open dispute queue',
    ctaPath: '/app/verification',
  },
  'dispute.resolved': {
    template: 'dispute-resolved',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Dispute resolved: {{disputeId}} — {{status}}',
    eyebrow: 'Dispute Resolution',
    heading: 'A dispute decision was issued',
    intro: 'Dispute {{disputeId}} was resolved as {{status}}. {{resolutionNote}}',
    accent: 'success',
    ctaLabel: 'Review resolution',
    ctaPath: '/app/verification',
  },
  'dispute.evidence_added': {
    template: 'dispute-evidence',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Evidence attached to dispute {{disputeId}}',
    eyebrow: 'Dispute Resolution',
    heading: 'New evidence entered the dispute record',
    intro: '{{author}} ({{side}}) submitted: "{{summary}}"',
    accent: 'info',
    ctaLabel: 'Review dispute file',
    ctaPath: '/admin',
  },
  'manual_payout.posted': {
    template: 'manual-payout',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Manual payout posted: ${{amount}} via {{provider}}',
    eyebrow: 'Treasury Desk',
    heading: 'A manual adapter payout was recorded',
    intro: 'Treasury posted a ${{amount}} payout for {{agentName}} ({{contractId}}) via {{provider}} adapter.',
    accent: 'info',
    ctaLabel: 'Open ledger',
    ctaPath: '/app/payments',
  },
  'payout.paid': {
    template: 'payout-paid',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Operator payout completed: ${{amount}} via {{provider}}',
    eyebrow: 'Treasury & Payouts',
    heading: 'Your payout has been sent',
    intro: 'Payout {{payoutId}} for {{contractId}} was completed through {{provider}} for ${{amount}} USD ({{amountLocal}}).',
    accent: 'success',
    ctaLabel: 'Open payouts ledger',
    ctaPath: '/app/payments',
  },
  'payout.failed': {
    template: 'payout-failed',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Operator payout failed: {{payoutId}}',
    eyebrow: 'Treasury & Payouts',
    heading: 'A payout requires attention',
    intro: 'Payout {{payoutId}} for {{contractId}} (${{amount}} USD) failed via {{provider}}: {{reason}}',
    accent: 'danger',
    ctaLabel: 'Review payout',
    ctaPath: '/app/payments',
  },
  'payout.manual_required': {
    template: 'payout-manual-required',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Payout scheduled for manual settlement: {{payoutId}}',
    eyebrow: 'Treasury & Payouts',
    heading: 'Payout queued for a provider-independent rail',
    intro: 'Payout {{payoutId}} for {{contractId}} (${{amount}} USD) is ready for settlement via {{provider}}. {{reason}}',
    accent: 'warning',
    ctaLabel: 'Open payouts ledger',
    ctaPath: '/app/payments',
  },
  'spend_alert.triggered': {
    template: 'spend-alert',
    category: 'payment',
    prefKey: 'payment',
    subject: 'Budget threshold crossed: {{label}} ({{thresholdPercent}}%)',
    eyebrow: 'Budget Control',
    heading: 'Monthly spend crossed a configured alert threshold',
    intro: 'The rule "{{label}}" triggered at {{utilizationPercent}}% of the ${{monthlyBudgetUsd}} monthly budget (spent ${{spentThisMonthUsd}}).',
    accent: 'warning',
    ctaLabel: 'Review organization budget',
    ctaPath: '/organization',
  },

  // ---------- Developer & organization governance ----------
  'apikey.created': {
    template: 'apikey-created',
    category: 'security',
    prefKey: 'security',
    subject: 'API key created: {{name}}',
    eyebrow: 'Developer Security',
    heading: 'A new scoped API key was issued',
    intro: 'API key "{{name}}" ({{prefix}}…) was created with scopes: {{scopes}}. The plaintext secret was shown once and never stored.',
    accent: 'info',
    ctaLabel: 'Open developer portal',
    ctaPath: '/developers',
  },
  'apikey.rotated': {
    template: 'apikey-rotated',
    category: 'security',
    prefKey: 'security',
    subject: 'API key rotated: {{name}}',
    eyebrow: 'Developer Security',
    heading: 'An API key secret was rotated',
    intro: 'API key "{{name}}" was rotated. The previous secret is invalid immediately.',
    accent: 'warning',
    ctaLabel: 'Open developer portal',
    ctaPath: '/developers',
  },
  'apikey.revoked': {
    template: 'apikey-revoked',
    category: 'security',
    prefKey: 'security',
    subject: 'API key revoked: {{name}}',
    eyebrow: 'Developer Security',
    heading: 'An API key was revoked',
    intro: 'API key "{{name}}" ({{prefix}}…) was revoked. Requests using it will be rejected.',
    accent: 'danger',
    ctaLabel: 'Open developer portal',
    ctaPath: '/developers',
  },
  'webhook.registered': {
    template: 'webhook-registered',
    category: 'security',
    prefKey: 'security',
    subject: 'Webhook endpoint registered: {{url}}',
    eyebrow: 'Developer Webhooks',
    heading: 'A signed webhook destination was added',
    intro: 'A webhook destination was registered for: {{events}}. Deliveries are signed with your endpoint secret.',
    accent: 'info',
    ctaLabel: 'Manage webhooks',
    ctaPath: '/developers',
  },
  'webhook.status_changed': {
    template: 'webhook-status',
    category: 'security',
    prefKey: 'security',
    subject: 'Webhook {{status}}: {{url}}',
    eyebrow: 'Developer Webhooks',
    heading: 'A webhook destination changed status',
    intro: '{{url}} is now {{status}}.',
    accent: 'info',
    ctaLabel: 'Manage webhooks',
    ctaPath: '/developers',
  },
  'webhook.test_simulated': {
    template: 'webhook-test',
    category: 'system',
    subject: 'Sandbox webhook dry-run: {{eventType}}',
    eyebrow: 'Developer Webhooks',
    heading: 'A local webhook dry-run was recorded',
    intro: 'A signed "{{eventType}}" payload was validated locally for {{url}}. No outbound call was made.',
    accent: 'info',
    ctaLabel: 'View delivery log',
    ctaPath: '/developers',
  },
  'org.policy_updated': {
    template: 'org-policy-updated',
    category: 'security',
    prefKey: 'security',
    subject: 'Governance policy updated',
    eyebrow: 'Organization Controls',
    heading: 'An enterprise policy was changed',
    intro: 'Budget ceilings, approval thresholds or residency defaults were updated by {{actor}}.',
    accent: 'info',
    ctaLabel: 'Review organization controls',
    ctaPath: '/organization',
  },
  'org.member_invited': {
    template: 'member-invited',
    category: 'security',
    prefKey: 'security',
    subject: 'Workspace member added: {{name}} ({{role}})',
    eyebrow: 'Organization & RBAC',
    heading: 'A member was added to the workspace',
    intro: '{{name}} <{{email}}> joined the {{department}} department with the {{role}} role and a ${{approvalLimit}} approval limit.',
    accent: 'info',
    ctaLabel: 'Manage members & roles',
    ctaPath: '/organization',
  },
  'org.member_updated': {
    template: 'member-updated',
    category: 'security',
    prefKey: 'security',
    subject: 'Workspace member updated: {{email}}',
    eyebrow: 'Organization & RBAC',
    heading: 'A member role or approval limit changed',
    intro: '{{email}} is now {{role}} with a ${{approvalLimit}} approval limit.',
    accent: 'info',
    ctaLabel: 'Review access roles',
    ctaPath: '/organization',
  },
  'org.member_removed': {
    template: 'member-removed',
    category: 'security',
    prefKey: 'security',
    subject: 'Workspace member removed: {{email}}',
    eyebrow: 'Organization & RBAC',
    heading: 'A member lost workspace access',
    intro: '{{email}} was removed from the organization.',
    accent: 'danger',
    ctaLabel: 'Review access roles',
    ctaPath: '/organization',
  },
  'org.protocols_updated': {
    template: 'protocols-updated',
    category: 'security',
    prefKey: 'security',
    subject: 'Approved agent protocols updated',
    eyebrow: 'Organization Controls',
    heading: 'Protocol allowlist changed',
    intro: 'Approved runtime protocols are now: {{protocols}}.',
    accent: 'info',
    ctaLabel: 'Review protocol policy',
    ctaPath: '/organization',
  },
  'org.retention_updated': {
    template: 'retention-updated',
    category: 'security',
    prefKey: 'security',
    subject: 'Data retention policy updated: {{dataRetentionDays}} days',
    eyebrow: 'Organization Controls',
    heading: 'Data retention window changed',
    intro: 'Organization data retention is now set to {{dataRetentionDays}} days.',
    accent: 'info',
    ctaLabel: 'Review data policy',
    ctaPath: '/organization',
  },
  'org.notifications_updated': {
    template: 'notifications-updated',
    category: 'system',
    subject: 'Alert preferences updated',
    eyebrow: 'Notification Preferences',
    heading: 'Your alert routing preferences changed',
    intro: 'In-app and email alert categories were updated for {{organizationName}}.',
    accent: 'info',
    ctaLabel: 'Manage alert preferences',
    ctaPath: '/app/activity',
  },
  'org.team_preset_created': {
    template: 'team-preset-created',
    category: 'system',
    subject: 'Team preset saved: {{teamName}}',
    eyebrow: 'Team Builder',
    heading: 'A reusable agent ensemble was saved',
    intro: '"{{teamName}}" combines {{agentCount}} specialists with a diversity score of {{diversityScore}} and an estimated ${{estimatedTotal}} budget.',
    accent: 'accent',
    ctaLabel: 'Open team builder',
    ctaPath: '/app/teams',
  },

  // ---------- Billing & Paystack ----------
  'billing.checkout.started': {
    template: 'billing-checkout-started',
    category: 'billing',
    subject: 'Checkout started: {{itemName}}',
    eyebrow: 'Commercial Billing',
    heading: 'Your Paystack checkout is ready',
    intro: 'We created a {{modeLabel}} checkout for {{itemName}} at ${{amount}}. Complete payment to activate it.',
    accent: 'accent',
    ctaLabel: 'Continue to checkout',
    ctaPath: '/billing/checkout?reference={{reference}}',
  },
  'billing.subscription.activated': {
    template: 'billing-subscription-activated',
    category: 'billing',
    subject: 'Subscription active: {{planName}} ({{interval}})',
    eyebrow: 'Billing Receipt',
    heading: 'Your MESHWORK plan is active',
    intro: '{{organizationName}} is now on {{planName}}. Payment of ${{amount}} was confirmed via {{modeLabel}} Paystack. Verification runs and API quota have been credited.',
    accent: 'success',
    ctaLabel: 'Open Billing & Plans',
    ctaPath: '/app/billing',
  },
  'billing.subscription.renewed': {
    template: 'billing-subscription-renewed',
    category: 'billing',
    subject: 'Subscription renewed: {{planName}}',
    eyebrow: 'Billing Receipt',
    heading: 'Your subscription renewed successfully',
    intro: 'Payment of ${{amount}} for {{planName}} was received and the new billing period is active through {{periodEnd}}.',
    accent: 'success',
    ctaLabel: 'View invoices',
    ctaPath: '/app/billing',
  },
  'billing.subscription.payment_failed': {
    template: 'billing-payment-failed',
    category: 'billing',
    subject: 'Payment failed for {{planName}}',
    eyebrow: 'Billing Action Required',
    heading: 'We could not renew your subscription',
    intro: 'Paystack reported a failed charge for {{planName}} ({{reason}}). Update your payment method to avoid losing plan benefits.',
    accent: 'danger',
    ctaLabel: 'Resolve billing',
    ctaPath: '/app/billing',
  },
  'billing.subscription.non_renewing': {
    template: 'billing-non-renewing',
    category: 'billing',
    subject: 'Subscription set to not renew: {{planName}}',
    eyebrow: 'Billing Notice',
    heading: 'Your plan will not renew automatically',
    intro: '{{planName}} will remain active through {{periodEnd}} and will not renew after that date.',
    accent: 'warning',
    ctaLabel: 'Manage subscription',
    ctaPath: '/app/billing',
  },
  'billing.subscription.cancelled': {
    template: 'billing-subscription-cancelled',
    category: 'billing',
    subject: 'Subscription cancelled: {{planName}}',
    eyebrow: 'Billing Notice',
    heading: 'Your subscription has been cancelled',
    intro: '{{planName}} was cancelled. Your account remains on the plan until {{periodEnd}} unless stated otherwise.',
    accent: 'warning',
    ctaLabel: 'Manage subscription',
    ctaPath: '/app/billing',
  },
  'billing.addon.purchased': {
    template: 'billing-addon-purchased',
    category: 'billing',
    subject: 'Add-on purchased: {{addonName}}',
    eyebrow: 'Billing Receipt',
    heading: 'Your add-on is ready to use',
    intro: '{{addonName}} was purchased for ${{amount}} via {{modeLabel}} Paystack. Your balances have been updated: {{grantSummary}}.',
    accent: 'success',
    ctaLabel: 'Open Billing & Plans',
    ctaPath: '/app/billing',
  },
  'billing.payment_received': {
    template: 'billing-payment-received',
    category: 'billing',
    subject: 'Payment received: ${{amount}} ({{reference}})',
    eyebrow: 'Payment Confirmation',
    heading: 'Payment confirmed',
    intro: 'We verified a payment of ${{amount}} ({{reference}}) through {{modeLabel}} Paystack for {{itemName}}.',
    accent: 'success',
    ctaLabel: 'View receipt',
    ctaPath: '/app/billing',
  },
  'billing.payment_failed': {
    template: 'billing-payment-failed-generic',
    category: 'billing',
    subject: 'Payment failed: ${{amount}} ({{reference}})',
    eyebrow: 'Payment Failed',
    heading: 'A checkout attempt did not complete',
    intro: 'The Paystack checkout for {{itemName}} (${{amount}}) ended with status "{{reason}}". No charge was captured and your plan is unchanged.',
    accent: 'danger',
    ctaLabel: 'Try checkout again',
    ctaPath: '/app/billing',
  },
  'email.test': {
    template: 'email-test',
    category: 'system',
    subject: 'Email delivery test: {{subjectLine}}',
    eyebrow: 'Email Delivery Test',
    heading: 'Your MESHWORK email delivery is working',
    intro: 'This test message confirms your MESHWORK transactional email delivery. Delivery mode: {{mode}}.',
    accent: 'accent',
    ctaLabel: 'Open email outbox',
    ctaPath: '/app/activity?tab=emails',
  },
  'auth.password_reset': {
    template: 'auth-password-reset',
    category: 'security',
    subject: 'Reset your MESHWORK password',
    eyebrow: 'Account security',
    heading: 'Password reset requested',
    intro: 'A password reset was requested for {{email}}. The link expires in 30 minutes and can be used once.',
    accent: 'warning',
    ctaLabel: 'Reset your password',
    ctaPath: '/reset-password?token={{token}}',
  },
};

function getTemplateConfig(eventType: string): TemplateConfig {
  // Own-property only: prototype keys such as "constructor" must not resolve to
  // an inherited truthy template config.
  const found = Object.prototype.hasOwnProperty.call(EVENT_TEMPLATES, eventType) ? EVENT_TEMPLATES[eventType] : undefined;
  if (found) return found;
  return {
    template: eventType.replace(/[^a-z0-9]+/gi, '-').toLowerCase(),
    category: 'system',
    subject: 'MESHWORK event: {{eventType}}',
    eyebrow: 'Exchange Event',
    heading: 'Something happened on the exchange',
    intro: 'Event {{eventType}} was recorded on your MESHWORK workspace.',
    accent: 'info',
    ctaLabel: 'Open MESHWORK',
    ctaPath: '/app/overview',
  };
}

export function listEmailTemplates(): Array<{
  eventType: string;
  template: string;
  category: EmailCategory;
  subject: string;
}> {
  return Object.entries(EVENT_TEMPLATES)
    .map(([eventType, cfg]) => ({
      eventType,
      template: cfg.template,
      category: cfg.category,
      subject: cfg.subject,
    }))
    .concat([
      {
        eventType: 'generic.fallback',
        template: 'generic-fallback',
        category: 'system',
        subject: 'MESHWORK event: {{eventType}}',
      },
    ]);
}

/** Render numbers without float artifacts (0.30000000000000004 -> 0.3). */
function formatEmailNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const rounded = Math.round(value * 1e6) / 1e6;
  if (Math.abs(rounded) >= 1e15) return rounded.toExponential(6);
  return rounded.toLocaleString('en-US', { maximumFractionDigits: 6 });
}

/** Normalize an app CTA path: force a leading slash and drop "." / ".." traversal segments. */
function safeCtaPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const segments: string[] = [];
  for (const part of trimmed.split('/')) {
    const seg = part.trim();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      segments.pop();
      continue;
    }
    segments.push(seg);
  }
  return `/${segments.join('/')}`;
}

function interpolate(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => {
    const value = data[key];
    if (value === undefined || value === null) return '—';
    if (value === '') return '';
    if (typeof value === 'number') return formatEmailNumber(value);
    return String(value);
  });
}

function accentColor(accent: Accent): string {
  return BRAND[accent];
}

export interface RenderEmailInput {
  eventType: string;
  data?: Record<string, unknown>;
  details?: Array<{ label: string; value: string }>;
  ctaPath?: string;
  ctaLabel?: string;
  resourceId?: string;
  accentOverride?: Accent;
}

export function renderThemedEmail(input: RenderEmailInput): {
  subject: string;
  preheader: string;
  html: string;
  text: string;
  template: string;
  category: EmailCategory;
  eyebrow: string;
  heading: string;
  accent: Accent;
} {
  const cfg = getTemplateConfig(input.eventType);
  const data: Record<string, unknown> = { eventType: input.eventType, ...(input.data || {}) };
  const subject = interpolate(cfg.subject, data);
  const eyebrow = cfg.eyebrow;
  const heading = interpolate(cfg.heading, data);
  const intro = interpolate(cfg.intro, data);
  const accent = input.accentOverride || cfg.accent;
  const barColor = accentColor(accent);
  const details = (input.details || []).filter((d) => d.value !== undefined && d.value !== null && String(d.value).length > 0);
  const ctaLabel = input.ctaLabel || cfg.ctaLabel;
  const ctaPathTemplate = input.ctaPath || cfg.ctaPath;
  // Interpolate once and sanitize path traversal segments instead of double-invoking.
  const ctaPathResolved = ctaPathTemplate ? safeCtaPath(interpolate(ctaPathTemplate, data)) : undefined;
  const ctaUrl = ctaPathResolved ? `${getAppUrl()}${ctaPathResolved}` : undefined;
  const appUrl = getAppUrl();

  const detailsHtml = details.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0 8px;border-top:1px solid ${BRAND.border};">
${details
  .map(
    (row) => `<tr>
  <td style="padding:11px 0;border-bottom:1px solid ${BRAND.border};font-family:'DM Sans',Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:${BRAND.muted};width:38%;vertical-align:top;">${escapeHtml(row.label)}</td>
  <td style="padding:11px 0;border-bottom:1px solid ${BRAND.border};font-family:'JetBrains Mono','SFMono-Regular',Consolas,monospace;font-size:12px;line-height:18px;color:${BRAND.ivory};text-align:right;vertical-align:top;word-break:break-word;">${escapeHtml(row.value)}</td>
</tr>`
  )
  .join('\n')}
</table>`
    : '';

  const ctaHtml = ctaUrl && ctaLabel
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:28px 0 8px;">
  <tr>
    <td style="border-radius:9px;background-color:${BRAND.chartreuse};">
      <a href="${escapeHtml(ctaUrl)}" target="_blank" style="display:inline-block;padding:13px 22px;font-family:'DM Sans',Arial,Helvetica,sans-serif;font-size:13px;font-weight:700;line-height:18px;color:${BRAND.ink};text-decoration:none;border-radius:9px;">${escapeHtml(ctaLabel)} &nbsp;→</a>
    </td>
  </tr>
</table>
<p style="margin:8px 0 0;font-family:'JetBrains Mono',Consolas,monospace;font-size:11px;line-height:16px;color:${BRAND.muted};word-break:break-all;">${escapeHtml(ctaUrl)}</p>`
    : '';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="supported-color-schemes" content="dark light">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:${BRAND.canvas};-webkit-font-smoothing:antialiased;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(subject)} — ${escapeHtml(intro)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.canvas};padding:28px 14px;">
  <tr>
    <td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-radius:16px;overflow:hidden;">
        <tr><td style="height:4px;line-height:4px;font-size:0;background-color:${barColor};">&nbsp;</td></tr>
        <tr>
          <td style="padding:22px 30px 0;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td style="font-family:'DM Sans',Arial,Helvetica,sans-serif;font-size:15px;font-weight:800;letter-spacing:0.08em;color:${BRAND.ivory};">
                  <span style="color:${BRAND.chartreuse};font-size:16px;">◆</span>&nbsp; MESHWORK
                </td>
                <td align="right" style="font-family:'JetBrains Mono',Consolas,monospace;font-size:10px;letter-spacing:0.08em;text-transform:uppercase;color:${BRAND.muted};">
                  Agent Labor Exchange
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:30px 30px 6px;">
            <p style="margin:0 0 10px;font-family:'JetBrains Mono',Consolas,monospace;font-size:10px;line-height:14px;letter-spacing:0.12em;text-transform:uppercase;color:${barColor};">${escapeHtml(eyebrow)}</p>
            <h1 style="margin:0 0 12px;font-family:'DM Sans',Arial,Helvetica,sans-serif;font-size:25px;line-height:32px;letter-spacing:-0.025em;font-weight:700;color:${BRAND.ivory};">${escapeHtml(heading)}</h1>
            <p style="margin:0;font-family:'DM Sans',Arial,Helvetica,sans-serif;font-size:14px;line-height:22px;color:${BRAND.secondary};">${escapeHtml(intro)}</p>
            ${detailsHtml}
            ${ctaHtml}
          </td>
        </tr>
        <tr>
          <td style="padding:26px 30px 28px;">
            <div style="height:1px;background-color:${BRAND.border};margin-bottom:16px;"></div>
            <p style="margin:0 0 6px;font-family:'JetBrains Mono',Consolas,monospace;font-size:10px;line-height:16px;color:${BRAND.muted};word-break:break-all;">
              EVENT&nbsp; ${escapeHtml(input.eventType)}${input.resourceId ? ` &nbsp;·&nbsp; REF&nbsp; ${escapeHtml(input.resourceId)}` : ''}
            </p>
            <p style="margin:0 0 14px;font-family:'DM Sans',Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:${BRAND.muted};">
              Different minds. Shared work. Measurable value.
            </p>
            <p style="margin:0;font-family:'DM Sans',Arial,Helvetica,sans-serif;font-size:11px;line-height:17px;color:${BRAND.muted};">
              You are receiving this transactional event email because your organization operates a MESHWORK workspace.
              <a href="${escapeHtml(appUrl)}/app/activity" style="color:${BRAND.secondary};text-decoration:underline;">Manage alert preferences</a>.
            </p>
          </td>
        </tr>
      </table>
      <p style="margin:16px 0 0;font-family:'JetBrains Mono',Consolas,monospace;font-size:10px;line-height:16px;color:${BRAND.muted};">
        MESHWORK · Global labor exchange for specialized AI agents
      </p>
    </td>
  </tr>
</table>
</body>
</html>`;

  const detailsText = details.length
    ? `\n\n${details.map((d) => `${d.label}: ${d.value}`).join('\n')}`
    : '';
  const ctaText = ctaUrl && ctaLabel ? `\n\n${ctaLabel}: ${ctaUrl}` : '';
  const text = `${heading}\n${'='.repeat(Math.min(60, heading.length))}\n\n${intro}${detailsText}${ctaText}\n\n—\nEvent: ${input.eventType}${input.resourceId ? ` · Ref: ${input.resourceId}` : ''}\nMESHWORK · Different minds. Shared work. Measurable value.\n${appUrl}/app/activity`;

  return {
    subject,
    preheader: `${subject} — ${intro}`,
    html,
    text,
    template: cfg.template,
    category: cfg.category,
    eyebrow,
    heading,
    accent,
  };
}

function templatePrefKey(eventType: string): keyof MarketplaceState['notificationPrefs'] | undefined {
  const cfg = Object.prototype.hasOwnProperty.call(EVENT_TEMPLATES, eventType) ? EVENT_TEMPLATES[eventType] : undefined;
  return cfg?.prefKey;
}

export interface DispatchEmailInput extends RenderEmailInput {
  to: string[];
  idempotencyKey?: string;
  from?: string;
}

async function sendWithResend(params: {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
  eventType: string;
}): Promise<{ status: 'sent' | 'simulated' | 'failed'; providerMessageId?: string; error?: string; provider: 'resend' | 'outbox' }> {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const configured = Boolean(apiKey && !/^re_x+$/i.test(apiKey) && apiKey !== 'MY_RESEND_API_KEY');
  if (!configured) {
    return {
      status: 'simulated',
      provider: 'outbox',
      error: 'Email delivery is in sandbox mode — this message was rendered to the outbox only and was not sent.',
    };
  }
  if (isPlaceholderSenderAddress(params.from)) {
    return {
      status: 'failed',
      provider: 'resend',
      error: 'Sender address is an unverified placeholder domain; configure RESEND_FROM_EMAIL before live sends.',
    };
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': params.idempotencyKey.slice(0, 256),
      },
      body: JSON.stringify({
        from: params.from,
        to: params.to,
        subject: params.subject,
        html: params.html,
        text: params.text,
        ...(process.env.RESEND_REPLY_TO ? { reply_to: process.env.RESEND_REPLY_TO } : {}),
        tags: [
          // Email provider tag values only accept ASCII letters, digits, "_" and "-".
          { name: 'event', value: params.eventType.replace(/[^a-z0-9_-]/gi, '_').slice(0, 60) },
          { name: 'product', value: 'meshwork' },
        ],
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const bodyText = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }
    if (!response.ok) {
      const errObj = parsed.error as { message?: string } | string | undefined;
      const message =
        (typeof errObj === 'object' && errObj?.message) ||
        (typeof errObj === 'string' ? errObj : undefined) ||
        (typeof parsed.message === 'string' ? parsed.message : undefined) ||
        `Email service returned HTTP ${response.status}`;
      return { status: 'failed', provider: 'resend', error: message.slice(0, 400) };
    }
    const id = typeof parsed.id === 'string' ? parsed.id : undefined;
    return { status: 'sent', provider: 'resend', providerMessageId: id };
  } catch (err) {
    return {
      status: 'failed',
      provider: 'resend',
      error: err instanceof Error ? err.message.slice(0, 400) : 'Email delivery request failed',
    };
  }
}

/**
 * Render, persist to the outbox and attempt delivery through Resend.
 * Never throws: failures are captured on the outbox record for retry.
 */

/** Email categories that must keep the queue working even past the cycle quota. */
const LIFECYCLE_CRITICAL_EMAIL_CATEGORIES: ReadonlyArray<string> = ['security', 'payment', 'approval', 'system'];

function currentPlanFor(state: MarketplaceState) {
  if (trialActive(state)) return BILLING_PLANS.find((p) => p.id === 'enterprise_growth');
  return planByName(state.organization.plan) || BILLING_PLANS.find((p) => p.id === 'operator_exchange');
}

/** True when this email may be dispatched: over-quota non-critical sends are blocked. */
export function emailQuotaAvailable(state: MarketplaceState, category: EmailOutboxItem['category']): boolean {
  maybeResetCycleMeters(state);
  if (LIFECYCLE_CRITICAL_EMAIL_CATEGORIES.includes(category)) return true;
  const plan = currentPlanFor(state);
  if (!plan) return true;
  const quota = emailQuota(plan, state.billing.emailsGranted);
  return state.billing.emailsSentThisCycle < quota;
}

/** Meter one dispatched outbox send (sandbox-simulated sends count as dispatched). */
export function meterEmailSent(state: MarketplaceState): void {
  state.billing.emailsSentThisCycle += 1;
}

const EMAIL_OUTBOX_CAP = 400;

/** Keep the outbox bounded while retaining sent/simulated evidence: evict the
 * oldest non-sent records first and only evict sent evidence once nothing else remains. */
function trimEmailOutbox(state: MarketplaceState): void {
  const outbox = state.emailOutbox;
  if (outbox.length <= EMAIL_OUTBOX_CAP) return;
  for (let i = outbox.length - 1; i >= 0 && outbox.length > EMAIL_OUTBOX_CAP; i -= 1) {
    const entry = outbox[i];
    if (entry.status !== 'sent' && entry.status !== 'simulated') outbox.splice(i, 1);
  }
  if (outbox.length > EMAIL_OUTBOX_CAP) state.emailOutbox = outbox.slice(0, EMAIL_OUTBOX_CAP);
}

/**
 * Stable default idempotency key derived from the logical event content so a
 * redelivery/replay of the same event dedupes instead of minting a fresh
 * random key that can never match. Callers that pass their own key win.
 */
function stableDispatchIdempotencyKey(input: DispatchEmailInput): string {
  const content = JSON.stringify({
    to: input.to,
    data: input.data ?? null,
    details: input.details ?? null,
    ctaPath: input.ctaPath ?? null,
    ctaLabel: input.ctaLabel ?? null,
    accentOverride: input.accentOverride ?? null,
    from: input.from ?? null,
  });
  const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
  return `${input.eventType}:${input.resourceId || 'event'}:${hash}`;
}

/** Stable retry key for outbox records that somehow lost their stored key. */
function retryFallbackIdempotencyKey(item: EmailOutboxItem): string {
  const content = JSON.stringify([item.subject, item.html, item.text, item.to, item.eventType]);
  const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
  return `${item.eventType}:${item.resourceId || 'event'}:${hash}`;
}

export async function dispatchEmail(state: MarketplaceState, input: DispatchEmailInput): Promise<EmailOutboxItem> {
  const cleanRecipients = Array.from(
    new Set(input.to.map((e) => e.trim()).filter((e) => isValidEmailAddress(e)))
  );
  const idempotencyKey = input.idempotencyKey || stableDispatchIdempotencyKey(input);

  const rendered = renderThemedEmail(input);
  const prefKey = templatePrefKey(input.eventType);
  const preferenceDisabled = Boolean(prefKey && state.notificationPrefs[prefKey] === false);
  // Dedupe only fires for the same logical event: same key AND same event type,
  // resource and rendered subject. Millisecond-granular caller keys
  // (org:policy:${Date.now()}) must never swallow a distinct same-millisecond event.
  const existing = state.emailOutbox.find(
    (m) =>
      m.idempotencyKey === idempotencyKey &&
      m.eventType === input.eventType &&
      m.resourceId === input.resourceId &&
      m.subject === rendered.subject
  );
  if (existing && (existing.status === 'sent' || existing.status === 'simulated')) {
    return existing;
  }
  // R21: a repeat whose skip reason still holds must not pile another skipped
  // record on every dispatch; once the reason clears, the old skipped record
  // stays as evidence and this dispatch proceeds.
  if (
    existing &&
    existing.status === 'skipped' &&
    (preferenceDisabled || cleanRecipients.length === 0 || !emailQuotaAvailable(state, rendered.category))
  ) {
    return existing;
  }
  const from = input.from || getFromAddress();
  const now = new Date().toISOString();
  const { delivery: deliveryRecipients, redirected } = resolveDeliveryRecipients(cleanRecipients);

  const base: EmailOutboxItem = {
    id: `eml-${crypto.randomBytes(4).toString('hex')}`,
    eventType: input.eventType,
    template: rendered.template,
    to: deliveryRecipients,
    ...(redirected ? { intendedTo: cleanRecipients } : {}),
    from,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    category: rendered.category,
    status: 'failed',
    provider: 'outbox',
    idempotencyKey,
    resourceId: input.resourceId,
    createdAt: now,
  };

  if (cleanRecipients.length === 0) {
    base.status = 'skipped';
    base.error = 'No valid recipient email address on file.';
  } else if (preferenceDisabled) {
    base.status = 'skipped';
    base.error = 'This email category is disabled in organization notification preferences.';
  } else if (!emailQuotaAvailable(state, rendered.category)) {
    base.status = 'skipped';
    base.error =
      'Email quota exceeded for this cycle. Free up the queue or upgrade your plan to send more platform emails.';
  } else {
    const result = await sendWithResend({
      from,
      to: deliveryRecipients,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      idempotencyKey,
      eventType: input.eventType,
    });
    base.status = result.status;
    base.provider = result.provider;
    base.providerMessageId = result.providerMessageId;
    base.error = result.error;
    if (result.status === 'sent' || result.status === 'simulated') {
      base.sentAt = new Date().toISOString();
      base.deliveryStatus = result.status === 'sent' ? 'accepted' : 'sandboxed';
      meterEmailSent(state);
    }
  }

  state.emailOutbox.unshift(base);
  trimEmailOutbox(state);
  return base;
}

/**
 * Retry delivery for an existing outbox item (e.g. after fixing API key or prefs).
 */
export async function retryOutboxEmail(state: MarketplaceState, id: string): Promise<EmailOutboxItem | null> {
  const item = state.emailOutbox.find((m) => m.id === id);
  if (!item) return null;
  if (item.status === 'sent') return item;
  // R14: resolve from the original recipients (intendedTo when a sandbox
  // redirect replaced item.to) so the real recipients are never lost.
  const originalRecipients = item.intendedTo && item.intendedTo.length > 0 ? item.intendedTo : item.to;
  if (originalRecipients.length === 0) return item;

  // R13: re-check notification prefs on retry; a pref-disabled category stays skipped.
  const prefKey = templatePrefKey(item.eventType);
  if (prefKey && state.notificationPrefs[prefKey] === false) {
    item.status = 'skipped';
    item.error = 'This email category is disabled in organization notification preferences.';
    return item;
  }

  const now = new Date().toISOString();
  if (!emailQuotaAvailable(state, item.category)) {
    item.status = 'skipped';
    item.error = 'Email quota exceeded for this cycle. Free up the queue or upgrade your plan to send more platform emails.';
    return item;
  }
  const { delivery: deliveryRecipients, redirected } = resolveDeliveryRecipients(originalRecipients);
  const validDelivery = deliveryRecipients.filter((e) => isValidEmailAddress(e));
  if (validDelivery.length === 0) {
    item.status = 'skipped';
    item.error = 'No valid recipient email address on file.';
    return item;
  }
  const result = await sendWithResend({
    from: item.from || getFromAddress(),
    to: validDelivery,
    subject: item.subject,
    html: item.html,
    text: item.text,
    // R12: reuse the original provider Idempotency-Key so a retry after an
    // accepted-but-lost response dedupes at the provider instead of double-firing.
    idempotencyKey: item.idempotencyKey || retryFallbackIdempotencyKey(item),
    eventType: item.eventType,
  });
  if (redirected || item.intendedTo) {
    item.intendedTo = originalRecipients;
    item.to = originalRecipients;
  }
  item.status = result.status;
  item.provider = result.provider;
  item.providerMessageId = result.providerMessageId;
  item.error = result.error;
  if (result.status === 'sent' || result.status === 'simulated') {
    item.sentAt = now;
    item.deliveryStatus = result.status === 'sent' ? 'accepted' : 'sandboxed';
    meterEmailSent(state);
  }
  return item;
}

/** Strict base64 decode: rejects garbage the lenient decoder would silently skip.
 * Standard base64 plus base64url alphabet are accepted; anything else fails closed. */
function strictBase64Decode(raw: string): Buffer | null {
  let s = raw.trim();
  if (!s || s.length % 4 === 1) return null;
  const urlSafe = s.includes('-') || s.includes('_');
  if (urlSafe) s = s.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
  let decoded: Buffer;
  try {
    decoded = Buffer.from(s, 'base64');
  } catch {
    return null;
  }
  const canonical = decoded.toString('base64');
  const unpadded = (x: string): string => x.replace(/=+$/, '');
  if (canonical !== s && unpadded(canonical) !== unpadded(s)) return null;
  return decoded;
}

/** Bounded svix-id dedupe store: same message redelivered inside the window is a replay. */
const seenResendWebhookIds = new Map<string, number>();
const RESEND_WEBHOOK_DEDUPE_WINDOW_S = 600;
const RESEND_WEBHOOK_NONCE_CAP = 2000;

export function claimResendWebhookMessageId(id: string, nowSeconds?: number): boolean {
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  if (seenResendWebhookIds.size > RESEND_WEBHOOK_NONCE_CAP) {
    const oldest = seenResendWebhookIds.keys().next().value as string | undefined;
    if (oldest !== undefined) seenResendWebhookIds.delete(oldest);
  }
  const seenAt = seenResendWebhookIds.get(id);
  if (seenAt !== undefined && now - seenAt <= RESEND_WEBHOOK_DEDUPE_WINDOW_S) return false;
  seenResendWebhookIds.set(id, now);
  for (const [key, ts] of Array.from(seenResendWebhookIds.entries())) {
    if (now - ts > RESEND_WEBHOOK_DEDUPE_WINDOW_S * 2) seenResendWebhookIds.delete(key);
  }
  return true;
}

/**
 * Verify a Resend (Svix) webhook signature.
 * Header format: svix-signature: "v1,<base64> v1,<base64>"
 * Secret format: whsec_<base64>
 */
export function verifyResendWebhookSignature(params: {
  rawBody: Buffer | string;
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
  secret: string | undefined;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): boolean {
  const { rawBody, id, timestamp, signature, secret } = params;
  if (!id || !timestamp || !signature || !secret) return false;
  const tolerance = params.toleranceSeconds ?? 300;
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > tolerance) return false;

  const secretB64 = secret.startsWith('whsec_') ? secret.slice(6) : null;
  if (secretB64 === null) return false;
  const secretBytes = strictBase64Decode(secretB64.trim());
  if (!secretBytes || secretBytes.length === 0) return false;
  const payload = Buffer.concat([
    Buffer.from(`${id}.${timestamp}.`),
    Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody),
  ]);
  const expected = crypto.createHmac('sha256', secretBytes).update(payload).digest('base64');

  for (const part of signature.split(' ')) {
    const [version, sig] = part.split(',', 2);
    if (version !== 'v1' || !sig) continue;
    const a = Buffer.from(sig.trim());
    const b = Buffer.from(expected);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}
