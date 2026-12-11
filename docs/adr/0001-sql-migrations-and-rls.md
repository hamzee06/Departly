# ADR 0001 — Plain SQL migrations + Postgres RLS for tenant isolation

Date: 2026-11-27 · Status: accepted (revisit while code is small)

## Context
Tenant isolation is the most critical requirement. The repo started empty, so no ORM was inherited.

## Decision
- PostgreSQL with `ENABLE` + `FORCE ROW LEVEL SECURITY` on every tenant/user-owned table.
- Hand-written, reviewed SQL migrations (`migrations/NNN_*.sql`) applied by `scripts/migrate.ts` as the **owner** role.
- The running app connects as `leaveby_app` (LOGIN, NOSUPERUSER, NOBYPASSRLS, not table owner).
- Tenant/user context is set per transaction via `set_config(..., is_local = true)` in `withTenant()`.
- Pre-authentication lookups (login, session resolve, user creation) go through narrow `SECURITY DEFINER` functions.
- Super admin is a DB flag (`users.platform_role`) evaluated inside policies, never a client claim.
- Prisma was dropped from the plan: its abstractions add little over RLS policies that must be reviewed as SQL.

## Consequences
+ Isolation holds even if application code forgets a `WHERE organisation_id` filter.
+ Migrations are explicit and reviewable; the runner refuses non-local targets without explicit confirmation.
− No generated types; repositories are written by hand (Zod at boundaries).
− `SECURITY DEFINER` functions are privileged: keep them tiny and review any additions.
