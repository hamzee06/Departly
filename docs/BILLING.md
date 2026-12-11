# Billing — how it works and how to operate it

## Model
- Commercial unit: **per licence (one per employee), per month or per year**, in the plan's currency. Money is stored as integers in minor units (pence/cents). No floats.
- **Nothing is hardcoded.** Plans, their feature entitlements and their prices live in the database and are edited by the Super Admin at `/admin/plans`. Changing a price affects each customer's *next* invoice; issued invoices never change.
- One subscription row per organisation; its `status` moves through the lifecycle. An **active membership holds a licence**; suspending or removing a member frees it.

## Lifecycle and what each state allows

| State | Meaning | Access |
|---|---|---|
| `trial` | Created at registration (14 days by default) | Full; warning banner in the last 3 days |
| `active` | Paid, inside the paid period | Full |
| `past_due` | Renewal unpaid / payment failed | **Warning** for 7 days (grace), then **read-only** |
| `cancelled` | Admin cancelled | Full (with notice) until the paid period ends, then read-only |
| `suspended` | Super admin action, or 7+ days overdue | **Blocked**; admins can still open Billing to pay |
| `expired` | Trial/period ended | **Read-only** for 30 days, then blocked |

- **Read-only** = people can still see data, billing, and suspend/remove members, but cannot invite, import, reactivate, or add offices/departments.
- **Data is never deleted automatically.** Retention periods and erasure workflows are still to be defined (Phase 7).
- The thresholds (7 / 30 days) are in `src/modules/billing/access.ts` and are covered by a state×time test matrix.
- A late payment lifts an automatic `payment_overdue` suspension, but never an admin-imposed one.

## Money flows
- **Subscribe**: admin picks plan, interval, licences (≥ active members) → open invoice for `licences × unit price`. The subscription changes **only when the invoice is paid**.
- **Add licences** (active): immediate, **pro-rata** invoice for the rest of the period; applied when paid.
- **Remove licences** / **downgrade** / **interval change**: scheduled for the next renewal. Renewals never bill below the real number of active members.
- **Upgrade** (higher price, same interval): immediate with a pro-rata difference invoice.
- **Cancel / resume**: access continues to the end of the paid period; resume works until then.
- Renewals, retries and expiry are performed by `npm run billing:run` (idempotent; safe to run hourly or overlapping).

## Payment providers
`src/modules/billing/providers.ts` defines a `BillingProvider` interface. Today:
- **`manual`** (default): invoice / bank transfer. `charge()` is always *pending*. The Super Admin records the bank payment at `/admin/invoices` with a **reference that must be unique** (a reused reference is refused; the same reference for the same invoice is idempotent).
  Set `BILLING_PAYMENT_INSTRUCTIONS` so customers see how to pay (no bank details are invented by the system).
- **`mock`**: tests only. Refused unless `BILLING_ALLOW_MOCK=1` and never in production.

### Choosing a card/direct-debit provider (decision still open)
Do **not** assume Stripe. Before selecting one, verify for the contracting entity and target countries:
availability and onboarding requirements, supported currencies, fees, Strong Customer Authentication, how VAT/sales tax is handled (merchant-of-record vs. self-invoicing), UK Bacs direct debit for B2B recurring, payout currency, DPA / data-transfer terms.
Candidates usually evaluated: Stripe, GoCardless (direct debit), Paddle (merchant of record), Adyen. *This is a checklist, not an endorsement; none of these has been integrated or tested.*

### Integration contract (when a provider is chosen)
1. Implement `BillingProvider.charge()` (and a customer reference in `subscriptions.provider_customer_ref`).
2. Webhooks: verify the signature, store the raw event in `billing_events` (unique `(provider, event_id)` = replay protection), then call `applyPaymentResult()`. **That function is the only place payments change subscription state** and is idempotent on `(provider, provider_payment_id)`. No webhook endpoint is exposed today.
3. Add the provider to `getProvider()`; test failed, pending, duplicate and out-of-order events.

## Operating tasks
| Task | How |
|---|---|
| Run renewals/expiry | `npm run billing:run` (schedule hourly; non-zero exit if any tenant errored) |
| Record a bank transfer | `/admin/invoices` → *Mark paid* with the bank reference |
| Create/adjust plans & prices | `/admin/plans` |
| Extend a trial | `/admin/companies` → *Extend trial* (never-paid companies only) |
| Suspend / reactivate a company | `/admin/companies` (reason required, audit-logged) |
| See what happened | `/admin/audit` |

## Known gaps
VAT/sales tax not calculated · no invoice PDF · no card provider · no refunds/credit notes · currency picker not in the UI · lifecycle is a script, not a monitored worker.
