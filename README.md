# LeaveBy

Commute intelligence and a morning routine coach for employers and individuals (multi-tenant B2B SaaS). Next.js 16 + PostgreSQL with row-level security. Start with `LEAVEBY_PLAN.md` (what and how), `PROGRESS.md` (where we are) and `docs/PRODUCTION_READINESS.md` (what is still open).

## Quick start (no Docker needed)
```
npm ci
cp .env.example .env          # local development values only
npm run db:dev                # embedded Postgres on :54329 (leave running), or: npm run db:up
npm run db:migrate
npm run mail:dev              # local inbox at http://localhost:8025
npm run dev                   # http://localhost:3000
npm run worker                # optional: alerts, briefings, webhooks
```
## Tests
```
npx tsc --noEmit && npx vitest run     # unit + integration (real Postgres)
npm run build && npx playwright test   # browser tests incl. accessibility
node scripts/secret-scan.mjs           # tripwire for committed secrets
npm run backup:drill                   # local rebuild-and-restore proof
```
## Contributing
- Branch from `main`, open a pull request; CI (`.github/workflows/ci.yml`) must pass.
- Enable the local hook once: `git config core.hooksPath .githooks` (secret scan + typecheck before each commit).
- Never commit `.env` or real credentials. Migrations are additive and are never applied to staging/production without sign-off.
- Docs: `docs/` (API, architecture decisions in `docs/adr/`, privacy, deployment, runbook, QA and security reviews).
