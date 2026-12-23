# Pattern: Commercial Transaction Flows (Paystack + Ledger + Resend)

## 1. Plan or add-on checkout

1. User selects a plan (monthly/annual toggle) or add-on in **Billing & Plans**
   (or the landing pricing CTA → `/app/billing?plan=<id>`).
2. `POST /api/v1/billing/checkout`:
   - free plan → immediate activation, no payment transaction, audit + email;
   - paid plan/add-on → create `PaymentTransaction` (`pending`) → in **live**
     mode call Paystack initialize (creating/caching a Paystack plan if needed)
     and return `authorization_url`; in **Test Mode** return the local
     `/billing/checkout?reference=...&mode=test` simulator URL.
3. Browser navigates to the returned URL.
   - **Live:** Paystack checkout → callback to `/billing/checkout?reference=...`
     → page calls `POST .../verify` → server calls Paystack verify, checks
     amount/currency, finalizes.
   - **Test Mode:** page shows an explicit no-charge simulator with
     “Simulate successful payment” / “Simulate failed payment” → calls
     `POST .../simulate`.
4. **Finalize (idempotent):** transaction success → invoice paid → ledger entry
   → subscription/plan or credits granted → audit → notification → SSE →
   themed receipt email (Resend) → outbox record.
5. UI refreshes state; sidebar/organization plan reflects the new plan; balances
   update; transaction and invoice lists include the new record.

## 2. Webhook-driven lifecycle (live)

```
Paystack ──(raw body + Paystack-Signature)──▶ /api/v1/webhooks/paystack
  verify signature (v2 t+v1 or legacy x-paystack-signature, ±300s)
  duplicate eventKey & processed? → 200 duplicate, no mutation
  charge.success + checkout tx → amount/currency check → finalize (idempotent)
  charge.success + no local tx → match subscription → record renewal
  invoice.update (paid) → record renewal (idempotent on reference)
  invoice.payment_failed → subscription past_due + dunning email
  subscription.create → attach code/email token/next billing date
  subscription.not_renew → non_renewing + email
  subscription.disable → cancelled + downgrade entitlements + email
  transfer.* → audit note for treasury reconciliation
  invalid signature → 401 + denied audit
  processing error → 500 (Paystack retries)
```

## 3. Entitlement consumption

- **Verification runs:** `/app/verification` → Run Benchmark → server consumes
  one run → 402 `VERIFICATION_RUNS_EXHAUSTED` when empty → “Buy runs” CTA opens
  Billing add-ons.
- **Metered API:** `/developers` mint scoped key → programmatic calls with
  `X-API-Key` or `Authorization: Bearer` → middleware enforces scope → meters
  included quota then prepaid credits → 429 `API_QUOTA_EXCEEDED` when empty →
  purchase API credit pack in Billing.

## 4. Email event flow

```
domain mutation → dispatchEmail(state, { eventType, to, data, details, idempotencyKey })
  → resolve template + recipients (owner/billing/supervisor/security/operator)
  → preference check (skipped if category disabled)
  → render themed HTML + text (all values escaped)
  → RESEND_API_KEY set ? POST api.resend.com/emails (Idempotency-Key) : status simulated
  → append state.emailOutbox (id role="status" toast / SSE refresh)
  → persisted with state; visible in Activity → Email Outbox → Preview / Retry
```

## 5. State and audit guarantees

- Every billing mutation appends an audit event and in-app notification.
- Ledger postings use deterministic idempotency keys
  (`billing:subscription:<invoice>`, `billing:addon:<invoice>`,
  `billing:renewal:<reference>`).
- Webhook/verify/test-simulator paths all converge on the same finalize path.
- Test Mode and seeded demo records are never displayed as live revenue without
  the Test Mode / seeded label.
