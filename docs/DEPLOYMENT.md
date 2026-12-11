# Deployment guide

> Status: **written and partly verified locally.** Nothing here has been run on a real server, managed database or load balancer yet. See `docs/PRODUCTION_READINESS.md` for what is still open.

## Components
| Component | How it runs | Notes |
|---|---|---|
| Web app | `npm ci && npm run build && npm run start` (Next.js, Node 24) | Stateless. Run 2+ instances behind a TLS-terminating load balancer. All limiter/session state is in Postgres |
| Worker | `npm run worker` (loop) or `npm run worker:tick` from cron every minute | **Run one.** Extra workers are harmless (Postgres advisory lock: they skip) |
| Billing lifecycle | `npm run billing:run` daily | Idempotent |
| Retention | `npm run retention:run` daily | See docs/PRIVACY.md |
| PostgreSQL | Managed Postgres 16+ with point-in-time recovery | Dev uses 19 beta; **re-run the full suite on your target version** |
| SMTP | Any provider with a data-processing agreement | docs/ENVIRONMENT.md |

## Database roles (important)
Migrations run as the **owner** role (`DATABASE_OWNER_URL`); the app connects as `leaveby_app` (`DATABASE_APP_URL`): no superuser, no BYPASSRLS, not the table owner. `scripts/migrate.ts` creates the app role if missing, so on managed Postgres the owner needs CREATEROLE (or create the role yourself first). **Migrations and the full suite pass locally under a non-superuser owner (`npm run db:check-nonsuper`), but run them on a staging database on your actual provider first.** The suite's isolation sweep (`tests/integration/hardening.test.ts`) and `npm run backup:drill` must pass against staging.

## First deployment
1. Provision Postgres; create owner and app roles with strong, distinct passwords (secret manager, never in git).
2. Set the environment (docs/ENVIRONMENT.md). **Required in production:** `DATABASE_*`, `APP_URL` (https), `SMTP_*`, `INTEGRATION_ENCRYPTION_KEY` (64 hex chars; back it up separately from the database), `TFL_APP_KEY`, `BILLING_PAYMENT_INSTRUCTIONS`, `TRUST_PROXY=1` only if the proxy overwrites `X-Forwarded-For`. Never set `RATE_LIMIT_IP_SCALE`, `WEBHOOK_ALLOW_PRIVATE`, `BILLING_ALLOW_MOCK`.
3. Review, then apply migrations: `CONFIRM_NON_LOCAL_MIGRATION=yes npm run db:migrate` (the script refuses non-local hosts without it). Take a backup first.
4. Create the first super admin: `npm run admin:grant -- you@company.com`.
5. Start web instances, then the worker. Check `GET /api/health` (liveness), `GET /api/ready` (database; `worker` field is informational) and **Admin > System health** (worker steps, TfL freshness).
6. Terminate TLS at the load balancer; redirect http to https. HSTS and a per-request nonce CSP are sent by the app.
7. If the proxy rewrites the `Host` header, server actions' built-in origin check will reject posts; forward the original `Host` (or configure Next's `serverActions.allowedOrigins`).

## Zero-downtime updates
Migrations are additive and forward-only (no destructive change has been shipped). Deploy order: migrate -> web instances (rolling) -> worker. Roll back the application freely; **do not roll back the database** without a restore plan.

## Monitoring and alerting
- Probes: `/api/health`, `/api/ready`.
- Errors: structured JSON logs on stdout/stderr (secrets, tokens, addresses are redacted). Set `ERROR_WEBHOOK_URL` (https) to forward each new error (deduplicated 60 s) to your collector. **No monitoring product is connected**: wire stdout to your log platform and alert on `"level":"error"`, on `/api/ready` != 200, and on Admin > System health "worker needs attention".
- Alert on: worker heartbeat older than 10 min, webhook backlog > 50, transport data stale, notification `failed` count rising, 5xx rate.

## Backups and restore
- **Production backups = managed point-in-time recovery** (or scheduled `pg_dump -Fc`). Keep at least 30 days **[DECISION]**, encrypted, in another region/account. Test a restore **monthly**.
- `npm run backup:drill` proves the rebuild-and-restore path (schema from migrations + data reload + integrity + isolation) on the local database. It is NOT a production backup mechanism. It passed locally (36 tables, 38k rows, 8/8 checks). It has not been run against a managed database.
- After ANY restore: (1) re-apply erasure requests received since the backup (keep an erasure log outside the database, docs/PRIVACY.md), (2) verify `INTEGRATION_ENCRYPTION_KEY` is the same one, (3) run `npm run backup:drill`-style checks: RLS on every table, isolation, (4) restart the worker.

## Scaling notes
Measured locally (docs/LOAD_TEST.md): a single instance serves ~200 server-rendered page requests/s and ~400/s on light endpoints against the local database, with p95 < 150 ms at 20 concurrent clients. Per request the app makes several short database round-trips (limiter, auth, entitlements, query), so size the Postgres connection pool (`pg` default 10 per instance) and PgBouncer (transaction pooling is compatible: the tenant context is set with transaction-local `set_config`) accordingly. Known single-process pieces: the worker (by design), per-process planner cache for TfL journey results.
