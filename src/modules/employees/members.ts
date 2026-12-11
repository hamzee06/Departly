import { assertWritable } from "../entitlements/entitlements";
import { AppError } from "../errors";
import { writeAudit } from "../audit/audit";
import { assertCan, type Role } from "../rbac/permissions";
import { withTenant, type TenantContext, type Tx } from "../tenancy/withTenant";

export interface MemberRow {
  membershipId: string;
  fullName: string;
  email: string;
  role: "company_admin" | "employee";
  status: "active" | "suspended";
  departmentId: string | null;
  department: string | null;
  joinedAt: Date;
  /** An ACTIVE membership consumes one licence; suspending or removing frees it. */
  holdsLicence: boolean;
}

const need = (ctx: TenantContext) => {
  if (!ctx.organisationId) throw new AppError("No organisation context", 400);
  return ctx.organisationId;
};

/**
 * Account-level directory ONLY: name, email, role, status, department. No commute, address, route or routine data
 * is joined here, and RLS gives no admin access to those tables at all.
 */
export async function listMembers(ctx: TenantContext, role: Role): Promise<MemberRow[]> {
  assertCan(role, "org:employees.manage");
  need(ctx);
  return withTenant(ctx, async (tx) => {
    const r = await tx.query(
      `SELECT m.id, u.full_name, u.email, m.role, m.status, m.department_id, d.name AS department, m.created_at
       FROM memberships m JOIN users u ON u.id = m.user_id LEFT JOIN departments d ON d.id = m.department_id
       WHERE m.status IN ('active','suspended') ORDER BY lower(u.full_name), u.email`,
    );
    return r.rows.map((x) => ({
      membershipId: x.id,
      fullName: x.full_name,
      email: x.email,
      role: x.role,
      status: x.status,
      departmentId: x.department_id,
      department: x.department,
      joinedAt: x.created_at,
      holdsLicence: x.status === "active",
    }));
  });
}

async function targetMembership(tx: Tx, id: string) {
  const r = await tx.query("SELECT id, user_id, role, status FROM memberships WHERE id = $1 FOR UPDATE", [id]);
  if (!r.rows[0] || r.rows[0].status === "removed") throw new AppError("Member not found", 404);
  return r.rows[0] as { id: string; user_id: string; role: string; status: string };
}

function mapDbError(e: unknown): never {
  if ((e as Error).message?.includes("last_admin")) {
    throw new AppError("An organisation must keep at least one active administrator.", 409);
  }
  throw e;
}

async function setStatus(
  ctx: TenantContext,
  role: Role,
  membershipId: string,
  to: "active" | "suspended" | "removed",
  action: string,
) {
  assertCan(role, "org:employees.manage");
  const org = need(ctx);
  await withTenant(ctx, async (tx) => {
    const m = await targetMembership(tx, membershipId);
    if (m.user_id === ctx.userId && to !== "active") {
      throw new AppError("You cannot suspend or remove your own account.", 409);
    }
    if (m.status === to) return;
    if (to === "active") {
      await assertWritable(tx);
      // Lock the subscription row so concurrent reactivations/acceptances are serialised (QA DEF-002).
      const sub = await tx.query("SELECT licence_limit FROM subscriptions WHERE status IN ('trial','active','past_due') FOR UPDATE");
      if (!sub.rows[0]) throw new AppError("No active subscription.", 402);
      const used = (await tx.query("SELECT count(*)::int AS n FROM memberships WHERE status = 'active'")).rows[0].n as number;
      if (used >= sub.rows[0].licence_limit) {
        throw new AppError("No licences available. Free one up or upgrade your plan.", 409);
      }
    }
    try {
      await tx.query("UPDATE memberships SET status = $2 WHERE id = $1", [membershipId, to]);
    } catch (e) {
      mapDbError(e);
    }
    await writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action, targetType: "membership", targetId: membershipId });
  });
}

export const suspendMember = (c: TenantContext, r: Role, id: string) => setStatus(c, r, id, "suspended", "member.suspended");
export const reactivateMember = (c: TenantContext, r: Role, id: string) => setStatus(c, r, id, "active", "member.reactivated");
/** Removal ends the membership and frees the licence. The person own account and personal data are untouched. */
export const removeMember = (c: TenantContext, r: Role, id: string) => setStatus(c, r, id, "removed", "member.removed");

export async function setMemberDepartment(ctx: TenantContext, role: Role, membershipId: string, departmentId: string | null) {
  assertCan(role, "org:employees.manage");
  const org = need(ctx);
  await withTenant(ctx, async (tx) => {
    await targetMembership(tx, membershipId);
    if (departmentId) {
      const d = await tx.query("SELECT 1 FROM departments WHERE id = $1", [departmentId]); // RLS: own tenant only
      if (!d.rowCount) throw new AppError("Department not found", 404);
    }
    await tx.query("UPDATE memberships SET department_id = $2 WHERE id = $1", [membershipId, departmentId]);
    await writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action: "member.department_changed", targetType: "membership", targetId: membershipId });
  });
}

/** Admin-initiated promote/demote. The DB trigger prevents removing the last active admin. */
export async function setMemberRole(ctx: TenantContext, role: Role, membershipId: string, newRole: "company_admin" | "employee") {
  assertCan(role, "org:employees.manage");
  const org = need(ctx);
  await withTenant(ctx, async (tx) => {
    const m = await targetMembership(tx, membershipId);
    if (m.user_id === ctx.userId && newRole !== "company_admin") throw new AppError("You cannot demote yourself.", 409);
    try {
      await tx.query("UPDATE memberships SET role = $2 WHERE id = $1", [membershipId, newRole]);
    } catch (e) {
      mapDbError(e);
    }
    await writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action: "member.role_changed", targetType: "membership", targetId: membershipId, metadata: { newRole } });
  });
}

export interface LicenceSummary {
  limit: number;
  used: number;
  available: number;
}
export async function licenceSummary(ctx: TenantContext, role: Role): Promise<LicenceSummary> {
  assertCan(role, "org:licences.manage");
  return withTenant(ctx, async (tx) => {
    const r = await tx.query(
      `SELECT s.licence_limit, (SELECT count(*)::int FROM memberships WHERE status = 'active') AS used
       FROM subscriptions s WHERE s.status IN ('trial','active','past_due') LIMIT 1`,
    );
    const limit = r.rows[0]?.licence_limit ?? 0;
    const used = r.rows[0]?.used ?? 0;
    return { limit, used, available: Math.max(limit - used, 0) };
  });
}
