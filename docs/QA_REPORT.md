# LeaveBy — QA Report

Scope: Phases 0–4 plus the privacy workstream (foundation, company management, billing, commute intelligence, account/privacy). Environment: **local development database only**.
Policy: after every phase a QA pass is done, defects are fixed and each fix gets a regression test. This file is updated each phase.

## Latest results (end of Phase 7)

| Suite | Tests | Result |
|---|---|---|
| Unit (RBAC, CSV, billing maths, access matrix, transport parsers on REAL TfL data, time zones, departure calculator, text hygiene) | 175 (+1 opt-in live-API test) | all pass |
| Integration against real Postgres as the least-privilege role (tenancy, auth, billing, transport poller, commute service, notifications, alerts, reports, ...) | 298 | all pass |
| Browser e2e (Playwright + axe): journey, company mgmt, security/access/a11y, billing, Phase 4, privacy, Phase 5 routine coach, Phase 6 integrations, Phase 7 hardening (CSP, limiter, health, worker) | 79 | all pass |
| Live TfL API (`TFL_LIVE=1`): statuses, line list, Journey Planner | 1 | passes (verified 2026-12-10) |
| Typecheck, production build, `npm audit` | — | clean, 0 vulnerabilities |

Earlier full runs were repeated back-to-back to check for flakiness; results were identical.

## Defects found and fixed

| ID | Sev | Phase | Defect | How found | Fix | Regression test |
|---|---|---|---|---|---|---|
| DEF-001 | High | 2 | Licence limit could be exceeded: 4 simultaneous invitation acceptances all succeeded with 2 seats free (check-then-insert, no lock) | Concurrency test | Row lock on the subscription before counting (migration 004) | `qa-concurrency-and-abuse` |
| DEF-002 | High | 2 | Same race when reactivating members concurrently | Concurrency test | Same lock in `setStatus` | `qa-concurrency-and-abuse` |
| DEF-003 | Medium | 2 | Content spoofing: pages displayed any text from `?ok=` / `?error=` in the URL, so a crafted link could show attacker-chosen messages on our domain | Security review | Result messages moved to a short-lived, server-set, path-bound cookie; URL params ignored | `qa.spec` content spoofing |
| DEF-004 | Medium | 2 | CSV import rejected semicolon- and tab-delimited files (default for Excel in many locales) as "no email column" | Exploratory review | Delimiter detection | `csv.test` |
| DEF-005 | Medium | 2 | Accessibility (WCAG AA): badge text contrast 4.47:1 (needs 4.5:1); inline links distinguishable by colour only | axe scan | Darker badge ink; links underlined | `qa.spec`, `billing.spec` axe scans |
| DEF-006 | Medium | 3 | Super Admin companies/invoices pages rendered every row; ~10 s with ~300 companies | Slow e2e step | Pagination (25/page) + name search with LIKE-wildcard escaping; overview uses aggregates | `billing.test` pagination, `billing.spec` |
| DEF-007 | Low | 3 | Lifecycle re-logged the same error for a stuck tenant on every run (audit flood); the system context also could not read the audit log | Real run of `billing:run` | Log identical error once/day per tenant; policy fix (migration 006) | `billing.test` (broken tenant isolated + logged once) |
| DEF-008 | Medium | 3 | A bank reference reused for a *different* invoice was silently treated as a duplicate, leaving the second invoice unpaid with a misleading message | Review of payment path | Explicit 409 refusal | `billing.test` |

| DEF-009 | Medium | 4 | Accessibility: the shared warning colour pair was 4.44:1 (needs 4.5:1), affecting every warning alert and badge | axe scan of new pages | Darker `--warn` token | `phase4.spec` axe scans |
| DEF-010 | Medium | 4 | After the arrival time the Today card kept saying "you would arrive after 09:00 ... let your team know" all afternoon | Exploratory review (time-of-day) | New `after_arrival` state: "commute is over", next working day shown | `commute-service.test` |
| DEF-011 | Medium | 4 | Email subject could contain control characters (header-injection risk); emails had no way to change notification settings | Security review | Subjects sanitised to one line; footer with settings link | `notifications.test` |
| DEF-012 | Low | 4 | Cached live journey could be served for a changed address for up to 5 minutes | Review | Cache key includes both postcodes | `commute-service.test` |
| DEF-013 | **High** | 4 | A malformed/partial TfL reply (lines with empty or unrecognised statuses) was read as "good" and would silently resolve every open incident | Failure-mode review | Such lines count as *unknown* and never resolve incidents | `transport-poller.test` |
| DEF-014 | Medium | 4 | Web page could block ~30 s during a TfL outage (10 s timeout x 3 attempts) and retried on every view; my first fix extended the failure window on every cached hit so it never recovered | Review, then the new test | Web adapter: 4 s, no retries; 60 s failure memory that starts at the last REAL attempt | `commute-service.test` |
| DEF-015 | Low-Med | 4 | A NUL character in an announcement title/message caused a database error (HTTP 500) instead of a clean outcome | Input fuzzing in tests | `cleanLine`/`cleanText` at the input boundary and in the queue | `text.test`, `alerts-and-reports.test` |
| DEF-016 | Medium | 4/privacy | If a person was erased between the worker deciding to notify them and inserting the notification, the foreign-key error failed the WHOLE batch, so every other recipient missed their alert | Failure-mode review of the new erasure feature | Per-recipient savepoint: an erased recipient is skipped, everyone else is notified | `privacy.test` |

| DEF-017 | Medium | 5 | A double-click (or a stale second tab) on "Done" completed the NEXT activity too, silently skipping real time | Failure-mode review of the coach actions | Every complete/skip/extend carries the id of the activity it was meant for; a stale click gets a 409 and changes nothing | `routine-service.test` |
| DEF-018 | Medium | 5 | On a UTC+ machine, `DATE` columns were converted by the driver and shifted a day, breaking "today's" session and weekly grouping | Integration run on a UTC+5 workstation | Date type parsed as plain `YYYY-MM-DD` strings in the pool | `routine-service.test` |

| DEF-019 | Medium | 6 | A short outage of a customer's webhook receiver during a burst of events (e.g. a bulk import) disabled the endpoint within one worker tick; events are not queued while an endpoint is disabled, so they were lost | Failure-mode review of the delivery worker | Disable only after 15+ failures AND 6 hours of continuous failure (migration 015); a success resets; UI/docs say events are not queued while disabled | `integrations.test` |
| DEF-020 | Low | 6 | Pages with wide tables scrolled sideways on a phone: the content grid column grew to the table's width, and visually-hidden table headers escaped the scroll container | Phone-layout browser test | `minmax(0,1fr)` grid columns and a positioned `.table-wrap`; applies to every company/admin page | `integrations.spec` |
| DEF-021 | Low | 6 | The integrations page showed no result message after revoke/disable/delete (the Flash component was not rendered) | Browser test | Rendered `<Flash>` | `integrations.spec` |

| DEF-022 | Medium | 7 | The new `worker_status()` guard evaluated to NULL for users without an org role, so any signed-in user could read worker heartbeats | Hardening test (before release) | `COALESCE` guard, migration 017; every other guard already used `IS DISTINCT FROM` | `hardening.test` |
| DEF-023 | Medium | 7 | The first nonce CSP used `strict-dynamic`, which let a DOM-injected inline script run | Real-browser injection test | Dropped `strict-dynamic`; injected scripts are blocked | `hardening.spec`, `ops.test` |
| DEF-024 | Low | 7 | Large API bodies were fully read before the size check | Security review | Content-Length checked first | review |

Design flaw caught in review before release (not a shipped defect): the first draft of the employer report returned a cohort total next to per-line counts and an exact affected head-count next to a percentage, which would have let a reader subtract their way to a hidden small group. Removed; percentages are rounded to 5%, no totals beside per-line counts.

Test-infrastructure findings (not product defects): delivery tests must be scoped to their own users (`deliverQueued(..., { userIds })`), because a real worker run had left a backlog of queued mail to test addresses in the dev DB; the per-account login rate limit (8 / 15 min) is a real defence, so e2e tests now log in once per user and reuse the session; IP-based limits can be scaled with `RATE_LIMIT_IP_SCALE` for the shared test IP only.

Correction to an earlier note: multipart POSTs from `curl` / Node `fetch` being "aborted" was **not** an environment quirk. Next.js rejects Server Action requests whose origin does not match ("Invalid Server Actions request" in the server log), which is the CSRF protection working. The browser-based CSRF test now proves it.

## Verified security properties (automated)

- Role/area matrix over HTTP for anonymous, plain user, company admin, super admin (admin areas return 404 to non-super-admins; company areas 404 to non-admins and to the platform admin)
- Cross-tenant: Org A cannot read/write Org B rows (members, invitations, offices, invoices, payments, subscriptions, audit)
- Company admin and super admin cannot read any employee commute profile, preferences or consents (RLS has no such policy)
- App DB role cannot read `password_hash`, cannot DELETE invoices/payments/audit rows, cannot UPDATE audit rows
- Company admin cannot write invoices/payments directly; only the trusted billing context or a super admin can
- The DB (not just the app) refuses plan/price writes from non-super-admins
- Security headers, HttpOnly + SameSite=Lax session cookie, XSS output escaping, open-redirect rejection, cross-site form submission rejected, login enumeration parity, login rate limit
- Last active admin of an organisation cannot be removed even by direct SQL
- SQL-injection style input is stored as data; search wildcards are literal
- Phase 4: employees' commute lines, notifications, preferences, consents and profiles are unreadable by company admins and the platform admin (RLS has no such policy); the cross-user lookup functions refuse non-system callers; the report function refuses other organisations, employees and non-admins and enforces k >= 5 even if asked for 1; reports contain no addresses, emails or names; admin pages were scanned for employees' addresses
- Privacy: export contains only the caller's own data and no secrets; erasure leaves zero rows in ANY table with a foreign key to users (discovered from the catalogue); wrong password / wrong phrase / sole admin / platform admin all refuse and delete nothing; no one (including admins) can call another person's export, erasure, password or leave functions; withdrawing a consent is immediate, recorded, idempotent and really stops the behaviour; retention never touches audit logs, invoices, payments or queued mail
- Phase 4: the same disruption never notifies the same person twice (re-poll, re-run, concurrent runs); minor delays and info never push; quiet hours and non-working days respected; WhatsApp is never recorded as sent; consent to send postcodes to TfL is explicit, off by default, recorded and withdrawable

## Known limitations and open risks (not defects; tracked)

1. **Migrations 003–006 only run against the local dev DB, which uses a *superuser* owner.** They were written for a non-superuser owner (managed Postgres) but that has not been tested. Must be verified before production.
2. Local DB is PostgreSQL **19 beta** (embedded) vs 16 pinned in `docker-compose.yml`. Re-run the whole suite on 16 before production.
3. **No real payment provider is connected.** Only "manual" (invoice / bank transfer) works end to end. The `mock` provider exists for tests and is refused in production. Card payments, provider webhooks and refunds are **not built or tested**. See `docs/BILLING.md`.
4. **VAT / sales tax is not calculated** (invoices show "Not calculated"). Needs a decision before real invoicing.
5. Invoice PDF export not built (printable HTML invoice page only). Currency selection is not exposed in the UI (defaults to GBP; prices can exist in other currencies).
6. Lifecycle job is a script (`npm run billing:run`), not yet a scheduled worker with monitoring; bulk invitation sending still runs inside the HTTP request (capped at 200 rows).
7. Rate limiter is in-memory (per process). Needs a shared store before running multiple instances.
8. CSP still allows inline scripts/styles (Next bootstrap). Nonce-based CSP planned for hardening.
9. A company admin who administers more than one organisation always lands in the first; there is no organisation switcher yet.
10. Email provider is untested against a real third-party SMTP service (local SMTP server only).
11. No load/performance testing beyond the pagination fix; no backup/restore drill yet (Phase 7).
12. **Phase 4:** WhatsApp is not connected (messages are recorded as *skipped*); National Rail is not implemented; PDF report export is not built; fan-out, briefings and report queries are per-user loops that need batching/queues and a shared cache at scale; the journey-planner cache is per process; briefings call TfL per consenting user, so a registered key and shared cache are needed before a large rollout; no geocoding (live planning needs a UK postcode typed in the address); TfL terms/attribution should be re-checked before launch.
14. **Phase 5:** an activity "reminder" is an in-app time's-up alert with vibration only (no push notifications); the arrival estimate when leaving later than recommended uses the journey time at planning, not a fresh live query; the night-before reminder has no weather (not invented); individuals get the coach free (no consumer billing built); the coach e2e tests step aside within 2 hours of midnight because "today's" arrival time would fall on the next day.
17. **Phase 7:** the app is not production-ready (see docs/PRODUCTION_READINESS.md); load numbers are a single-laptop baseline; the backup drill is not a production backup; migrations 003-017 untested under a non-superuser owner.
16. The admin plans page lists every plan with no pagination. A real catalogue is small, but the shared local dev DB accumulates test plans (100+), which slowed that page enough to make one billing browser test time out; the test now allows 20 s. Paginate or cap the page if catalogues ever grow.
15. **Phase 6:** no connectors to named HR products and no SCIM (the REST API, webhooks and CSV are the supported surface); no server-side PDF (browser print/save-as-PDF only); webhook delivery runs in the single worker process and is at-least-once; events during a disabled period are not queued; the roster endpoint loads the whole member list before paging (fine for thousands, not for very large tenants); `INTEGRATION_ENCRYPTION_KEY` must be provisioned and backed up in production; API rate limiting is in-memory per process like the other limiter.
13. Billing page shows the subscription state at request time; there is no live push when an admin records a payment (a refresh is needed).

## How to run everything

```
npm run db:dev          # local Postgres (or: npm run db:up with Docker)
npm run db:migrate
npm run mail:dev        # local mail inbox (e2e starts it automatically if missing)
npm test                # unit + integration (needs the DB)
npm run build && npm run e2e   # browser tests (starts its own app server)
npm run billing:run     # lifecycle job (idempotent)
```
