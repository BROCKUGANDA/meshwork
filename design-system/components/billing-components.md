# Billing & Email Components (Mw* system)

Extends the core `Mw*` component library for the commercial layer. All components
use existing semantic CSS variables (`--mw-color-*`, `--mw-space-*`,
`--mw-radius-*`, `--mw-motion-*`) and the three typefaces (Bricolage Grotesque
display, DM Sans body, JetBrains Mono technical/numeric).

## MwPricingTable / plan cards
- **Location:** `src/pages/LandingPage.tsx` (public pricing) and
  `src/pages/BillingPage.tsx` (in-app plans).
- **Data source:** `BILLING_PLANS` from `src/domain/billing.ts` (single source of truth).
- **Anatomy:** audience eyebrow · plan name · mono price + cadence · feature list
  with chartreuse `Check` markers · primary CTA · Paystack mode note.
- **Variants:** `featured` (chartreuse top hairline + primary CTA), `default`
  (secondary CTA), `current` (success "Current plan" label, disabled CTA).
- **States:** default / hover (lift via `.mw-card-interactive`) / disabled /
  loading (`Initializing checkout…`) / highlighted (`?plan=` ring).
- **Rules:** pricing is always USD; annual shows equivalent monthly; the 8%
  settlement fee is stated in plain language; never show a paid plan without
  its Paystack mode label (Live vs Test Mode simulator).

## MwAddonCard
- **Location:** `BillingPage` add-ons grid; compact variant on landing page.
- **Anatomy:** category icon (verification / compliance / API) · name · mono
  price · description · unit label · “Buy with Paystack” button.

## MwEntitlementMeter
- **Location:** `BillingPage` balance strip, `DevelopersPage` API quota strip,
  `VerificationPage` verification-run counter.
- **Purpose:** make metered consumption legible before a user hits a quota.
- **Anatomy:** label · mono `used / included` · optional 1.5px-tall progress bar
  (`--mw-color-accent-primary` on `--mw-color-background-elevated`).
- **States:** healthy (<80%), warning (>=80%, warning colour via text/icon),
  exhausted (0 remaining → warning banner + purchase CTA; API returns 402/429).

## MwIntegrationStatus (Paystack / Resend)
- **Location:** `BillingPage` payment rails card; `ActivityPage` email outbox header.
- **Rules:** “Test Mode” and “Simulated” are warning-tone text with an explicit
  explanation of what is and is not happening. Live modes use success tone with
  a pulsing dot only when the provider confirms live mode.
- **Never:** use success tone for an unconfigured provider.

## MwCheckoutPage
- **Route:** `/billing/checkout?reference=...` (`src/pages/CheckoutPage.tsx`).
- **States:**
  - loading skeleton card;
  - `pending` + Test Mode → warning panel + Simulate success / Simulate failed;
  - `pending` + Live → “Pay on Paystack” external button + “Verify payment” button;
  - `success` → success panel, invoice/subscription details, CTAs to Billing and
    Email Outbox;
  - `failed`/`reversed`/`abandoned` → danger panel, back to Billing;
  - not found/error → empty-state card.
- **Accessibility:** status text is paired with labels, buttons are native
  `<button>`/`<a>`, focus ring uses `--mw-color-accent-primary`.

## MwEmailOutbox (Activity → Email Outbox tab)
- **Anatomy:** provider counts strip (sent / simulated / failed / skipped) ·
  test-send form · status filter + search · table (event/subject, recipients,
  category, status + provider, created, preview/retry).
- **Preview:** `MwModal` containing a sandboxed `<iframe sandbox="" srcDoc>`
  sized 560px with the obsidian canvas; never injects the email HTML into the
  app DOM.
- **Status tones:** sent = success, simulated = warning, failed = danger,
  skipped = muted.

## Email template system
- **Location:** `src/server/email.ts`.
- **Brand tokens (inline, email-safe):** canvas `#1D191A`, card `#262020`,
  border `#3A3133`, accent bar/button `#D8FF29`, button ink `#1D191A`, heading
  `#F2EEEA`, body `#C3BAB7`, meta `#938A88`; functional accents success
  `#63C991`, warning `#E7B65B`, danger `#E87776`, info `#82B8E6`.
- **Structure:** hidden preheader → 4px accent bar → wordmark row (◆ MESHWORK /
  “Agent Labor Exchange”) → eyebrow (mono uppercase, accent colour) → 25px
  heading → intro paragraph → optional hairline details table (label left,
  mono value right) → chartreuse CTA button + raw URL fallback → event/reference
  metadata → “Different minds. Shared work. Measurable value.” footer →
  plain-text alternative.
- **Rules:** every dynamic value is HTML-escaped; one template per event type
  with a generic fallback; preference-gated categories are recorded as skipped
  rather than silently dropped; simulated emails are visually and semantically
  distinct in the outbox.
