# Environment variables

Copy `.env.example` to `.env`. **Never commit `.env`** (it is gitignored). Secrets belong in `.env` / a secret manager only.

| Variable | Purpose | Notes |
|---|---|---|
| `DATABASE_OWNER_URL` | Runs migrations + out-of-band admin scripts | Never used by the running app |
| `DATABASE_APP_URL` | App connection (role `leaveby_app`, subject to RLS) | Non-superuser, no BYPASSRLS |
| `APP_URL` | Base URL used in emailed links | e.g. `http://localhost:3000` |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | Email delivery over SMTP | Unset `SMTP_HOST`: dev logs to console, production refuses to send |
| `RATE_LIMIT_IP_SCALE` | Multiplies IP-based rate limits (1-100, default 1). **Tests only** — leave unset in production | Per-account login limits are never scaled |
| `TFL_APP_KEY` | TfL Unified API application key (server-side only, never sent to the browser) | Optional locally; **required for production** (anonymous use is heavily rate-limited). Register at TfL's API portal |
| `REPORT_MIN_GROUP_SIZE` | Minimum group size for employer-facing statistics and line targeting | Default 5. Values below 5 are ignored (floor is also enforced in SQL) |
| `WORKER_INTERVAL_SECONDS` | Loop interval for `npm run worker` | Default 60, minimum 15 |
| `BILLING_PAYMENT_INSTRUCTIONS` | Text shown on invoices for bank-transfer payment | Required before real invoices |
| `RETENTION_NOTIFICATION_DAYS` / `RETENTION_POLL_RUN_DAYS` / `RETENTION_INCIDENT_DAYS` | Retention for operational data (defaults 180 / 90 / 730; minimums 30 / 7 / 200) | See docs/PRIVACY.md. Audit logs and invoices are never purged |
| `INTEGRATION_ENCRYPTION_KEY` | 32 random bytes (64 hex chars) that encrypt webhook signing secrets at rest | **Required in production** (the app refuses to store secrets without it). Changing it makes existing secrets unreadable: owners must rotate them. Dev/tests use a built-in insecure key |
| `ERROR_WEBHOOK_URL` | https endpoint that receives a small JSON document for each new server error (deduplicated 60 s; no bodies, cookies or query strings) | Optional. No monitoring vendor is connected |
| `WEBHOOK_ALLOW_PRIVATE` | `1` allows webhook URLs on localhost/private addresses | **Local testing only**; ignored in production |
| `TRUST_PROXY` | `1` only when behind a proxy you control | Enables `x-forwarded-for` for rate limiting |

## Email for local testing (free)
1. `npm run mail:dev` — local SMTP catcher on `127.0.0.1:1025` with a web inbox at http://localhost:8025 (in memory, localhost only).
2. Keep `SMTP_HOST=127.0.0.1`, `SMTP_PORT=1025`, no user/pass.

## Real delivery while testing (free tiers)
Any SMTP provider works by changing env vars only — no code changes:
- **Brevo** (free daily quota): `SMTP_HOST=smtp-relay.brevo.com`, port 587, SMTP login/key from your Brevo account.
- **Gmail**: `smtp.gmail.com`, port 587, an *app password* (not your account password).
- **Ethereal** (fake inbox, nothing is really delivered): create a throwaway account at ethereal.email.

Using a third-party relay sends invitation/reset links through that provider. Use throwaway or test addresses only until a production provider and data-processing terms are agreed.

## Local development commands
| Command | What it does |
|---|---|
| `npm run db:dev` | Docker-free local Postgres on port 54329 (or `npm run db:up` with Docker) |
| `npm run db:migrate` | Apply `migrations/*.sql` (refuses non-local hosts without `CONFIRM_NON_LOCAL_MIGRATION=yes`) |
| `npm run mail:dev` | Local mail catcher + inbox |
| `npm run build && npm run start` | Production build / server |
| `npm test` | Unit + integration (needs the dev DB running) |
| `npm run e2e` | Browser tests (needs dev DB + `npm run build`; starts its own app server) |
| `npm run worker` / `npm run worker:tick` | Transport poll + alerts + briefings + email delivery (loop / once) |
| `npm run retention:run` | Purge operational data past retention (schedule daily) |
| `npm run billing:run` | Subscription lifecycle job (idempotent) |
| `TFL_LIVE=1 npx vitest run tests/unit/transport.test.ts` | Re-verify the adapter against the live TfL API |
| `npm run admin:grant -- <email>` | Make an existing user a super admin (owner DB role, audit-logged) |
