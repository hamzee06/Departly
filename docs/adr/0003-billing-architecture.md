# ADR 0003 — Provider-agnostic billing with a trusted system context

Date: 2026-11-30 · Status: accepted · Migrations: `005_billing.sql`, `006_audit_system_read.sql`

## Context
Phase 3 needs subscriptions, licences, invoices and payments for B2B customers. The payment provider is **undecided** (the brief says not to assume Stripe), and payment mistakes are costly: double-applying a payment, letting a company admin mark their own invoice paid, or losing track of state.

## Decision
- **One subscription row per organisation**; status transitions in place. Target changes (plan, interval, licences) travel in the **invoice metadata** and are applied only when that invoice is paid. Changes that take effect later live in `scheduled_*` columns.
- **`applyPaymentResult()` is the single choke point** that converts a payment into subscription state. It is idempotent on `(provider, provider_payment_id)`, locks the invoice and subscription rows, verifies the amount, and refuses a reference reused for another invoice.
- **Providers are plug-ins** behind `BillingProvider`. Shipped: `manual` (invoice/bank transfer) and a test-only `mock` that is refused in production. No real provider is claimed.
- **Trusted `system` role** (`app.org_role = 'system'`) for the billing service and lifecycle job, set only by server code after RBAC passes. RLS: company admins can *read* their own invoices/payments/subscription; only `system` or a super admin can *write* them. Financial rows can never be DELETEd by the app role.
- **Access is a pure function** of subscription state and time (`accessFor`), unit-tested as a matrix, and enforced in the database-facing modules via `assertWritable` / `requireFeature`.
- **Lifecycle job** is idempotent (status guards, unique renewal invoice per period, unique payment ids), isolates failures per tenant, and keeps network I/O outside DB transactions.
- Prices are data (`plan_prices`), per licence, per interval, per currency, in minor units.

## Consequences
+ Mistakes are bounded: a repeated webhook, concurrent runs, or a double click cannot double-charge or double-extend (tested, including concurrent lifecycle runs).
+ Swapping in a real provider touches `providers.ts` and a webhook route only.
− `system` is trusted server context like `app.current_org`; a bug that sets it wrongly is the trust boundary.
− Only manual/invoice billing is operational; card payments, webhooks, refunds, credit notes, VAT and PDF invoices remain to be built once a provider and tax approach are chosen.
− The lifecycle is a script until Phase 7 moves it to a monitored worker.
