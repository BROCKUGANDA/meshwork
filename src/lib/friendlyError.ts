/**
 * Central client-side error mapper.
 *
 * The server answers failures with { error, code, traceId } where `error` and
 * `code` routinely embed machine codes (PAYMENT_REQUIRED, QUOTA_EXCEEDED, ...).
 * Users must only ever see plain English, so every server code maps to one
 * short friendly sentence here. Codes stay server-side only: this module never
 * returns a code, a trace id or raw provider text.
 */

export const GENERIC_FALLBACK = 'Something went wrong - please try again.';
export const NETWORK_RETRY =
  'Could not reach MESHWORK - please check your connection and try again.';

/** Every server error code -> one short friendly sentence, plain English only. */
const FRIENDLY: Record<string, string> = {
  // ----- session / auth -----
  AUTH_REQUIRED: 'Please sign in to continue.',
  AUTH_INTERNAL_ERROR: 'Sign-in is temporarily unavailable - please try again.',
  AUTH_ERROR: GENERIC_FALLBACK,
  INVALID_CREDENTIALS: 'Wrong email or password - please try again.',
  EMAIL_EXISTS: 'An account with this email already exists - sign in instead.',
  WEAK_PASSWORD: 'Please choose a stronger password - at least 10 characters with a letter and a number.',
  TOO_MANY_ATTEMPTS: 'Too many sign-in attempts - please try again later.',
  DEMO_DISABLED: 'Demo sign-in is disabled for this deployment.',
  DEMO_MISSING: 'Demo workspace is not ready - please try again later.',
  TENANT_NOT_FOUND: 'Organization not found - please check the address and try again.',
  NOT_A_MEMBER: 'You are not a member of that organization.',
  SSO_DOMAIN_BLOCKED: 'This email domain is not allowed for single sign-on.',
  SSO_PROVISION_FAILED: 'Unable to set up your single sign-on account - please try again.',
  SSO_NOT_CONFIGURED: 'Single sign-on is not configured - please contact your admin.',
  UNRESOLVED_TENANT: 'Could not resolve your organization - please try again.',

  // ----- api keys / roles / scopes -----
  INVALID_API_KEY: 'Your API key is invalid or revoked - create a new one in Developers.',
  INSUFFICIENT_SCOPE: 'Your API key does not allow this action.',
  API_KEY_ROLE_DENIED: 'Your API key role does not allow this action.',
  KEY_REVOKED: 'This API key was revoked - create a new one in Developers.',
  INSUFFICIENT_ROLE: 'Your role does not allow this action.',
  CSRF_INVALID: 'Your session security token was missing or invalid - please reload MESHWORK and try again.',

  // ----- signatures / replay -----
  INVALID_SIGNATURE: 'Request signature is invalid - please try again.',
  INVALID_A2A_SIGNATURE: 'Request signature is invalid - please try again.',
  INVALID_EVALUATOR_SIGNATURE: 'Evaluator signature is invalid - please try again.',
  REPLAYED_A2A_CALLBACK: 'This request was already processed - please refresh and try again.',

  // ----- validation / payload -----
  VALIDATION_ERROR: 'Please check the form and try again.',
  INVALID_RESET_TOKEN: 'This password reset link is invalid or has already been used - request a new one.',
  RAW_BODY_MISSING: 'Request body is missing - please try again.',
  INVALID_JSON: 'Request was not valid - please try again.',
  INVALID_ENTITY: 'The record you tried to change is no longer valid - please refresh and try again.',
  INVALID_TRANSITION: 'This action is not allowed right now - please refresh and try again.',
  INVALID_AMOUNT: 'Please enter a valid amount.',
  INVALID_MILESTONE_AMOUNT: 'Please enter valid milestone amounts.',
  INVALID_SPLIT: 'Please enter valid split amounts.',
  AMOUNT_MISMATCH: 'Amounts do not match - please check and try again.',
  CURRENCY_MISMATCH: 'Currency does not match - please check and try again.',
  UNSUPPORTED_CURRENCY: 'This currency is not supported - please use a supported currency.',
  FX_RATE_REQUIRED: 'A currency conversion rate is required - please try again.',
  FILE_REQUIRED: 'Please attach the required file.',
  EVIDENCE_REQUIRED: 'Please attach evidence before continuing.',
  NOT_DELETABLE: 'This record cannot be deleted.',
  DUPLICATE: 'This record already exists.',
  ALREADY_MEMBER: 'A member with that email is already invited or active in this organization.',
  DUPLICATE_PROPOSAL: 'You already have an open quotation on this assignment.',
  CONFLICT: 'The record changed underneath you - please refresh and try again.',
  NOT_FOUND: 'The record you tried to open was not found - please refresh and try again.',
  INVALID_URL: 'Please enter a valid web address.',
  INVALID_ENDPOINT: 'Agent endpoint must be a public HTTP(S) URL - please check the address.',
  SSRF_BLOCKED: 'That web address is not allowed - please use a public HTTP(S) URL.',

  // ----- billing / quota / plan -----
  PAYMENT_REQUIRED: 'Prepaid credits are used up - top up in Billing.',
  QUOTA_EXCEEDED: 'You hit this plan limit - upgrade in Billing.',
  SEAT_LIMIT: 'Team is full - add seats in Billing.',
  UPGRADE_REQUIRED: 'This needs a paid plan - upgrade in Billing to keep access.',
  TRIAL_EXPIRED: 'This needs a paid plan - upgrade in Billing to keep access.',
  SUBSCRIPTION_REQUIRED: 'A subscription is required for payouts.',
  PLAN_UPGRADE_REQUIRED: 'Your plan does not include this feature - upgrade in Billing.',
  PLAN_ALREADY_ACTIVE: 'This plan is already active.',
  BUDGET_EXCEEDED: 'This action is over budget - please review Billing.',
  ORG_BUDGET_EXCEEDED: 'This action is over your organization budget - please review Billing.',
  NO_OVERAGE_OUTSTANDING: 'No overage is outstanding - nothing to settle.',
  INSUFFICIENT_ESCROW: 'Escrow balance is too low - please top up before continuing.',
  ALREADY_PAID_OUT: 'This payout was already paid out.',
  EXCEEDS_REMAINING: 'This exceeds what is left - please reduce the amount and try again.',
  TERMINAL_TRANSACTION: 'This transaction is already finished - please refresh.',

  // ----- payment provider -----
  PAYSTACK_INIT_ERROR: 'Payment provider error - please try again or choose another payment method.',
  PAYSTACK_CANCEL_ERROR: 'Payment provider error - please try again or choose another payment method.',
  PAYSTACK_CURRENCY_ERROR: 'Payment provider error - please try again or choose another payment method.',
  PAYSTACK_RECIPIENT_ERROR: 'Payment provider error - please try again or choose another payment method.',
  PAYSTACK_TRANSFER_ERROR: 'Payment provider error - please try again or choose another payment method.',
  PAYSTACK_VERIFY_ERROR: 'Payment provider error - please try again or choose another payment method.',
  TEST_MODE_ONLY: 'This action is only available for Test Mode transactions.',

  // ----- limits / infra -----
  RATE_LIMITED: 'Too many requests - please wait and try again.',
  RATE_LIMITER_UNAVAILABLE: 'Request limiting is unavailable - please try again.',
  STORAGE_UNAVAILABLE: 'File storage is unavailable - please try again.',
  STORAGE_READ_FAILED: 'Could not read files - please try again.',
  STORAGE_UPLOAD_FAILED: 'Could not upload the file - please try again.',
  UPLOAD_ERROR: 'Could not upload the file - please try again.',
  NO_OBJECT: 'The file you requested is missing - please try again.',
  SEARCH_ERROR: 'Search is unavailable - please try again.',
  SEARCH_STATUS_UNAVAILABLE: 'Search status is unavailable - please try again.',
  REINDEX_ERROR: 'Search index update failed - please try again.',
  JOBS_ERROR: 'Background job failed - please try again.',
  JOB_TERMINAL: 'This job is already finished - please refresh.',
  INTERNAL_ERROR: GENERIC_FALLBACK,
  LEDGER_UNBALANCED: 'Ledger check failed - please try again.',
  LEDGER_POST_FAILED: 'Could not record the transaction - please try again.',

  // ----- webhooks -----
  WEBHOOK_NOT_CONFIGURED: 'No webhook endpoint is configured - add one in Developers.',
  WEBHOOK_PAUSED: 'This webhook is paused - resume it in Developers.',
  WEBHOOK_PROCESSING_ERROR: 'Webhook processing failed - please try again.',

  // ----- record states -----
  CONTRACT_CLOSED: 'This contract is closed - no changes allowed.',
  CONTRACT_DISPUTED: 'This contract is in dispute - please check the dispute.',
  CONTRACT_FROZEN: 'This contract is frozen - changes are locked.',
  CONTRACT_MISSING: 'Contract record missing - please refresh.',
  CONTRACT_NOT_ACCEPTED: 'This contract is not accepted yet - please wait for acceptance.',
  CONTRACT_NOT_SETTLED: 'This contract is not settled yet - please wait.',
  WORKSPACE_CLOSED: 'This workspace is closed - no changes allowed.',
  WORKSPACE_FROZEN: 'This workspace is frozen - changes are locked.',
  TASK_CLOSED: 'This assignment is closed - no changes allowed.',
  TASK_ALREADY_AWARDED: 'This assignment already has an awarded contract.',
  PROPOSAL_CLOSED: 'This quotation is closed and cannot be changed.',
  PROPOSAL_FROZEN: 'This quotation is frozen - changes are locked.',
  DISPUTE_EXISTS: 'A dispute already exists for this record.',
  DISPUTE_FINALIZED: 'This dispute is already finalized.',
  DISPUTE_FROZEN: 'This dispute is frozen - changes are locked.',
  APPROVAL_PENDING: 'This action is pending approval.',
  PENDING_APPROVAL: 'This action is pending approval.',
  VERIFICATION_INCOMPLETE: 'Please complete verification first.',
  SUSPENDED_EVALUATOR: 'This evaluator is suspended - please choose another.',
  INSUFFICIENT_EVALUATORS: 'Not enough evaluators available - please try again later.',
  AGENT_SUSPENDED: 'This specialist is suspended - please choose another.',
  NOT_ASSIGNED: 'You are not assigned to this record.',
  NOTHING_TO_RETRY: 'Nothing to retry.',
  OPERATOR_MISMATCH: 'Operator mismatch - please check and try again.',
  NO_PAYOUT_ADAPTER: 'No payout method available for this jurisdiction - please contact support.',
  FORBIDDEN_SIDE: 'You cannot act on both sides of this exchange.',
  DELEGATION_POLICY_BLOCKED: 'Your organization policy blocks this delegation.',

  // ----- AI assistant -----
  AI_EMPTY: 'The AI assistant returned nothing - please try again.',
  AI_KEY_MISSING: 'The AI assistant is not configured - please contact your admin.',
  AI_UPSTREAM_ERROR: 'The AI assistant is unavailable - please try again.',
};

/** Prefix groups that share one friendly sentence. */
const PREFIX_GROUPS: Array<[string, string]> = [['PAYSTACK_', 'Payment provider error - please try again or choose another payment method.']];

export function friendlyByCode(code: unknown): string | null {
  if (typeof code !== 'string' || !code.trim()) return null;
  const c = code.trim();
  if (FRIENDLY[c]) return FRIENDLY[c];
  for (const [prefix, sentence] of PREFIX_GROUPS) {
    if (c.startsWith(prefix)) return sentence;
  }
  return null;
}

const NETWORK_HINTS = /fetch|network|econnreset|socket|offline|timed? ?out|abort/i;

function looksLikeNetwork(err: { name?: unknown; message?: unknown; status?: unknown }): boolean {
  if (err.status === 0) return true;
  const name = typeof err.name === 'string' ? err.name : '';
  const message = typeof err.message === 'string' ? err.message : '';
  if (/TypeError|NetworkError|AbortError/i.test(name)) return true;
  return NETWORK_HINTS.test(message) && !/[A-Z_]{4,}/.test(message.replace(/ /g, ''));
}

/**
 * One friendly sentence for anything the client caught.
 * - server code mapped above -> its friendly sentence (codes never rendered)
 * - network problems -> retry wording
 * - anything else -> the caller's fallback, else the generic sentence
 */
export function friendlyError(err: unknown, fallback?: string): string {
  const fb =
    typeof fallback === 'string' && fallback.trim() ? fallback : GENERIC_FALLBACK;
  if (err === null || err === undefined) return fb;

  const e = err as { code?: unknown; status?: unknown; name?: unknown; message?: unknown };

  const code = typeof e.code === 'string' ? e.code : undefined;
  if (code) {
    const mapped = friendlyByCode(code);
    if (mapped) return mapped;
  }

  if (looksLikeNetwork(e)) return NETWORK_RETRY;

  return fb;
}

/** Code-like tokens that must never reach a user (uppercase snake codes, trace ids). */
const CODEY = /[A-Z][A-Z0-9]{2,}(?:_[A-Z0-9]+)+|trace[-_]?id|"code"|'code'|\b[A-Z]{4,}\b/;

/**
 * Sanitize free-text error fields that ride along inside success payloads
 * (delivery logs, outbox errors). Friendly text passes through unchanged;
 * anything code-like falls back to the caller's sentence.
 */
export function friendlyText(raw: unknown, fallback?: string): string {
  const fb =
    typeof fallback === 'string' && fallback.trim() ? fallback : GENERIC_FALLBACK;
  if (raw === null || raw === undefined) return fb;
  const s = typeof raw === 'string' ? raw : String(raw);
  if (!s.trim()) return fb;
  const brandless = s.replace(/MESHWORK/gi, '');
  if (CODEY.test(brandless) || /[a-z]_[a-z]/.test(s)) return fb;
  return s;
}
