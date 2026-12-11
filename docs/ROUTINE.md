# Morning routine coach (Phase 5)

## What it does
A personal routine (ordered activities with minutes, optional/essential flags, notes, in-app alert) that is scheduled **backwards from the real arrival deadline**. The deadline never moves; if a disruption makes the journey longer, the recommended start moves earlier and the person is told.

Pure logic lives in `src/modules/routine/schedule.ts` (no clock, DB or network). DB access and rules in `service.ts`; worker notifications in `notifications.ts`.

## Rules that matter
- **Essential** activities (e.g. a safety check) are never suggested for skipping; skipping one manually needs an explicit confirmation. Optional and essential cannot both be set.
- Late-start recovery offers only optional, non-essential activities, and nothing is removed unless the person ticks it. If the deadline cannot be met the message says so plainly.
- Status words: On track / Minor delay / At risk / Likely late, from the margin in minutes. No percentages, nothing invented when no journey estimate exists ("unknown").
- Learning from history is **opt-in** (consent event `routine_learning`), needs at least 5 observations, only *suggests*, and is dismissible/withdrawable at any time.
- The weekly report keeps **estimated arrival** (computed when leaving) separate from **self-reported arrival**. LeaveBy cannot verify arrival; the person can correct any record.
- Tone is calm and non-judgmental (tested for blame words).

## Access and privacy
Routine tables are owner-only under RLS: no company-admin policy exists, so employers cannot read routines even through SQL. Included in data export, erasure, and 400-day retention. See `docs/PRIVACY.md`.
Employees of an organisation need the `morning_coach` plan feature and a live subscription; individuals are allowed.

## Notifications (worker tick)
`routine_start`, `routine_update` (start moved by 5+ min), `night_before` (user-chosen time, working days only), `weekly_report` (Monday morning). All deduplicated per user/day.
