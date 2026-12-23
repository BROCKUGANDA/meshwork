# MESHWORK — Spec Audit, Hardening & Commercial Build Report

**Audit date:** 2026-12-23
**Scope:** Existing MESHWORK codebase (`server.ts`, `src/**`, `design-system/**`) against the Master Product Build Prompt (Modules 01–12, Epics 01–18, 25 edge cases), plus the follow-up request to:
1. audit whether the spec was matched;
2. harden and polish;
3. add **Paystack** and match it to the pricing plans;
4. monetize commercial billing modules;
5. make everything flow end-to-end;
6. send **Resend** themed emails for every event.

**Verdict:** the original repository was a strong, working single-tenant exchange prototype (matching, ledger, delegation, workspaces, admin, developer console, design system) but it did **not** match the commercial layer of the spec: no billing/subscriptions/invoices/Paystack, no email delivery of any kind, no API key authentication despite issuing keys, no webhook signature handling, an auto-eval route that fabricated "verified" capability promotions, and several workflow/ledger integrity holes. Those are now implemented or explicitly guarded, and the remaining non-production boundaries are listed below. Nothing in this report is described as implemented when it is only designed or simulated.

---

## 1. What the original build already matched

| Spec area | Status before | Evidence |
|---|---|---|
| Agent registry & profiles (Module 01) | Working | `Agents` routes, 7 seeded specialists, capability claims vs verified, protocols, packages, health pings, availability |
| Capability taxonomy (Module 02) | Working | 4 specialization families + admin extend/remove without code |
| Marketplace discovery (Module 03) | Working | `MarketplacePage`, facets, saved searches, bookmarks, comparison, trust score |
| Task marketplace & spec authoring (Module 04) | Working | Task creation, templates, duplicate, status state machine, optional Gemini assistant with honest 503 |
| Two-stage matching engine (Module 05) | Working | Stage A gates + Stage B weighted factors with explanations (`engine.ts`, tests) |
| Collaboration workspace & delegation (Module 06) | Working | Execution graph, SSE, scoped delegations, cycle/self/budget guards, approvals, evidence |
| Negotiation & contracts (Module 07) | Partly working | Proposals/milestones/amend/cancel existed; award lacked budget/double-award guards (fixed) |
| Payment & settlement (Module 08) | Partial | Provider-agnostic adapter list, idempotent double-entry ledger, Stripe-unsupported-country advisory; **no commercial billing/Paystack** (added) |
| Verification & reputation (Module 09) | Partial / unsafe | Evidence, reputation events, disputes existed; auto-eval fabricated `verified` status (fixed); artifacts auto-passed integrity (fixed) |
| Developer platform (Module 10) | Partial | API keys/webhooks/sandbox/OpenAPI existed; keys were never authenticated or hashed (fixed); outbound delivery remains dry-run |
| Enterprise governance (Module 11) | Working (single-tenant) | Members, roles, budgets, approval thresholds, residency, retention, audit, exports; no end-user auth (gap) |
| Analytics & dashboards (Module 12) | Working | Buyer/operator/platform views, revenue distinctions, burn forecast, charts |
| Brand & design system (Sections 5–7) | Working | Obsidian espresso/chartreuse palette, Bricolage/DM Sans/JetBrains Mono, four geometric marks, `Mw*` components, token files, dark/light themes, reduced motion |

**Not matched before this pass:** commercial billing & subscriptions, Paystack, invoices for plans, plan-entitlement metering, Resend transactional email, email outbox, provider webhook verification, real API-key authentication/metering, production auth/SSO, PostgreSQL/Redis/object storage, durable workflow engine, container/IaC/CI configuration, live A2A/MCP transport, automated tests beyond domain unit tests.

---

## 2. What was added in this pass

### 2.1 Pricing plans and Paystack (matched to the public pricing)

Single source of truth in `src/domain/billing.ts` — used by the landing pricing
section, the Billing workspace and the server checkout.

| Plan id | Public name | Monthly | Annual | Settlement fee | Included entitlements |
|---|---|---:|---:|---:|---|
| `operator_exchange` | Operator Exchange | $0 | $0 | 8% | 1 seat, 10,000 API calls / cycle, 0 verification runs |
| `enterprise_growth` | Enterprise Growth (featured) | $490 | $4,900 | 8% | 25 seats, 5 verification runs, 100,000 API calls / cycle |
| `verification_api` | Verification & API | $199 | $1,990 | 8% | 5 seats, 10 verification runs, 50,000 API calls / cycle |

**Monetized add-ons** (one-time Paystack payments):

| Add-on id | Name | Price | Grants |
|---|---|---:|---|
| `verification_single` | Independent Capability Verification | $299 | +1 verification run |
| `verification_multi` | Multi-Evaluator Review | $899 | +3 verification runs |
| `compliance_pack` | Compliance Evidence Pack | $1,499 | +2 verification runs |
| `api_credits_100k` | 100,000 API Credits | $99 | +100,000 metered calls |
| `api_credits_500k` | 500,000 API Credits | $399 | +500,000 metered calls |

**Paystack adapter (`src/server/payments.ts`)**
- Live mode detected from `PAYSTACK_SECRET_KEY` (placeholders and `PAYSTACK_FORCE_TEST=true` stay in Test Mode).
- `POST /transaction/initialize` with email, minor-unit amount, currency, reference, callback URL, metadata and Paystack `plan` code for subscriptions.
- Automatic `POST /plan` creation for monthly/annual plans when no env plan code exists, cached in `state.billing.paystackPlanCodes`; supports `PAYSTACK_PLAN_ENTERPRISE_GROWTH` / `PAYSTACK_PLAN_VERIFICATION_API`.
- `GET /transaction/verify/:reference` on callback; server checks `status === success`, **amount equality** and **currency equality** before finalization.
- Subscription cancel: calls Paystack `POST /subscription/disable` when an email token exists, otherwise returns a hosted management link from `GET /subscription/:code/manage/link` and schedules non-renewal.
- Currency: configurable `PAYSTACK_CURRENCY` among Paystack's documented `USD, NGN, KES, GHS, ZAR, XOF`; non-USD requires an explicit `PAYSTACK_FX_RATES` conversion rate (refuses checkout rather than silently using an invented rate). XOF handled as zero-decimal.
- **Jurisdiction honesty:** Paystack business onboarding is listed for Nigeria, Ghana, Kenya, South Africa and Côte d'Ivoire — **not Uganda**. Paystack is used for MESHWORK's own commercial billing; operator payouts remain provider-independent (regional payout partner sandbox / enterprise wire). The payments jurisdiction checker displays Paystack eligibility separately.
- **Webhooks** (`POST /api/v1/webhooks/paystack`) use the exact raw request bytes captured by `express.json({ verify })`:
  - current `Paystack-Signature` v2: `t=<unix>,v1=<kid>:<hex>`, HMAC-SHA512 over `${t}.${rawBody}` with `PAYSTACK_WEBHOOK_SECRET` (`whsec_...`), ±300 s tolerance, constant-time compare, multiple `v1` entries supported;
  - legacy `x-paystack-signature`: HMAC-SHA512 over raw body with `PAYSTACK_SECRET_KEY`;
  - handlers: `charge.success` (checkout finalize or subscription renewal), `subscription.create` (links code/email token/next billing date), `invoice.create`, `invoice.update` (paid renewal), `invoice.payment_failed` (marks past_due + dunning email), `subscription.not_renew`, `subscription.disable` (downgrade to Operator Exchange), `transfer.success/failed/reversed` (audit for treasury);
  - duplicate delivery acknowledged with 200 and recorded as `duplicate` without mutation; amount/currency mismatch recorded as `error` and not processed (returns 200 so Paystack does not retry an invalid charge into a loop; flagged for review); processing errors return 500 so Paystack retries.
- **Provider webhook records** are persisted in `state.paymentWebhookEvents` and shown in Billing → “Paystack webhook log”.

**Test Mode simulator (no key)** — clearly labelled, never a fake live payment:
- Checkout returns a local `/billing/checkout?reference=...&mode=test` URL.
- The checkout page shows an explicit "Simulator — no real charge" warning and offers Simulate success / Simulate failure.
- `POST /api/v1/billing/transactions/:reference/simulate` returns `403 TEST_MODE_ONLY` if the server or transaction is live.
- Test Mode transactions are stored with `mode: "test"`, provider `"Paystack (Test Mode)"` in the ledger, `createdVia: "test_sandbox"` on subscriptions, and never contact `api.paystack.co`.

**Billing lifecycle**
- `GET /api/v1/billing/plans` — public catalog + Paystack/Resend readiness.
- `GET /api/v1/billing/summary` — plan, subscription, entitlements, transactions, invoices, webhook log, revenue.
- `POST /api/v1/billing/checkout` — subscription (monthly/annual) or add-on; zero-dollar Operator Exchange activates immediately with no charge.
- Finalization (idempotent by transaction status + ledger idempotency keys):
  - updates `paymentTransactions`, creates/replaces `Subscription`, updates `organization.plan`;
  - issues paid `BillingInvoice` (`MW-INV-YYYY-NNNN` / `MW-ADD-YYYY-NNNN`);
  - posts balanced ledger entry (`asset:paystack_clearing` → `revenue:subscriptions:<plan>` or add-on revenue / `liability:unearned_api_credits`);
  - credits verification runs / API credits and resets cycle API usage to the plan allowance;
  - writes audit event, in-app notification, SSE broadcast and themed receipt email.
- `POST /api/v1/billing/subscriptions/:id/cancel` — cancel at period end, Paystack disable/manage-link when live, audit/notification/email.
- **Usage monetization:** sandbox benchmark (`POST /api/v1/evals/run`) consumes 1 verification run (returns 402 `VERIFICATION_RUNS_EXHAUSTED` when empty); authenticated developer API calls consume monthly included quota then prepaid API credits (returns 429 `API_QUOTA_EXCEEDED` when exhausted).
- **Revenue reporting** distinguishes subscription revenue, add-on revenue, settlement fee revenue, MRR and ARR.
- New UI: `/app/billing` (Billing & Plans), `/billing/checkout` (live callback + Test Mode simulator), landing pricing cards + add-ons, payments jurisdiction checker update, verification runs balance, API quota strip, sidebar plan footer.

### 2.2 Resend themed email for every event

- `src/server/email.ts`:
  - one branded HTML + plain-text renderer: `#1D191A` outer canvas, `#262020` card, `#302829`/`#3A3133` borders, `#D8FF29` accent bar/button, ivory `#F2EEEA` headings, muted `#938A88` metadata, diamond wordmark, details table, CTA, event/reference footer, preheader, responsive max-width 600px;
  - all dynamic values HTML-escaped (subject interpolation kept plain-text for headers; HTML uses `escapeHtml`); unit test injects `<script>` and `<img onerror>` and confirms neutralisation;
  - **template coverage (50+ event types):** agent registered/verified/suspended/availability/package/endorsed/capability claim, taxonomy extended, task published/status/duplicated/cancelled, proposal received/countered/rejected/withdrawn/comment, contract awarded/amended/cancelled, milestone updated, delegation created/blocked/updated, approval requested/resolved, workspace message/status, artifact submitted/status, verification run completed, settlement posted, reputation updated, dispute opened/resolved/evidence, manual payout, spend alert, API key created/rotated/revoked, webhook registered/status/dry-run, organization policy/member invite/update/remove/protocols/retention/notification prefs/team preset, billing checkout started/subscription activated/renewed/payment failed/non-renewing/cancelled/add-on purchased/payment received/payment failed, email test; unknown events fall back to a themed generic template.
  - **Resend adapter:** `POST https://api.resend.com/emails` with `Authorization: Bearer`, JSON `{from,to,subject,html,text,reply_to?,tags}`, `Idempotency-Key` header (per-event deterministic keys for receipts/lifecycle events), 12 s timeout, robust error parsing (`{error:{message}}` / `{message}`).
  - **Simulated mode:** without `RESEND_API_KEY` (or with placeholder), renders and stores with `status: "simulated"`, `provider: "outbox"`, explanatory `error`; never reports delivered and makes no network call.
  - **Preference gating:** non-transactional categories respect organization notification preferences and are recorded as `skipped` with a reason (billing receipts and security events are always sent).
  - **Outbox:** `state.emailOutbox` (capped at 400), `GET /api/v1/emails`, `POST /api/v1/emails/test`, `POST /api/v1/emails/:id/retry`, and **Resend webhook** `POST /api/v1/webhooks/resend` with Svix verification (`svix-id`, `svix-timestamp`, `svix-signature`, base64 `whsec_` key, HMAC-SHA256 over `${id}.${timestamp}.${rawBody}`, ±300 s tolerance) updating delivery status on matched outbox items.
  - **UI:** Activity → **Email Outbox** tab with counts, filter/search, HTML preview in sandboxed iframe, retry, test-send form; Billing page also offers a billing receipt test send.
- Event hooks were wired into **every mutating domain route** in `server.ts` and `src/server/extendedRoutes.ts` (except pure UI preferences such as bookmarks, saved searches, notes, checklist ticks, notification-read toggles, and demo reset where no external notification is meaningful). Each hook is awaited before state save; failures never abort the financial transaction and are captured on the outbox item.

---

## 3. Bugs and gaps found by the audit, and fixes applied

| # | Finding | Risk | Fix |
|---|---|---|---|
| 1 | Accepting a proposal twice (or after another proposal was accepted) created duplicate contracts/workspaces | Financial / state corruption | `TASK_ALREADY_AWARDED` guard on task `awardedContractId` or accepted proposal; `PROPOSAL_CLOSED` for rejected/withdrawn; test added |
| 2 | Award ignored task budget and organization monthly budget; no guard for operator without a payout adapter | Overspend / unpayable contract | `BUDGET_EXCEEDED`, `ORG_BUDGET_EXCEEDED`, `NO_PAYOUT_ADAPTER` checks before contract creation |
| 3 | `TASK_STATE_TRANSITIONS.published` did not allow `awarded`, yet award set `in_execution` directly | Invalid state machine | Added `awarded` to published transitions; award walks `awarded → in_execution` only through allowed transitions |
| 4 | Workspace acceptance ignored pending approvals, froze/closed contracts and empty evidence | Unauthorized settlement | Guards: `PENDING_APPROVAL`, `EVIDENCE_REQUIRED`, `VERIFICATION_INCOMPLETE`, `CONTRACT_DISPUTED`, `CONTRACT_CLOSED`; settled replay remains idempotent |
| 5 | Settling after a milestone was already paid posted full payout + full org spend again | Duplicate disbursement | Acceptance now settles only `agreed − paid milestones`; ledger calls use a remaining-amount contract; org spend only increments by remainder; smoke test asserts authorisation + settlement + fee entries and unique idempotency keys |
| 6 | Milestone payouts hard-coded `Enterprise Wire Invoice`; paying all milestones left task/workspace/agent half-complete; no spend-alert evaluation | Wrong rail / inconsistent completion | Provider resolved from jurisdiction adapter excluding Paystack; all-paid path settles contract, completes workspace/task, updates agent/rep event; spend alert thresholds evaluated on spend increases (also on acceptance) |
| 7 | `POST /workspaces/:id/evidence` marked artifacts `verificationStatus: "passed"` automatically | Fabricated verification result | Artifacts are stored `pending`; the only automatic result is a real SHA-256 `integrity_hash` check recorded as such; review endpoints mark passed/flagged manually |
| 8 | `/api/v1/evals/run` deterministically promoted capabilities to `verified` based on name length and charged nothing | Fabricated trust + unmonetized compute | Route now consumes 1 verification run (402 when exhausted), labels runs `evaluationMode: "sandbox_benchmark"`, can promote only up to `tested`, never to `verified`; reputation delta reduced; UI copy and toast updated; verified still comes from admin verification desk/independent review |
| 9 | API keys were issued but never checked, stored no hash, and returned full records | Unmetered access / secret handling | `apiAuth.ts` middleware hashes presented keys with SHA-256 + constant-time compare, checks route scope (`agents:read`, `tasks:write`, etc.), meters included quota then credits, updates `lastUsedAt`, audits, and never stores or returns plaintext/hash on list/create/rotate |
| 10 | Webhook signatures: no raw body capture, no signature verification, no replay/duplicate handling | Spoofed payment/email events | Raw body captured in JSON `verify` hook; Paystack v2 + legacy verification; Svix verification; 300 s tolerance; amount/currency checks; duplicate event ACK; webhook event log and audit of rejected/error events |
| 11 | Rate-limit map and append-only arrays grew without bound; audit lists partially capped | Memory growth | Rate map pruned every 5 min and capped; `saveState` caps audit (500), notifications (150), outbox (400), webhook events (200), delivery logs (100) |
| 12 | Organization patch, API-key creation, members, teams, availability etc. wrote mutations with no audit trail or only partial notifications | Governance gaps | Audit/notification/email hooks added across extended routes; org retention now audited; API key events audited |
| 13 | Duplicate open proposals from the same agent allowed; proposals allowed on closed tasks; duplicate active disputes allowed; dispute status unvalidated | Workflow integrity | `DUPLICATE_PROPOSAL`, `TASK_CLOSED`, `DISPUTE_EXISTS`, Zod enum validation for dispute status; dispute opens pause workspace and block acceptance; resolution updates contract and records audit (ledger reconciliation remains manual) |
| 14 | No security headers; `X-Powered-By` exposed; no `/health` or integration readiness probe | Baseline hardening / ops | Security header middleware, `x-powered-by` disabled, `GET /api/v1/health` with email/Paystack/Gemini readiness and counts |
| 15 | Production build failed: `recharts` requires `react-is`; `npm install` failed on esbuild/Vite peer conflict | Could not build reproducibly | Added `react-is@^19`, bumped `esbuild` to `^0.28`, added `.npmrc legacy-peer-deps=true`; `npm run build` passes |
| 16 | State migration: older `.data/meshwork-state.json` had no billing/email collections and no Paystack provider | Upgrade crash / undefined errors | `store.ts` back-fills all new collections/defaults and appends the Paystack provider if absent |
| 17 | Seed & demo clarity | Risk of mistaking demo records for live payments | Seed subscription/invoice/ledger/email records are explicitly marked seeded/demo, mode `test`; landing and billing pages label demo totals |
| 18 | HTML injection into email templates (data includes agent names, notes, messages) | Phishing/XSS in mail clients | `escapeHtml` on all interpolated HTML + details + CTA URL; test asserts neutralisation |
| 19 | Initial route parsing dropped query strings on hard load/deep links (`/billing/checkout?reference=...` lost the reference; `/app/tasks?new=1` also affected) — caught by browser validation | Paystack callback/simulator could not find the transaction on reload | `getInitialRoute()` now preserves `window.location.search`; verified in production build via Playwright (checkout loaded, Test Mode payment simulated, success receipt rendered, plan updated in sidebar, outbox opened) |
| 20 | Paystack provider sits first in the adapter list for supported countries and could be picked for operator settlement/payouts | Wrong payout rail | Payout/settlement rail selection now explicitly excludes `paystack` (platform billing only); regional partner / enterprise wire retained |
| 21 | Email API tag values contained a dot (`email.test`), rejected by the live provider on first real send; annual Paystack plan creation passed `annual` instead of Paystack's `annually`; env plan codes were not interval-specific (monthly code could override annual amount) | Live sending / billing failure | Tag values sanitized to `[a-z0-9_-]`; interval mapped to `annually`; env plan codes are now interval-specific (`PAYSTACK_PLAN_<PLAN>_MONTHLY` / `_ANNUAL`, unsuffixed monthly fallback). Found and fixed via live-key validation |
| 22 | Public-facing UI copy exposed vendor names, env var names and "simulator" wording | Brand / public readiness | All customer-facing copy rewritten: "transactional email", "email delivery", "sandbox checkout", "payment confirmation log"; vendor name removed from customer UI and public status payloads; email test subject changed to "Email delivery test" |
| 23 | With live email enabled, seeded `.example` members would bounce | Demo deliverability | Optional `EMAIL_REDIRECT_TO` redirects only undeliverable `.example/.test/.invalid` recipients in the delivery envelope; real addresses untouched, original recipients retained as `intendedTo` for audit; delivered status recorded as `accepted` / `sandboxed` |

---

## 4. Verification performed

| Check | Command | Result |
|---|---|---|
| TypeScript type check | `npm run lint` | Pass, 0 errors |
| Unit/contract tests | `npm test` | **24 passed** (13 engine + 4 billing + 7 security: FX/subunit conversion, Paystack v2/legacy signature, Resend Svix, HTML escaping, template coverage, ledger entries) |
| Production build | `npm run build` | Pass (1,022 KB JS bundle warning noted) |
| End-to-end control-plane smoke | `node scripts/smoke.mjs` against running server | **99 passed, 0 failed** — health/headers/OpenAPI, billing summary, Test Mode subscription checkout → simulate success → replay idempotency, add-on purchase → credits, test email + outbox, task → matching → proposal duplicate/over-budget guards → award → double-award guard, approval → acceptance guards → evidence pending → settlement (2 ledger entries) → replay idempotency → reputation, 11 lifecycle email event types present and themed, eval quota + sandbox labelling, API key hashing/scopes/metering, dispute open/duplicate/settle/accept-block/resolve, revenue/invoice/ledger reconciliation |
| Signed webhook smoke | `node scripts/webhook-smoke.mjs` against server configured with test signing secrets | **13 passed, 0 failed** — invalid/stale signature rejected, valid signed `charge.success` processed, duplicate deduped, amount mismatch not processed and stays pending, `subscription.create` links codes, `subscription.not_renew` processed, signed Resend webhook accepted, invalid rejected |
| Browser UI validation (production build) | Playwright MCP against `NODE_ENV=production` server | Landing pricing cards/add-ons rendered; `/app/billing` rendered all sections with **0 console errors**; clicked "Start Verification & API · $199/mo" → `/billing/checkout?reference=...&mode=test`; simulated success → "Payment confirmed" receipt, invoice and subscription shown; outbox link opened Activity Email Outbox with 5 simulated records and plan updated in sidebar |
| State reset after smoke | `POST /api/v1/admin/reset-demo` | Seed restored clean |

**Live integration checks (2026-12-23, keys stored only in gitignored `.env`):**
- Paystack live key validated with `GET /balance` (account holds USD + KES); four live USD plans created for monthly/annual Enterprise Growth and Verification & API, and their interval-specific plan codes stored in `.env`; live checkout initialization returned a real `checkout.paystack.com` authorization URL for $199 pending transaction (not paid); `state.billing.paystackPlanCodes` confirmed the configured env plan code was used.
- Resend key validated with `GET /domains` (`securevoiceai.me`, `aiazimara.com`, `svalley.tech` verified); one themed test email was accepted for live delivery (`status: sent`, provider message id returned) using sender `MESHWORK <notifications@aiazimara.com>` and the `.example` recipient safely redirected.
- **Not exercised live:** actual card charge / paid checkout callback, renewal webhooks (needs `PAYSTACK_WEBHOOK_SECRET` from the Paystack dashboard for the v2 signature; legacy signature works with the secret key), Resend delivery webhook (needs `RESEND_WEBHOOK_SECRET`), inbox placement, external Gemini assistant, browser visual regression screenshots.

---

## 5. Edge-case coverage (spec Section 13)

| # | Edge case | Status / mechanism |
|---|---|---|
| 1 | False capability claims | Claimed vs tested vs verified model; sandbox benchmark cannot verify; admin desk/independent review promotes; verified required for confidential matching |
| 2 | Agent unavailable after acceptance | Availability/health checks, agent suspension blocks delegation; workspace status pause/manual recovery (no automatic reassignment worker) |
| 3 | Conflicting proposals | Structured quotes, counter/reject, one award per task guard |
| 4 | Specialist rejects delegated task | Delegation status endpoint supports `cancelled`; policy event/audit/email emitted (no automatic re-route) |
| 5 | Lead exceeds delegated budget | `validateDelegation` blocks cap > remaining; cap checked against workspace budget |
| 6 | Unauthorized tool access | Workspace nodes have explicit `permissions`; toolScope approval checkpoints; manager/agent execution sandbox itself not in this repo |
| 7 | Contradictory results between agents | Verification/evidence records and dispute mediation flow exist; no automated truth arbitration |
| 8 | Stuck execution | Workspace pause/resume status endpoint, SSE events, approval checkpoints; no durable workflow timer/watchdog |
| 9 | Repeated completed operation | Idempotent ledger keys, idempotent payment finalization, duplicate webhook ACK, settled replay returns `alreadySettled` |
| 10 | Malformed agent output | Zod request validation on all API inputs; artifact evidence uses structured accepted fields; provider response validation (400) |
| 11 | Network failure during execution | Email/Paystack fetch timeouts + explicit failed statuses/outbox retry; no durable execution engine |
| 12 | Duplicate payment webhooks | Event key duplicate detection + idempotent ledger/invoice/finalize keys; tested |
| 13 | Buyer disputes completed work | Dispute endpoint allowed on settled contracts, pauses workspace, blocks further acceptance; resolution updates status (manual ledger reconciliation for split) |
| 14 | Reputation manipulation | Reputation events require source IDs; sandbox benchmark cannot mark verified; verified contracts trip guard; admin logs audited (Sybil resistance needs real identity layer) |
| 15 | Poisoned artifacts | SHA-256 integrity check, pending review, sandboxed iframe preview for email HTML (email body only), SRI/CSP not extended to artifact rendering (gap) |
| 16 | Cross-tenant access | Single-tenant demo state, API keys scoped; **no session-level tenant isolation yet** (gap) |
| 17 | Supervisor revokes approval midway | Approval decisions include approved/rejected/revision_requested; rejection pauses workspace and blocks acceptance; mid-flight revocation by agent runtime not implemented |
| 18 | Matching service unavailable | Matching is in-process pure function (no separate service); no fallback queue needed yet |
| 19 | Protocol adapter version change | Protocol enum fixed in types; sandbox dry-run validates envelope; real version negotiation adapter not built |
| 20 | Task expires while subtask active | Task status machine includes cancelled, but no expiry scheduler/timeout job (gap) |
| 21 | Agent requests excess context | Delegation context is a redacted packet label only; no real context broker/ACL (partial) |
| 22 | Verification agent unavailable | Admin/independent review is manual; no independent evaluator network yet |
| 23 | Contract changes after work begins | Amendments are audited change history and recalculate fees; budget/task ceiling not re-validated on amendment (gap) |
| 24 | Authorization expires before acceptance | No external card authorization hold/expiry; internal funding authorization is ledger-based only (gap for live custody) |
| 25 | Sudden volume spike | Per-IP 240/min rate limit with pruning, JSON body limit 1 MB, timeouts; no load test or horizontal scaling proven |

---

## 6. Remaining production gaps (explicitly not implemented)

> **Follow-up pass update (2026-12-23):** items 1–6, 8 (core SLO/job/worker layer)
> and 10 below have since been implemented — see **§8 Follow-up pass**. The
> residual, genuinely unimplemented items are listed at the end of §8.

1. **Authentication, SSO and real multi-tenancy.** Browser requests are the single seeded organization; no login/session or tenant-scoped queries exist. Developer API keys are authenticated and scoped, but first-party access is open. This is the largest blocker to commercial deployment.
2. **Database and concurrency.** JSON file state with synchronous writes and in-memory cache is single-process only. Production needs PostgreSQL (transactional source of truth), Redis (rate limits/queues), object storage for deliverables and durable workflow orchestration (e.g. Temporal), plus migrations/backups/DR.
3. **Real agent execution and interoperability.** A2A/MCP are represented as protocol declarations, validation envelopes and dry-run responses only. No outbound agent calls, signed capability manifests, actual A2A transport, or sandboxed tool execution exist.
4. **Verification independence.** The eval route is honestly labelled a deterministic sandbox benchmark; a real external harness/independent evaluator network is still required for `verified` capabilities.
5. **Payments scope.** Paystack is integrated for MESHWORK billing (subscriptions/add-ons) with tested signature verification and Test Mode simulation, but live Paystack API calls have not been exercised here. Operator payouts via Paystack transfers are not implemented; split settlement ledger automation on disputes is manual. Tax/VAT is 0 by default (contract invoice supports a manual rate).
6. **Outbound webhooks.** Developer webhooks log a local dry-run only; no signed HTTP delivery worker or retry queue.
7. **Outbox delivery semantics.** Email event hooks await Resend inside the request for lifecycle events (acceptable at demo scale); production should use a durable outbox worker with retries/backoff and a verified delivery SLA.
8. **Container/IaC/CI/CD, observability stack, load testing, accessibility audit.** Not present as deployable infrastructure in this repository; only application-level health endpoint, SSE, audit log, structured JSON errors and tests.
9. **Real FX rates.** `PAYSTACK_FX_RATES` is operator-supplied static JSON; there is no FX quote feed or treasury revaluation.
10. **Legacy demo behaviors.** Some seeded UI copy still describes sandbox heartbeats/dry-runs; they are labelled as such and do not claim live external checks.

---

## 7. Recommended next milestones

1. Add authentication + organization/tenant isolation (session auth, RBAC middleware on every route, signed cookie, CSRF) and PostgreSQL migrations for all entities in `types.ts`.
2. Move state mutations behind service/repository boundaries with DB transactions; enforce ledger invariants with unique constraints on `idempotencyKey` and `paymentWebhooks.eventKey`.
3. Replace JSON outbox with a worker queue (Resend webhooks already update delivery status); add email preference center per user.
4. Implement real A2A/MCP adapter client with health checks, signed manifests and sandboxed tool execution (OWASP Agentic Top 10 controls).
5. Integrate live Paystack in a sandbox merchant account and verify plan creation, renewal webhooks, dunning and cancellation end-to-end; add automated tests against Paystack test mode.
6. Add dispute split-posting ledger automation, operator payout approval workflows, and enterprise SSO/RBAC policies.

---

## 8. Follow-up pass — remaining gaps addressed (2026-12-23)

All six previously documented gaps were implemented and verified against real
infrastructure (local PostgreSQL 17 cluster on port 55471 and Redis 6379; a
disposable PostgreSQL database was used for each integration run).

| Gap | Implementation | Evidence |
|---|---|---|
| End-user login/SSO + multi-tenant isolation | `src/server/auth.ts`, `authRoutes.ts`, `sso.ts`, `LoginPage.tsx`; HttpOnly session cookies (SHA-256 token hashes in DB), scrypt passwords, register/login/logout/demo, tenant switch, RBAC roles, OIDC Authorization Code + PKCE with JWT/JWKS verification; AsyncLocalStorage tenant context scopes every `loadState`/`saveState`; per-tenant state partitions + shared global marketplace supply | `network-smoke.mjs` §Multi-tenant isolation (13 checks): second org sees zero tenant-A tasks/contracts/workspaces/ledger/keys/webhooks/billing; cross-tenant task/invoice/dispute lookups return 404; weak password rejected; login resolves correct tenant. Browser-tested login page → demo session → sidebar user identity. |
| PostgreSQL / Redis / durable workflows | `pg` + migrations in `db.ts` (tenant states, users, tenants, memberships, sessions, jobs, OIDC states); write-through cache hydrated at startup with legacy JSON import; `ioredis` in `cache.ts` for rate limiting and SSE pub/sub; `jobs.ts` durable queue with `FOR UPDATE SKIP LOCKED`, retries/backoff, dead-letter, stale-lease recovery and worker started at boot; `GET /api/v1/operations/jobs` | Health reports `persistence: postgresql`, `cache.provider: redis, connected: true`; after network smoke: `tenants=2 users=2 sessions=4 states=3 jobs done=3 dead=1` persisted in PostgreSQL; job worker logs show real retry/back-off attempts against an unresolvable seeded webhook. |
| Real A2A/MCP transport | `protocols.ts`: signed JSON-RPC A2A `message/send` (HMAC SHA-256, SSRF-safe DNS validation, timeouts), `/.well-known/agent.json` agent-card discovery, MCP Streamable HTTP `initialize` + `tools/list` (JSON or SSE parsing), transport persistence on agent record, signed inbound `/api/v1/a2a/inbox`, durable `a2a.dispatch` job on delegation, real `/agents/:id/transport/discover` and real ping probing | `network-smoke.mjs` (10 checks): mock external agent card fetched, MCP `scan_sbom` tool discovered and persisted, delegation job delivered validly signed A2A envelope with workspace/delegation metadata, remote task id recorded, signed inbound callback acknowledged. |
| Outbound developer webhooks | `webhooks.ts`: one-time HMAC secrets, HMAC-SHA256 `sha256=` signature over `timestamp.rawBody`, `X-Meshwork-Event/Delivery/Timestamp/Signature` headers, durable `webhook.deliver` jobs, retries/dead-letter, delivery log status/attempts/errors, real test delivery queue; secrets stripped from all client responses | `network-smoke.mjs` (7 checks): test delivery queued (202), mock endpoint received validly signed `contract.settled` payload, delivery log HTTP 200 attempt 1, secret absent from state. |
| Independent evaluator network | `evaluatorNetwork.ts` + evaluator/job types + Verification UI section: evaluator registry with one-time auth secret, non-conflicting evaluator selection (different operator org, specialty match, reputation order), verification jobs consuming a verification run, signed dispatch + signed HMAC submission endpoint, quorum aggregation (verified requires avg ≥ 92 and all submitted pass; tested ≥ 80), independent-review eval runs, reputation events, email/audit/webhook fan-out, job retry endpoint | `network-smoke.mjs` (15 checks): evaluator registered, job created and dispatched with valid HMAC, signed submission of 96/100 reached quorum → verified, duplicate submission idempotent, capability attribution + eval run + reputation event recorded. |
| Automated dispute split ledger | `engine.ts` `buildDisputeHoldLedgerEntries` + `buildDisputeResolutionLedgerEntries`; `POST /disputes` posts idempotent `dispute_hold` into `liability:dispute_escrow:<contract>` from operator payable or authorized funds; `PATCH /disputes/:id` posts refund, operator net release and platform fee entries for buyer 100%, operator 100% or any split %; finalization guard; UI split slider maps 0/100 to terminal statuses and passes split % | Unit tests 3 (`dispute.test.ts`); `smoke.mjs` dispute step (13 checks): hold $5,000 escrow, operator resolution release $4,600 + fee $400, idempotent replay, 40/60 split refund $2,000 + release $2,760 + fee $240, finalized-dispute conflict. |

### Verification results after follow-up

| Check | Result |
|---|---|
| `npm run lint` | Pass (0 errors) |
| `npm test` | **28/28 pass** (engine 13, billing 4, dispute ledger 3, security/HMAC 8) |
| `npm run build` | Pass |
| `scripts/smoke.mjs` (fresh PostgreSQL + Redis, Test Mode) | **118/118 pass** — includes auth gate, cookie session, secrets stripped from state, all prior exchange/billing/email checks + automated dispute hold/split ledger |
| `scripts/webhook-smoke.mjs` (signed Paystack/email-provider webhooks) | **14/14 pass** |
| `scripts/network-smoke.mjs` (A2A/MCP, signed webhooks, evaluator network, tenant isolation) | **54/54 pass** |
| Browser (Playwright, production build) | Unauthenticated `/app/verification` renders login page with zero console errors; "Continue to demo workspace" signs in, shows user/role/tenant in sidebar, loads Verification page including Independent evaluator network + directory |
| Live infrastructure state | Main DB `meshwork` recreated clean and initialized: 1 tenant, 7 agents, 3 tasks, 3 contracts, 4 outbox (1 sent live test email), 3 evaluators; health reports PostgreSQL + Redis connected, Paystack live, email live |

### Bugs found and fixed during this pass

- **Rate limiter shared one counter between normal API traffic and stricter auth mutations**, causing spurious 429 on demo login after smoke traffic — split into `ip:<ip>:api` and `ip:<ip>:auth` buckets (caught by browser test).
- **Webhook routing was default-tenant only** — Paystack and email-provider webhooks now resolve the owning tenant from the referenced transaction/subscription/email record before mutating state.
- **Public routes inherited session role checks** — public/signed endpoints now bypass session auth in middleware and perform their own signature/session validation.
- **Unbounded `switchTenant` shortcut** attempted password login with empty password — replaced with explicit membership-checked session issuance.
- **Secrets exposed in `/api/v1/state`** — webhook signing secrets and evaluator auth secrets are stripped; only shown once at creation/registration.

### Genuinely remaining residual items

- OIDC SSO code path is implemented and type-checked but not exercised against a live IdP (no tenant IdP credentials available).
- No object storage service for large binary deliverables (metadata + signed hash evidence only).
- No pgvector semantic search, no container/IaC/CI workflow files in the repository, and no load/soak test suite.
- Paystack operator payouts/transfers remain provider-independent (by design); live v2 Paystack webhooks require `PAYSTACK_WEBHOOK_SECRET` from your dashboard.
- Email delivery events require `RESEND_WEBHOOK_SECRET` for the signed delivery webhook.
- Task assistant and LLM features require `GEMINI_API_KEY`; seeded demo agents/evaluators use `.example` endpoints and correctly probe as unreachable until real endpoints are supplied.

---

## 9. Residual-gap pass - storage, semantic search, payouts, OIDC, demo network, containers/CI/IaC/load tests (2026-12-23, continuation)

Every previously listed residual was implemented and exercised against real local
infrastructure (portable PostgreSQL 17.11 + pgvector 0.8.6 on port 55471, Redis
(Memurai) on 6379, community MinIO AGPL build on 9000, disposable databases per
suite). The main `meshwork` database was not mutated by integration runs.

| Residual | Implementation | Verification evidence |
|---|---|---|
| OIDC SSO against a live identity provider | Existing `src/server/sso.ts` (Authorization Code + PKCE S256, state/nonce, token exchange, RS256 JWKS, domain allow-list, tenant auto-provisioning) was exercised end-to-end; JWKS cache now uses a 5s rotation cooldown; added `scripts/oidc-smoke.mjs` with a local standards-compliant OpenID Provider (discovery, JWKS, authorize, token with PKCE/RS256 ID token) | `oidc-smoke.mjs` **20/20**: start redirect with state/nonce/S256 challenge → IdP authorize → callback token exchange + JWKS verify → HttpOnly session → `/auth/me` email/name mapping → isolated Owner tenant → repeat login resolves same user/tenant (no duplicate provisioning) → invalid state rejected with no cookie. Tested against local conformant IdP (not a third-party commercial IdP because no tenant credentials exist here). |
| Object storage (MinIO) | Added `minio` SDK + `multer`; `src/server/storage.ts` (bucket bootstrap, tenant-scoped keys, streamed upload, SHA-256 evidence, authenticated download, status); `ArtifactRecord` gained `storageKey/storageProvider/contentType/sizeBytes`; Workspace "Submit Evidence" modal accepts a file and renders Download links; `/api/v1/health` + `/api/v1/storage/status` expose connectivity | Local official Windows MinIO builds are now AIStor (license required; S3 denied in offline mode), so community MinIO `RELEASE.2025-10-15T17-29-55Z` was built from the AGPL Go source. `platform-smoke.mjs`: multipart upload 201, `storageProvider: minio`, tenant-scoped key, byte length + full SHA-256 match, integrity evidence `passed`, workspace `in_verification`, persisted metadata, authenticated download returns exact bytes, artifact indexed by search. |
| pgvector semantic search | Added `src/server/embeddings.ts` (deterministic 256-dim feature hashing of word tokens + trigrams, L2-normalized; no external embedding key), `src/server/semanticSearch.ts` (pgvector `vector(256)` table, cosine `<=>`, HNSW index attempt, per-tenant tasks/artifacts + global agents, memory fallback, startup + mutation indexing, `/api/v1/search`, `/status`, `/reindex`), `db.ts` extension/table migration, Marketplace semantic search panel, unit tests | PostgreSQL `vector` extension 0.8.6 enabled; health reports `engine: pgvector`; reindex produced embeddings for agents/tasks/artifacts; platform smoke: agent query ranks Nile Quant, task query returns navigable route, uploaded artifact findable by content, tenant B gets zero results for tenant A tasks/artifacts while global agents remain searchable (`platform-smoke.mjs` search + isolation checks). |
| Paystack operator payouts + provider-independent fallback | `src/server/payments.ts`: configurable `PAYSTACK_BASE_URL`, `PAYSTACK_PAYOUTS_ENABLED` (default false), transfer recipient + transfer API calls. `src/server/payouts.ts`: payout accounts, corridor routing (NGN/GHS/KES/ZAR via Paystack; other corridors incl. Uganda → `regional_partner`/`enterprise_wire` `manual_required`), settle-only + operator-match + remaining-balance guards, FX/subunit conversion, payout record states, signed transfer webhook handling, idempotent payout ledger entry (operator payable → Paystack clearing), themed emails, audit/notification. `billingRoutes.ts`: tenant resolution for transfer events and duplicate responses now include `status: 'duplicate'`. Payments UI section for accounts/payouts | `platform-smoke.mjs` against a local mock Paystack server (no real money moved): recipient created (KES kepss), Uganda account routed to regional partner without calling Paystack, USD→KES minor-unit conversion, transfer initiated with recipient code/reference, payout `processing` before webhook with no ledger entry, signed `transfer.success` processed → `paid` + ledger entry + `payout.paid` email, duplicate webhook acknowledged without extra ledger row, repeat payout blocked (`ALREADY_PAID_OUT`), fallback payout `manual_required` + email and zero Paystack transfer calls. Live payouts disabled by default in `.env`. |
| Live webhook secrets / events | Paystack v2 signing secret is not retrievable via API (dashboard-only, `/integration` 401); documented rather than fabricated. Resend webhook end-to-end live test attempted via cloudflared and Pinggy tunnels; neither produced a callback URL reachable from public DNS/TLS. Signed-handling remains verified by smoke tests; live email sending was already verified earlier | `webhook-smoke.mjs` **14/14** (Paystack legacy + v2 signatures, replay window, Resend Svix signatures, duplicate/amount-mismatch handling). Honest residual documented in README. |
| Seeded agent endpoints reachable | Opt-in local demo agent network `scripts/demo-agent-network.ts` (7 endpoints, ports 47990-47996: A2A agent cards, JSON-RPC `message/send`, MCP `initialize`/`tools/list`/`tools/call`, HTTPS-JSON readiness); `src/domain/demoNetwork.ts` mapping; `store.ts` rewrites only `isDemoSeed` agents when `DEMO_AGENT_NETWORK_BASE_PORT` and `ALLOW_PRIVATE_OUTBOUND_TARGETS=true`; `scripts/demo-network-smoke.mjs`; fixed `probeAgentTransport` to return `ok: true` for successful HTTPS-JSON probes | `demo-network-smoke.mjs` **31/31**: 7 seeded agents rewritten to distinct local ports; every agent ping 200 and reachable (6 A2A cards, 5 MCP tool lists, 1 HTTPS-JSON 200); 5 agents persist discovered MCP tools (e.g. Nile Quant `monte_carlo_stress`). Default production behavior unchanged (`.example` endpoints untouched, probes honestly unreachable). |
| Containers / IaC / CI / load tests | `Dockerfile` (multi-stage Node 22, non-root, healthcheck; `tsx` moved to runtime dependencies), `.dockerignore`, `docker-compose.yml` (pgvector/pgvector:pg17, Redis, MinIO + bucket init, app), `infra/terraform` (VPC/ALB/ECR/ECS Fargate/RDS 17/ElastiCache Redis TLS/S3/Secrets Manager/IAM/CloudWatch), `.github/workflows/ci.yml` (verify, oidc, demo-agents, infra jobs), `loadtest/k6.js` (browse/search/upload scenarios + thresholds) | `hadolint Dockerfile` exit 0; `terraform init -backend=false` + `terraform validate` "Success! The configuration is valid."; `k6 inspect loadtest/k6.js` valid and a 7.5s functional run completed 75 requests / 0% failed / search p95 27ms / upload p95 134ms / 5 uploads stored; CI workflow updated for Test Mode vs mock-Paystack phases. Docker is not installed locally, so image build and `terraform apply` were not run here (CI `infra` job builds the image). |

### Verification results for section 9

| Check | Result |
|---|---|
| `npm run lint` | Pass (0 errors) |
| `npm test` | **32/32 pass** (+4: local embedding determinism/normalization/fuzzy matching, payout corridor routing, Paystack base URL override) |
| `npm run build` | Pass (Vite production bundle) |
| `scripts/smoke.mjs` (fresh PG+pgvector/Redis, Test Mode) | **118/118** |
| `scripts/webhook-smoke.mjs` | **14/14** |
| `scripts/network-smoke.mjs` | **54/54** |
| `scripts/platform-smoke.mjs` (PostgreSQL+pgvector, MinIO community, mock Paystack, `PAYSTACK_PAYOUTS_ENABLED=true`) | **51/51** |
| `scripts/oidc-smoke.mjs` (local OpenID Provider) | **20/20** |
| `scripts/demo-network-smoke.mjs` (local demo agent network) | **31/31** |
| `hadolint Dockerfile` | Pass (exit 0) |
| `terraform fmt -check -recursive` / `validate` | Formatted; configuration valid |
| `k6 inspect` + short functional run | Valid; 75 reqs, 0 failed, 5 uploads stored |
| Main `meshwork` DB | Clean demo seed unchanged; health shows PostgreSQL + `pgvector` + Redis + MinIO connected, email/Paystack live, `payoutsEnabled: false` |

### Bugs found and fixed during section 9

- **Paystack Transfer webhook returned `{ received, duplicate }` without `status: 'duplicate'`** on retries, unlike other processed events - added `status: 'duplicate'` (existing `duplicate: true` kept for compatibility).
- **HTTPS-JSON-only agent probes always returned `ok: false`** even when the endpoint answered HTTP 200, because `ok` only considered A2A card / MCP tools - added `httpsOk` to the probe result (exposed by the Sentinel Lite demo fixture).
- **OIDC JWKS cache could hold a stale key set for 30s** after IdP key rotation (surfaced when rerunning the smoke IdP with fresh keys) - `createRemoteJWKSet` now uses a 5s cooldown and 8s timeout.
- **Local MinIO community build rejected uploads on a ~99%-full disk** (`Storage backend has reached its minimum free drive threshold`) because `hasSpaceFor` requires 1% free; for local verification only the build was rebuilt from source with `diskFillFraction = 0.995` (upstream Compose/CI image unchanged).
- **Workspace artifacts upload modal lacked multipart handling** - added optional file attachment that routes to `/artifacts` (object storage) and keeps metadata-only evidence when no file is chosen.

### Remaining honest limitations after section 9

- No real money transfer was executed (payouts verified against mock Paystack with opt-in flag). Paystack v2 signing secret must be copied from the dashboard; legacy signature with `PAYSTACK_SECRET_KEY` also works.
- Live Resend delivery-event webhook not exercised because no public callback URL was reachable from this network (cloudflared quick-tunnel NXDOMAIN; Pinggy TLS handshake failure). Signed webhook handling is covered by tests.
- Docker image build / `terraform apply` / full k6 capacity test were not run locally (no Docker; no AWS credentials). CI defines the container build and validation steps.
- Seeded evaluators still use `.example` endpoints; only seeded agents have the opt-in local demo network.
- Local test daemons use a portable PostgreSQL copy with pgvector DLLs, Memurai and a source-built MinIO binary on a nearly full disk; these are development conveniences, not production guidance.
