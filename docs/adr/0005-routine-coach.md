# ADR 0005 — Routine coach design

**Status:** accepted (local). **Context:** the coach handles personal habits next to commute data used by employers.

**Decisions**
1. Owner-only RLS on all routine tables, no admin policy: privacy by construction, not by UI.
2. Pure scheduling engine, tested without a clock; the service injects `now`.
3. Session snapshot of tasks at start, so editing the routine mid-morning cannot corrupt a run.
4. Stale-click guard (`expectTaskId`) on every task action (DEF-017).
5. Essential vs optional flags drive recovery; the system never decides to drop work itself.
6. Learning requires explicit consent and user approval; durations are never changed silently.
7. Estimated and self-reported arrival stored and reported separately; never presented as verified.

**Consequences:** no push reminders yet (in-app + email via existing queue); migration 013 must be signed off before any non-local run.
