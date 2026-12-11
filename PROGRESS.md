# LeaveBy — Development Progress

Last updated: 2026-12-10 (privacy workstream complete) · Environment: **local development database only** (no staging/production touched)
Build mode: **greenfield** · Web: **Next.js 16** · DB: **PostgreSQL + RLS** · QA detail: [docs/QA_REPORT.md](docs/QA_REPORT.md)

## Status by phase

| Phase | Status |
|---|---|
| 0 Audit & plan | Done |
| 1 SaaS foundation | Done |
| 2 Company management | Done, including the privacy leftovers (see below); a few small items remain |
| 3 Subscription & billing | Done for invoice/bank-transfer billing; card provider not chosen |
| **4 Commute intelligence** | **Done for TfL.** National Rail, WhatsApp delivery, address geocoding need licences/accounts |
| **5 Morning routine coach** | **Done** (see below). Reminders are in-app only; no push |
| **6 Integrations & analytics** | **Done** (see below). No connectors to named HR products; no server-side PDF |
| **7 Production hardening** | **Engineering done, NOT production-ready**: see docs/PRODUCTION_READINESS.md for the open blocking items |

## Privacy workstream delivered (latest round)
Full detail: [docs/PRIVACY.md](docs/PRIVACY.md). All from `/app/account`, reachable from every area's header.
- **Download my data** (UK GDPR access/portability): complete JSON of everything held about the person; never secrets or anyone else's data; audit-logged.
- **Delete my account** (erasure): password + typed `DELETE`; erases the person and everything keyed to them (verified generically across **every** table that references users, so future tables are covered); org-held invitation emails anonymised; audit trail kept without the person; confirmation email. Refused for the **sole administrator** of a company (must hand over first) and for platform admins; a wrong attempt changes nothing.
- **Leave an organisation**: licence freed, org link removed, personal data kept, workplace alerts stop.
- **Consents**: view state, **withdraw each one immediately** (live planning, WhatsApp, workplace alerts), full append-only history; WhatsApp number erased on withdrawal.
- **Profile & password**: change name; change password (current password required, policy enforced, all other sessions signed out, reset links burned, security email sent).
- **Retention job** `npm run retention:run`: purges old notifications, poll logs, resolved disruption history, expired sessions/tokens; never touches audit logs, invoices, payments or queued mail.
- QA found and fixed one more defect (DEF-016: an erased user could fail a whole notification batch).

## Phase 4 delivered
Full detail: [docs/TRANSPORT.md](docs/TRANSPORT.md), [ADR 0004](docs/adr/0004-commute-intelligence-architecture.md)
- **Real TfL integration**, verified against the live API (statuses, line list, Journey Planner "arrive by") and against recorded real responses. Adapter model for adding providers.
- **Incident history** with conservative rules (failed/partial polls never resolve anything; anti-flapping; no duplicates under concurrency).
- **Departure calculation:** live journey (only with the employee's explicit, recorded, withdrawable consent to send *two postcodes* to TfL) or the employee's own typical time + their own disruption allowance. Statuses On track / Minor delay / At risk / Likely late / Unknown. Never invents delay minutes; says "unavailable"/"estimate" plainly. Worked example from the brief is a unit test.
- **Notifications:** morning briefing, leave reminder, updated departure, serious-disruption alerts. Idempotent (same event never notifies a person twice), preference- and consent-respecting, quiet hours, bounded email retries. In-app inbox with unread badge.
- **Office-wide alerts** for companies: opted-in employees only, optional line targeting (refused below 5 people), no recipient visibility, duplicate protection, aggregate delivery tracking.
- **Privacy-first aggregated reports** (enforced inside the database, k ≥ 5, estimates labelled, CSV export): configured commuters, lines in use, % affected now, weekly exposure, most-affected lines, journey/arrival bands, engagement.
- **Super Admin system health:** transport freshness and poll log, notification delivery counts.
- **Worker:** `npm run worker` / `worker:tick`. First real tick against live TfL polled 20 lines and recorded 7 genuine current incidents.

## QA round (Phase 4)
7 more defects found and fixed with regression tests — one **high** (a malformed TfL reply could silently resolve all incidents), five medium (warning-colour contrast, "you're late" shown all afternoon, email subject injection + no preferences footer, web page could hang ~30 s during a TfL outage, no-recovery bug in my own first fix), plus low-severity cache-key and NUL-character input issues. One privacy design flaw (report subtraction) was caught in review before release. See the report.

## Phase 5 delivered
Customisable routine (add/edit/remove/reorder, templates, optional vs essential activities) · backward scheduling from the real arrival deadline (the deadline never moves) · staged countdown (start/pause/resume/done/skip/+2/+5 min, large mobile-first UI) · late-start recovery (only optional, non-essential activities are ever offered; nothing is removed unless the person ticks it; honest "cannot make it" outcome) · arrival confidence (On track / Minor delay / At risk / Likely late, no percentages) · consent-gated adaptive durations (suggestions only, minimum 5 observations, user approves) · night-before and start-time reminders, weekly report that keeps *estimated* and *self-reported* arrival separate and lets the user correct records · routine data in export, erasure and 400-day retention · migration 013 (local DB only). Details: `docs/ROUTINE.md`, `docs/adr/0005-routine-coach.md`.

## Phase 6 delivered
Company area **Integrations** page: scoped API keys (hash-only, shown once, expiry, revoke, creator must stay an active admin) · REST API v1 (roster read/diff/invitations, aggregate report, OpenAPI document) · signed webhooks for membership events (trigger-based, encrypted secrets, rotation, SSRF guard incl. connect-time check, retries, back-off, auto-disable after sustained failure, delivery log, test event, 30-day retention) · HR connector interface with an intentionally empty registry · print/save-as-PDF for the company report · **Platform analytics** (counts only, CSV) for the super admin · migrations 014-015 (local DB only). Docs: `docs/API.md`, `docs/INTEGRATIONS.md`, `docs/adr/0006-integrations.md`.

## Phase 7 delivered
Nonce-based CSP (browser-verified, `src/proxy.ts`) · shared Postgres rate limiter · worker with isolated steps, heartbeats, single-leader advisory lock, health shown on Admin > System health · `/api/health` + `/api/ready` · structured redacted logging, `instrumentation.ts`, optional `ERROR_WEBHOOK_URL` sink · catalogue-driven tenant-isolation sweep and a 300-transaction concurrency leak test · load-test script and baseline (`docs/LOAD_TEST.md`) · scripted backup/restore drill (`npm run backup:drill`, 8/8 checks locally) · internal security review with fixes (`docs/SECURITY_REVIEW.md`) · deployment guide, runbook, readiness checklist · migrations 016-017 (local DB only).

## Pending — Phase 2 / privacy leftovers
**Email change with verification** (so far email is fixed); flexible per-office/department schedules; domain-based invite hints (never auto-grant); organisation switcher for multi-org admins; **closing a whole company** (the sole admin currently cannot delete their account; a company-closure workflow with data export/erasure for the organisation is not built); formal privacy notice/cookie wording, DPAs, RoPA, DPIA, backup-retention and breach-response policy (**[DECISION]** items in docs/PRIVACY.md).

## Pending — Phase 3 leftovers (need decisions)
Card/direct-debit provider + webhooks + refunds · **VAT / sales tax** · invoice PDF · currency picker in the UI · lifecycle as a monitored worker.

## Pending — Phase 4 leftovers (need external accounts/decisions)
National Rail data licence + adapter · **WhatsApp Business account + approved templates** (currently recorded as *skipped*, never *sent*) · address geocoding provider (today live planning needs a UK postcode typed in the address) · PDF report export · TfL production key (`TFL_APP_KEY`) and a check of TfL's current open-data terms.

## Known gaps / risks
- Migrations 001–017 now apply and the full test suite passes under a NON-superuser owner (local embedded Postgres, `npm run db:check-nonsuper`); still to verify on a managed provider and on PostgreSQL 16 (CI does the latter once pushed). (010 was revised once on the local DB before any wider use.) Migrations 012 (privacy functions) 013 (routine coach) 014-015 (integrations) and 016-017 (ops hardening) are also local-only.
- Local DB is PostgreSQL 19 beta vs 16 in `docker-compose.yml` — re-run the suite on 16.
- Bulk invitation sending runs inside the request (capped at 200 rows); the worker is one logical process (by design, see ADR 0007); per-user loops need batching at scale; the TfL planner cache is per process.
- Git + CI files exist (`.github/workflows/ci.yml`) but CI has never run on a hosted runner (no remote yet); no monitoring product; no real managed-database restore yet. See docs/PRODUCTION_READINESS.md.
- Email only verified against a local SMTP server, not a real provider; emails are not verified at signup.
- Load testing is a single-laptop baseline only (docs/LOAD_TEST.md).
- Notification and incident history have no retention/purge job yet.

## Required approvals / decisions
| Item | Status |
|---|---|
| Migrations 003–017 (RLS changes, billing/transport/notification tables, SECURITY DEFINER functions incl. account erasure) | Applied to **local dev DB only**; need your sign-off before any staging/production run |
| Payment provider + countries; VAT approach; bank instructions text | **Open** (docs/BILLING.md) |
| TfL production key & terms check; National Rail licence; WhatsApp Business account/templates; geocoding provider | **Open** |
| Production email provider + data-processing terms; retention periods for audit logs/ended companies; backup policy | Open (docs/PRIVACY.md) |

## Tests (local dev DB) — all passing
| Suite | Result |
|---|---|
| Typecheck · `next build` · `npm audit` | clean · passing · 0 vulnerabilities |
| Unit | 175 / 175 (+1 opt-in live-API test, passing when run) |
| Integration (real Postgres, least-privilege role) | 298 / 298 |
| Browser e2e (Playwright + axe accessibility) | 79 / 79 |
