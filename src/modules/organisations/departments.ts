import { z } from "zod";
import { writeAudit } from "../audit/audit";
import { assertWritable } from "../entitlements/entitlements";
import { AppError } from "../errors";
import { assertCan, type Role } from "../rbac/permissions";
import { withTenant, type TenantContext } from "../tenancy/withTenant";

const nameSchema = z.string().trim().min(1, "Department name is required").max(80);

export interface DepartmentRow {
  id: string;
  name: string;
  members: number;
}

const org = (ctx: TenantContext) => {
  if (!ctx.organisationId) throw new AppError("No organisation context", 400);
  return ctx.organisationId;
};

export async function listDepartments(ctx: TenantContext): Promise<DepartmentRow[]> {
  org(ctx);
  return withTenant(ctx, async (tx) => {
    // member counts come from the admin-visible memberships table; employees simply see 0 (RLS), names stay readable
    const r = await tx.query(
      `SELECT d.id, d.name, (SELECT count(*)::int FROM memberships m WHERE m.department_id = d.id AND m.status IN ('active','suspended')) AS members
       FROM departments d ORDER BY lower(d.name)`,
    );
    return r.rows.map((x) => ({ id: x.id, name: x.name, members: x.members }));
  });
}

export async function createDepartment(ctx: TenantContext, role: Role, name: unknown): Promise<{ id: string }> {
  assertCan(role, "org:departments.manage");
  const o = org(ctx);
  const n = nameSchema.parse(name);
  return withTenant(ctx, async (tx) => {
    await assertWritable(tx);
    try {
      const r = await tx.query("INSERT INTO departments (organisation_id, name) VALUES ($1,$2) RETURNING id", [o, n]);
      await writeAudit(tx, { organisationId: o, actorUserId: ctx.userId, action: "department.created", targetType: "department", targetId: r.rows[0].id });
      return { id: r.rows[0].id as string };
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new AppError("A department with that name already exists.", 409);
      throw e;
    }
  });
}

export async function renameDepartment(ctx: TenantContext, role: Role, id: string, name: unknown): Promise<void> {
  assertCan(role, "org:departments.manage");
  const o = org(ctx);
  const n = nameSchema.parse(name);
  await withTenant(ctx, async (tx) => {
    try {
      const r = await tx.query("UPDATE departments SET name=$2 WHERE id=$1", [id, n]);
      if (!r.rowCount) throw new AppError("Department not found", 404);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new AppError("A department with that name already exists.", 409);
      throw e;
    }
    await writeAudit(tx, { organisationId: o, actorUserId: ctx.userId, action: "department.renamed", targetType: "department", targetId: id });
  });
}

/** Members in the department are kept (their department becomes empty): FK is ON DELETE SET NULL. */
export async function deleteDepartment(ctx: TenantContext, role: Role, id: string): Promise<void> {
  assertCan(role, "org:departments.manage");
  const o = org(ctx);
  await withTenant(ctx, async (tx) => {
    const r = await tx.query("DELETE FROM departments WHERE id=$1", [id]);
    if (!r.rowCount) throw new AppError("Department not found", 404);
    await writeAudit(tx, { organisationId: o, actorUserId: ctx.userId, action: "department.deleted", targetType: "department", targetId: id });
  });
}
