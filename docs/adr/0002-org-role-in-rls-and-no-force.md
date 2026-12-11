# ADR 0002 — Verified org role in RLS policies; drop FORCE RLS; column-level grants on users

Date: 2026-11-30 · Status: accepted · Migration: `003_company_management.sql`

## Context
Phase 2 adds real admin powers (member management, imports, exports). Two weaknesses of the Phase 1 design:
1. Policies were tenant-scoped only: any *member* of a tenant could, at SQL level, read or write admin-only rows.
2. `SECURITY DEFINER` functions (login, invitations) run as the table owner. With `FORCE ROW LEVEL SECURITY` they are bound by RLS
   *unless the owner is a superuser*. Local/dev owners are superusers, so this worked locally but would break on managed Postgres.

## Decision
- `resolveTenant()` verifies an ACTIVE membership and returns the role; `withTenant()` sets `app.org_role` (transaction-local).
  Admin-only tables (invitations, licences, subscriptions, audit read, membership writes, office/department writes) require
  `app_org_role() = 'company_admin'` **in addition to** app-level RBAC. Employees see only their own membership row.
- `NO FORCE ROW LEVEL SECURITY` on all tables (RLS stays ENABLED). The app role is never the owner, so it is always bound.
- `users`: the app role has column-level SELECT (no `password_hash`) and UPDATE only on `full_name`. A company admin may see
  name/email/status of people with an active/suspended membership in the active tenant — nothing else.
- Personal tables (`commute_profiles`, `notification_preferences`, `consents`) have owner-only policies. No admin or super-admin policy exists.
- A trigger refuses to leave an organisation without an active admin (even for the owner role).

## Consequences
+ Privilege is enforced in the database, not just in app code; a missing `if (isAdmin)` cannot expose admin rows.
+ Works with a non-superuser owner (to be re-verified on a real managed instance before production — see PROGRESS).
− `app.org_role` is set by trusted server code (like `app.current_org`); a bug there is the trust boundary. It is only ever set from `resolveTenant`
  (or from the founding-admin path in `registerCompany`, which acts on a brand-new tenant).
− Employees cannot read subscription state at SQL level; employee-facing entitlements will use a narrow SECURITY DEFINER function in Phase 3.
