# Commute intelligence — transport, departures, notifications, alerts, reports

## Principle: never invent data
Every number shown is either **real provider data**, the **user's own input**, or an **explicitly labelled estimate**. If a provider cannot answer, LeaveBy says "unavailable" — it does not guess. Every screen that shows provider data carries the provider's attribution ("Powered by TfL Open Data") and the age of the data.

## Transport providers (adapter model)
`src/modules/transport/types.ts` defines `TransportAdapter`: `fetchLineStatuses()`, `listLines()`, optional `planJourney()`. Adding another provider or region = a new adapter; nothing else changes.

| Provider | Status | Notes |
|---|---|---|
| **TfL** (`tfl.ts`) | **Implemented and verified against the live API** | Line statuses (tube, DLR, Elizabeth line, Overground, tram), line list, Journey Planner "arrive by". Parsers are tested against real recorded responses (`tests/fixtures/`); `TFL_LIVE=1 npm test` re-checks the live API. Severity codes mapped from TfL's own `/Line/Meta/Severity` table. |
| **National Rail** | **Not implemented** | Needs a data licence / access token (e.g. Darwin / OpenLDBWS). Place a second adapter next to `tfl.ts`. Do not claim support until it exists and is tested. |
| Buses | Not implemented | Line-level bus status is large and route-based; out of scope for now. |

**Terms:** TfL requires attribution and an app key for production use (`TFL_APP_KEY`); check TfL's current open-data terms before launch. Without a key, TfL applies a low anonymous rate limit.

## How it runs (worker)
`npm run worker` (loop, default every 60 s) or `npm run worker:tick` (single pass, cron-friendly):
1. **Poll** TfL → durable incident history (`transport_incidents`), poll log (`transport_poll_runs`).
2. **Alert** people who use a newly disrupted line.
3. **Briefings / reminders / departure updates** for people whose commute is near.
4. **Deliver** queued email (bounded retries). WhatsApp rows are marked *skipped: whatsapp_not_configured* — **no WhatsApp provider exists yet and nothing is claimed as sent**.

All steps are idempotent; overlapping ticks are safe. The web app never polls transport itself.

### Incident rules (`poller.ts`)
- A **failed poll changes nothing** (missing data is never read as "resolved").
- A line with an **empty or unrecognised** status list is *unknown*, not good — its incidents stay open.
- An incident resolves only after being absent from **two consecutive successful polls** (anti-flapping).
- Fingerprint = provider | line | severity code. A severity change is a **new** incident (a meaningful change); a reason-text update is just an update.
- Only disruptions are stored (not "good"/info). A Postgres advisory lock + unique open-incident index prevent duplicates from concurrent pollers.

## Departure calculation (`commute/departure.ts`, pure)
Two bases, never silently blended:
- **Live journey** — TfL Journey Planner result (arrive-by). Its times already reflect disruption it knows about. Used **only with the employee's explicit consent** to send their **home and work postcodes (nothing else)** to TfL, and only when both addresses contain a UK postcode. Addresses are never geocoded. Consent and withdrawal are recorded (append-only).
- **Baseline estimate** — the employee's own *typical door-to-door minutes*, plus **their own chosen allowance** only when a selected line has serious disruption **and** transport data is fresh. Minor delays are mentioned but never change the time.
- Neither available → "insufficient data" and nothing is sent.

Status: *On track / Minor delay / At risk / Likely late / Unknown*. No probabilities are shown. Wording is supportive and never blames. After the required arrival time, the Today card says the commute is over and shows the next working day (it never says "late" all afternoon).
Worked example from the brief: arrive 09:00, journey 45, buffer 15 → leave 08:00 (unit-tested).

Web requests use a fast-failing planner (4 s, no retries) with a 5-minute success cache and a 60-second failure memory, so a TfL outage cannot make pages hang.

## Notifications (`notifications/`)
- One row per (person, channel, `dedupe_key`) — **the same event can never notify the same person twice** on a channel (DB-enforced).
- Rows are created only for channels the person enabled; WhatsApp also needs a recorded consent + number.
- In-app is instant; email is queued and delivered with claim-and-send (no network inside a DB transaction), max 3 attempts, spaced 5 min apart. Subjects are single-line (control characters stripped); every email carries a "change your notification settings" footer.
- Pushed alerts: severe, suspended, part-suspended, closed, part-closed, reduced service, diverted. Not pushed: minor delays, info, planned works. **Quiet hours 22:00–05:00 local** and non-working days are skipped (the morning briefing covers them).
- Briefing ≈ 60 min before the recommended departure; "time to leave" reminder within 15 min; a departure **update** only if it moved by ≥ 5 min — each at most once per day.
- Employees see only their own notifications; no admin policy exists.

## Office-wide alerts (`alerts/announcements.ts`)
Company admin → employees who **opted in** to workplace alerts, optionally only those who use one line. Requires the `office_alerts` plan feature and a writable subscription. The admin never sees recipients or who uses which line; a **line-targeted send is refused when fewer than 5 employees use that line** (it would single people out); exact audience sizes below 5 are never shown; the same message cannot be sent twice in a day; delivery is shown as aggregate counts only.

## Aggregated reports (`reporting/`, migration 010)
The database function `org_commute_report` is the **only** door to commute data for admins. It returns numbers only; every count below the minimum group size (**5, enforced in SQL and in the app**) is suppressed; no cohort totals are returned next to per-line counts and percentages are rounded to 5% (prevents subtraction attacks); lines used by fewer than 5 are omitted with no "other" row. Exposure figures are **estimates** from public disruption data and the lines employees chose — **never** lateness, travel or attendance. Basic plans get the overview; advanced plans add weekly exposure, most-affected lines, journey/arrival bands, disruption timing and engagement. CSV export is supported (aggregates only, audit-logged). **PDF export is not built.**

## Known limitations
- Bulk fan-out, briefings and report queries are straightforward (per-user) implementations; at large scale they need batching/queues (Phase 7). Briefings call the planner per consenting user, which can approach TfL rate limits — a shared cache and key are required before large rollout.
- Plan/journey cache is per process.
- Line choice is manual (no route inference); only TfL rail-type lines are selectable.
- "Alternative route" suggestions come from the planner when live planning is on; there is no alternative in baseline mode.
- Departure estimates assume the employee's typical time is accurate; users are told it is an estimate.
