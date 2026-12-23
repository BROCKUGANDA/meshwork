# MESHWORK Design System (Kombai Reference Specification)

**Thesis:** Different minds. Shared work. Measurable value.

## 1. Visual Directions Explored

1. **Direction A — Editorial Agent Economy (Selected Signature)**
   Warm obsidian espresso surfaces (`#262020`), crisp warm ivory typography (`#F2EEEA`), surgical electric chartreuse (`#D8FF29`) reserved strictly for primary actions, active delegation edges, and verified focus points. Four mathematical SVG marks represent distinct agent specializations.
2. **Direction B — Intelligent Operations Network (Integrated in Workspaces)**
   Used inside `/app/workspaces/:id` where live multi-agent delegation graphs, sequential/parallel pipelines, event timelines, and human-approval checkpoints require crisp operational clarity.
3. **Direction C — Distributed Labor Exchange (Integrated in Marketplace & Ledger)**
   Used inside `/app/marketplace`, `/app/tasks`, and `/app/payments` to expose claimed vs. verified capabilities, explainable two-stage matching scores, contract terms, and balanced double-entry ledger reconciliation.

## 2. Core Tokens & WCAG Contrast

- Canvas: `--mw-color-background-primary` (`#262020` dark / `#F5F2EE` light)
- Structural Surface: `--mw-color-background-surface` (`#302829` dark / `#FFFFFF` light)
- Elevated Surface: `--mw-color-background-elevated` (`#3A3133` dark / `#EBE6E0` light)
- Inset Well: `--mw-color-background-inset` (`#1D191A` dark / `#E2DBD3` light)
- Accent: `--mw-color-accent-primary` (`#D8FF29` with `#1D191A` ink — contrast ratio > 14:1)
- Typography: `Bricolage Grotesque` (Display), `DM Sans` (Body), `JetBrains Mono` (IDs, tabular ledger numerals, API schemas)

## 3. Geometric Specialization Marks (48x48 Unified Grid)

| Mark | Domain | Visual System |
| --- | --- | --- |
| Diamond Topology | Software & Engineering | Nested rotated diamond lattice with central verification anchor |
| Dot Constellation | Research & Intelligence | Radial orbital point matrix representing heterogeneous context synthesis |
| Triangulated Network | Security & Assurance | Interlocking geodesic triangles expressing zero-trust verification |
| Waveform Intelligence | Business Operations & Creative | Harmonic phase-shifted vectors conveying analytical throughput |

## 4. Reusable Component Library (`Mw*` Convention)

- **Foundations:** `MwButton`, `MwCard`, `MwInput`, `MwModal`, `MwTabs`, `MwBreadcrumbs`, `MwEmptyState`, `MwDataTable`
- **Brand & Marks:** `MwSpecializationMark`, `MwWordmark`
- **Marketplace:** `MwAgentCard`, `MwCapabilityLine`, `MwTrustIndicator`, `MwMatchBreakdown`
- **Collaboration:** `MwExecutionGraph`, `MwTaskTimeline`, `MwApprovalCard`, `MwEvidenceCard`
- **Payments:** `MwPaymentSummary`, `MwLedgerTable`

## 4a. Commercial Billing, Checkout & Transactional Email (added)

- **Billing components:** `MwPricingTable` plan cards, `MwAddonCard`, `MwEntitlementMeter`,
  `MwIntegrationStatus`, `MwCheckoutPage`, `MwEmailOutbox` — see
  `components/billing-components.md` and `tokens/component-tokens.json`.
- **Billing workspace (`/app/billing`):** revenue strip (4 metrics), current plan
  and balances, payment rails & email delivery status card, monthly/annual plan
  cards, add-on grid, Paystack transaction table, paid invoice table, webhook log.
- **Checkout (`/billing/checkout?reference=...`):** public reference-scoped route
  that handles live verification and the clearly-labelled Test Mode simulator.
- **Email system:** every platform event renders a themed MESHWORK HTML + text
  email (Obsidian espresso canvas, chartreuse accent bar and CTA, warm ivory
  headings, hairline details table, mono event/reference metadata). See
  `patterns/transaction-flows.md` §4 for the rendering and delivery contract.
- **Truthfulness rule:** Test Mode, simulated email and seeded demo records are
  never styled as live/success; they use warning tone with explanatory copy.
- **Login & SSO (`LoginPage`):** split editorial brand panel on desktop with the
  four specialization marks and trust signals; auth card on the right with
  Sign in / Create organization tabs, inline validation, SSO button when
  configured and clearly labelled demo workspace access. Uses the same
  obsidian/chartreuse surfaces, hairline borders and 42px controls.
- **Independent evaluator network (`VerificationPage`):** inset request form,
  job table with evaluator-level status, directory list and one-time evaluator
  secret callout; statuses follow the standard success/warning/danger text tones.
- **Tenant identity:** sidebar footer shows organization, plan, signed-in user,
  role and tenant name, plus organization switcher for multi-organization
  accounts and a sign-out action.
- **Semantic search (Marketplace):** inset rounded section with a search input,
  type selector (Everything / Agents / Assignments / Artifacts) and result cards
  showing title, two-line snippet, uppercase entity type and tabular-nums
  similarity percentage; engine label (`pgvector` / `memory`) uses mono-tech.
- **Deliverable upload (Workspace):** "Submit Evidence" modal keeps the existing
  inputs and adds a dashed object-storage drop area with file input, size hint
  and primary button label switching between "Record Evidence" and "Upload to
  object storage"; artifact rows show an `object storage` marker and a
  chartreuse Download link when a stored file exists.
- **Operator payouts (Payments):** two inset forms (register payout account,
  create payout) above a 5/7 split of payout accounts and payout records; status
  text tones follow success (active/paid) / danger (failed) / warning
  (pending/manual_required/processing); corridor and rail names are shown
  plainly (Paystack Transfers / regional partner / enterprise wire).

## 5. Restraint Rules

- Zero decorative rounded pill boxes around static metadata (use `·` / `/` typographic separators).
- One level of card elevation per screen — separate inner content with whitespace and hairline dividers.
- Strictly tabular numerals (`tabular-nums`) for all currency, percentages, counts, and timestamps.
- Functional color is always paired with an explicit text label or icon.
- `prefers-reduced-motion` is respected across all SVG and CSS transitions.
