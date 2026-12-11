import type pg from "pg";
import { getAppPool } from "../../db/pool";

/** Verified request context. organisationId is NEVER taken directly from a client. */
/** "system" is a trusted server-side context for the billing service / background jobs. Never derived from a client. */
export type OrgRole = "company_admin" | "employee" | "system";
export interface TenantContext {
  userId: string;
  organisationId: string | null;
  /** Role from a VERIFIED active membership (set by resolveTenant). Drives admin-only RLS policies. Absent => no admin rights. */
  orgRole?: OrgRole;
}

export type Tx = pg.PoolClient;

/**
 * The only supported way to get a DB handle. Sets the tenant/user context with set_config(..., is_local=true)
 * (transaction-scoped, so it cannot leak across pooled connections) and runs fn in a transaction.
 * Background jobs must use this too, with a re-verified context.
 */
export async function withTenant<T>(ctx: TenantContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await getAppPool().connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.current_user', $1, true), set_config('app.current_org', $2, true), set_config('app.org_role', $3, true)",
      [ctx.userId, ctx.organisationId ?? "", ctx.orgRole ?? ""],
    );
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export class NotAMemberError extends Error {
  readonly status = 403;
  constructor() {
    super("Not an active member of this organisation");
  }
}

export interface VerifiedMembership {
  organisationId: string;
  role: "company_admin" | "employee";
  membershipId: string;
}

/**
 * Turns a client-supplied organisation id into a verified TenantContext by checking an ACTIVE membership
 * of the (already authenticated) user, under a user-only context. Throws if there is none.
 */
export async function resolveTenant(
  userId: string,
  requestedOrgId: string,
): Promise<{ ctx: TenantContext; membership: VerifiedMembership }> {
  const m = await withTenant({ userId, organisationId: null }, async (tx) => {
    const r = await tx.query(
      `SELECT m.id, m.role FROM memberships m JOIN organisations o ON o.id = m.organisation_id
       WHERE m.user_id = $1 AND m.organisation_id = $2 AND m.status = 'active' AND o.status = 'active'`,
      [userId, requestedOrgId],
    );
    return r.rows[0] as { id: string; role: "company_admin" | "employee" } | undefined;
  });
  if (!m) throw new NotAMemberError();
  return {
    ctx: { userId, organisationId: requestedOrgId, orgRole: m.role },
    membership: { organisationId: requestedOrgId, role: m.role, membershipId: m.id },
  };
}
