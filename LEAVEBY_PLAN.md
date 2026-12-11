# LeaveBy — Product Overview, Audit & Build Plan

> Status: living document. Progress is tracked in [PROGRESS.md](PROGRESS.md).
> Source of truth for requirements: the LeaveBy Master Product Development Prompt.

---

## 1. What is LeaveBy?

LeaveBy helps people **get ready, leave on time and arrive at their destination with confidence.**

It combines live public-transport data, automatic departure-time calculation, WhatsApp/email/in-app
notifications, alternative-route suggestions and a personal **morning routine coach** that works
backwards from the required arrival time.

Two customer segments:

| Segment | Who | How they pay | Priority |
|---|---|---|---|
| **B2B** | Companies (per-employee, per-month licences) | Company subscription | **Primary** |
| **B2C** | Individual subscribers (no organisation) | Personal subscription | Secondary |

### Four user roles

| Role | Scope | Can see | Must NOT see |
|---|---|---|---|
| **Super Admin** | Whole platform | Companies, plans, pricing, invoices, system health, audit logs | Individual employee commute histories |
| **Company Admin** | Own organisation only | Employees (account/licence status), offices, departments, billing, **aggregated** reports | Home addresses, exact routes, journey history, routine details |
| **Employee** | Own data | Own commute, routine, reports, preferences | Anyone else's private data |
| **Individual Subscriber** | Own data, no org | Same as Employee | — |

### Core principle: privacy-first
Home locations, commute patterns and routines are treated as sensitive personal data (UK GDPR).
Employers only ever receive **aggregate statistics with minimum group sizes**. Estimated arrival is never
presented as verified attendance. No transport data or analytics are ever fabricated.

---

## 2. Phase 0 — Audit of the existing application

**Finding (2026-11-27):** the working directory
`c:\Users\Hamza\Desktop\Hamza\MY PROJECTS\Departly` is **empty and is not a git repository**.
There is no existing LeaveBy code, database, API, auth or WhatsApp integration here to inspect.

| Audit item | Result |
|---|---|
| Frontend / backend architecture | None present |
| Database schema | None present |
| Authentication | None present |
| Transport integrations (TfL, National Rail) | None present |
| WhatsApp integration | None present |
| Existing customer data | None present |

**Implications**
1. The live site https://leaveby.app/ is presumably built from a different repository. **I have not touched it,
   and I cannot preserve or migrate its features/customers until that repo (and a sanitised DB dump) is provided.**
2. For now this repo is built greenfield. Where the prompt says "reuse existing", I will design adapters/modules
   so the existing WhatsApp + commute logic can be dropped in or ported once available.
3. No production data is involved. Everything runs against a **local development database** only.

**Decision needed from you (non-blocking):** share the existing LeaveBy repo path if you want me to extend it
instead of this greenfield build. The module boundaries below were chosen to make that port straightforward.

---

## 3. Chosen technology stack (with rationale)

Since there is no existing stack to preserve, choices are made for multi-tenant safety and speed of delivery.

| Concern | Choice | Why |
|---|---|---|
| Language | TypeScript (strict) | One language across web, API and workers |
| Web + API | Next.js (App Router) | Three UIs (super admin / company / employee) + route handlers in one app, mobile-first |
| Database | PostgreSQL 16 | Row-Level Security for real tenant isolation |
| DB access / migrations | `pg` + hand-written SQL migrations (no ORM; see ADR 0001) | RLS policies live in reviewed SQL |
| Auth | Own credential auth: Argon2id hashing, DB-backed sessions in HttpOnly cookies, CSRF-safe | Full control of roles/memberships; no vendor lock-in |
| Validation | Zod on every API boundary | Input validation, injection safety |
| Background jobs | Dedicated worker process (pg-boss, Postgres-backed queue) | No extra infra; retries, idempotency keys, scheduling |
| Tests | Vitest (unit/integration) + Playwright (e2e, later) | Cross-tenant tests run against real Postgres |
| Local infra | Docker Compose (Postgres) | Reproducible |
| Billing | Provider-agnostic `BillingProvider` interface; provider chosen after availability review | Prompt forbids assuming Stripe |
| Transport | `TransportAdapter` interface; TfL first, National Rail next | Regions/providers pluggable |
| Notifications | `NotificationChannel` interface: in-app, email, WhatsApp Business templates | Consent + dedupe at one choke point |

### Module layout (modular monolith)

```
src/
  modules/
    auth/            registration, login, sessions, password reset, invitation acceptance
    rbac/            roles, permissions, policy checks
    tenancy/         tenant context, RLS session setting, membership verification
    organisations/   companies, offices, departments
    employees/       invitations, CSV import, licences, onboarding
    commute/         profiles, routes, departure calculation, history
    transport/       adapter interface + tfl/, national-rail/
    notifications/   channels, preferences, consent, dedupe, delivery log
    routine/         morning coach engine, late-start recovery, adaptive durations
    billing/         plans, subscriptions, licences, invoices, provider adapters
    reporting/       aggregation with minimum group sizes, CSV/PDF export
    integrations/    HR connectors architecture, webhooks
    admin/           super-admin services
    audit/           audit log writer
  app/               Next.js routes: (super-admin) (company) (employee) (public) api/
  worker/            job definitions + scheduler (separate process)
prisma/              schema.prisma + migrations (+ rls.sql)
docs/                ADRs, API docs, migration docs, deployment, env vars, security
tests/               unit, integration, tenant-isolation, e2e
```

---

## 4. Multi-tenant & security architecture (the hard part)

1. **Every org-owned table has `organisation_id`** (NOT NULL, indexed).
2. **RLS enabled and FORCED** on those tables. Policy: `organisation_id = current_setting('app.current_org')::uuid`.
3. The app connects as a **non-owner, non-superuser role** (`leaveby_app`) so RLS cannot be bypassed.
   Migrations run as a separate owner role.
4. Tenant context is set per transaction with `SET LOCAL app.current_org` / `app.current_user` inside a single
   `withTenant(ctx, fn)` helper — the only way repositories get a DB handle.
5. `ctx.organisationId` is **derived from a verified membership row**, never taken from the client.
6. Employee-private tables (commute profiles, routes, history, routines) are keyed by `user_id` with an RLS policy on
   `app.current_user`. **There is no policy or API path giving Company Admin access** to them.
7. Reporting reads from **pre-aggregated tables/views** that enforce a minimum group size (default k = 5, configurable)
   and expose no user identifiers.
8. Workers must call `withTenant` per job; job payloads carry `organisationId` + `userId` and are re-verified.
9. Cross-tenant tests: attempt reads/writes across orgs via the app role and assert zero rows / errors.
10. Audit log for admin actions (append-only, no UPDATE/DELETE grant to the app role).
11. Rate limiting, Zod validation, secure cookies, CSP headers, Argon2id, secrets only via env / secret manager,
    integration credentials encrypted at rest (AES-256-GCM with key from env/KMS).

### Subscription states and behaviour
| State | Behaviour |
|---|---|
| Trial | Full access to trial plan features |
| Active | Normal |
| Past due | Grace period, billing warnings |
| Cancelled | Access until paid period ends |
| Suspended | Immediate restriction (admin action) |
| Expired | Read-only grace, then restricted. **Data is never auto-deleted**; retention policy documented |

---

## 5. Build phases and steps

Each phase ends with: tests green, PROGRESS.md updated, ADRs written for decisions, migration plan reviewed.
Phases 0–1 begin now; later phases proceed on your approval of each.

### Phase 0 — Audit  ✅ (this document)
- [x] Inspect repo (empty), record findings
- [x] Choose stack, write plan
- [ ] You: share existing repo / DB dump if it should be extended

### Phase 1 — SaaS foundation  ← starting now
1. Scaffold TypeScript project, lint, test runner, Docker Compose Postgres, `.env.example`
2. SQL schema: users, sessions, organisations, memberships, offices, departments, invitations,
   plans, subscriptions, licences, audit_logs
3. SQL migration: roles (`leaveby_app`), RLS policies, append-only audit log
4. `rbac` module: roles → permissions matrix, pure functions, unit-tested
5. `tenancy` module: `withTenant`, membership verification
6. `auth` module: Argon2id, sessions, register/login/logout, password reset tokens
7. Company registration (creates org + admin membership + trial subscription)
8. Cross-tenant isolation test suite
9. Minimal Company dashboard and Super Admin shell, Employee app shell

### Phase 2 — Company management  ✅ core delivered (see PROGRESS.md for leftovers)
Employee list/edit/suspend/reactivate, invitations (single + bulk CSV with validation, duplicate detection,
preview), self-onboarding flow (10 steps, mobile-first), offices, departments, licence allocation,
account-link of existing individual users without duplicates. Domain match never grants access automatically.

### Phase 3 — Subscription & billing  ✅ delivered with manual/invoice billing (card provider pending decision; see docs/BILLING.md)
Configurable plans/prices/entitlements in DB (no hardcoded prices), monthly/annual, per-licence billing,
trials, upgrade/downgrade, invoices, payment records, failed-payment/grace handling, `BillingProvider`
interface; provider selection after country/availability review; entitlement checks middleware.

### Phase 4 — Commute intelligence  ✅ delivered for TfL (National Rail, WhatsApp, address geocoding pending licences/accounts; see docs/TRANSPORT.md)
`TransportAdapter` + TfL adapter (real API, requires API key), National Rail adapter (after data-licence check),
incident store with dedupe fingerprint, departure calculator, alternative routes, notification pipeline
(preferences, consent, dedupe, delivery tracking), office-wide alerts (no route exposure), aggregated
reporting with k-anonymity. Port/preserve existing WhatsApp integration.

### Phase 5 — Morning routine coach (DONE)
Routine + tasks CRUD/reorder/templates; backward scheduling engine (pure, heavily tested);
staged countdown UI (start/pause/resume/skip/complete/add time); late-start recovery (never silently drop
tasks, flag optional ones, honest "cannot arrive on time" outcome); adaptive durations (consent-gated, min
observations, user approval); arrival status (on track / minor delay / at risk / likely late — no invented
percentages); night-before reminders; supportive tone copy; weekly reliability report (estimated ≠ verified).

### Phase 6 — Integrations & analytics (DONE)
CSV import/export hardening, documented API + signed webhooks, HR connector architecture (no fake connectors),
company analytics exports (CSV/PDF), platform analytics, system/notification health monitoring.

### Phase 7 — Production hardening (engineering DONE; readiness OPEN)
Security review, tenant-isolation and load testing, backup/restore drill, error monitoring, deployment guide,
env var docs, production-readiness checklist.

---

## 6. Rules I will follow (from the prompt)

- No destructive migrations or production DB changes without your explicit approval.
- Local dev DB ≠ staging ≠ production; a passing local migration is never reported as a production migration.
- No secrets in frontend code; no hardcoded prices; no frontend-only authorization.
- Never expose individual commute data to company admins.
- Never fabricate transport data; never claim an integration works before testing it.
- Nothing labelled production-ready unless it is.
- Every significant decision gets an ADR in `docs/adr/`.

## 7. Open questions / required approvals

| # | Item | Needed by |
|---|---|---|
| 1 | Path to the existing LeaveBy repo + sanitised DB dump (if it should be extended rather than rebuilt) | Before any migration of real data |
| 2 | Approve stack (Next.js + Postgres/RLS + Prisma) | Now — proceeding on the assumption it's fine, easy to revisit while code is small |
| 3 | Billing provider / target countries | Phase 3 |
| 4 | TfL API key; National Rail data licence; WhatsApp Business account + approved templates | Phase 4 |
| 5 | Minimum aggregation group size (default 5) and data-retention periods | Phase 4 / 7 |
