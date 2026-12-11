# ADR 0004 — Commute intelligence: honest data, narrow cross-user access, privacy enforced in the database

Date: 2026-12-10 · Status: accepted · Migrations: 007–011

## Context
Phase 4 needs live transport data, personalised departure times, notifications and employer-facing reporting — the area with the highest privacy risk (home locations and commute patterns) and the highest risk of presenting made-up data.

## Decisions
1. **Adapters + real fixtures.** Providers sit behind `TransportAdapter`. The TfL adapter is verified against the live API and against recorded real responses; unknown severity or malformed shapes map to *unknown* / errors — never to "good".
2. **Honest departure maths.** A pure function with two named bases (live journey, user's typical time). The only "disruption allowance" is a number the user sets themselves. Nothing is blended silently; insufficient data is reported as such.
3. **Conservative incident state.** Failed or partial polls never resolve incidents; two-poll resolution; unique open fingerprint; advisory lock.
4. **Idempotent notification queue.** `(user, channel, dedupe_key)` unique; per-day incident keys; claim-and-send with bounded retries; no network inside DB transactions.
5. **No broad system access to personal tables.** Fan-out and briefings use tiny `SECURITY DEFINER` functions (`notify_users_on_line`, `notify_briefing_candidates`, `system_user_contact`, `announcement_audience`, `org_line_audience_count`) that return only the columns needed and refuse any caller that is not the trusted `system` context.
6. **Privacy-first employer reporting in SQL.** `org_commute_report` is the only admin path to aggregates; k ≥ 5 is enforced inside the function; no identities, cohort totals or small cells leave the database; estimates are labelled as estimates.
7. **Explicit consent for third-party disclosure.** Home/work postcodes go to TfL only after an affirmative, recorded, withdrawable consent, and only the two postcodes are sent.
8. **WhatsApp is an interface with no provider.** Channel flags and consent are stored; delivery is recorded as *skipped*, never *sent*.

## Consequences
+ Wrong or missing data degrades to an explicit "unavailable"/"estimate" rather than a confident falsehood.
+ A bug in application code cannot expose individuals to administrators: the database has no path to do so.
− More SQL (functions) to review; the `system` context remains a trust boundary set only by server code.
− Per-user loops in the worker will need batching and a shared cache at scale (Phase 7).
− Only TfL is live; National Rail and WhatsApp need licences/accounts before they can exist.
