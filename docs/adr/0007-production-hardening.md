# ADR 0007 — Production hardening choices

**Status:** accepted (local).
1. **Shared state in Postgres, no Redis.** Rate limiting (atomic upsert), worker heartbeats and the worker lock all use the database we already run and back up. Costs a few DB round-trips per limited request; avoids another stateful service until load demands it.
2. **Worker = one logical process.** `pg_try_advisory_lock` makes extra workers skip, each step is isolated and heartbeat-recorded. A queue system (SQS, BullMQ...) is deferred until volume requires parallel workers; all work items are already idempotent (dedupe keys, leases, `SKIP LOCKED`).
3. **Nonce CSP without `strict-dynamic`.** Stricter than the framework default; every page is rendered per request (`force-dynamic` root layout) so it can carry a nonce. Cost: no static prerendering/CDN page caching of HTML.
4. **Own tiny error pipeline, no vendor.** Redacted JSON logs + optional https sink. Choosing Sentry/Datadog/etc. is a business decision; the hook points are in place.
5. **Backup drill instead of pretending.** A scripted rebuild-and-restore proof on the local database plus a production runbook that relies on managed PITR; the drill is not offered as the backup.
6. **Fail closed.** Guards use `IS DISTINCT FROM` / `COALESCE`; limiter falls back to stricter in-process counting; readiness fails only on DB loss (not on worker loss).
