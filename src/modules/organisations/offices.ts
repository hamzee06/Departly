import { z } from "zod";
import { writeAudit } from "../audit/audit";
import { assertWritable, getEntitlements, requireFeature } from "../entitlements/entitlements";
import { AppError } from "../errors";
import { assertCan, type Role } from "../rbac/permissions";
import { withTenant, type TenantContext } from "../tenancy/withTenant";

export const officeSchema = z.object({
  name: z.string().trim().min(1, "Office name is required").max(120),
  address: z.string().trim().min(3, "Address is required").max(300),
  defaultArrivalTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour time, e.g. 09:00")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  workingDays: z.array(z.number().int().min(1).max(7)).min(1, "Pick at least one working day").max(7).default([1, 2, 3, 4, 5]),
});

export interface OfficeRow {
  id: string;
  name: string;
  address: string;
  defaultArrivalTime: string | null;
  workingDays: number[];
}

const org = (ctx: TenantContext) => {
  if (!ctx.organisationId) throw new AppError("No organisation context", 400);
  return ctx.organisationId;
};
const toRow = (x: Record<string, unknown>): OfficeRow => ({
  id: x.id as string,
  name: x.name as string,
  address: x.address as string,
  defaultArrivalTime: x.default_arrival_time ? String(x.default_arrival_time).slice(0, 5) : null,
  workingDays: x.working_days as number[],
});

/** Offices are readable by every member of the organisation (employees pick one during onboarding). */
export async function listOffices(ctx: TenantContext): Promise<OfficeRow[]> {
  org(ctx);
  return withTenant(ctx, async (tx) =>
    (await tx.query("SELECT id, name, address, default_arrival_time, working_days FROM offices ORDER BY name")).rows.map(toRow),
  );
}

export async function createOffice(ctx: TenantContext, role: Role, input: unknown): Promise<{ id: string }> {
  assertCan(role, "org:offices.manage");
  const o = org(ctx);
  const d = officeSchema.parse(input);
  return withTenant(ctx, async (tx) => {
    const count = (await tx.query("SELECT count(*)::int AS n FROM offices")).rows[0].n as number;
    if (count >= 1) await requireFeature(tx, "multiple_offices", "Multiple offices");
    else if (!(await getEntitlements(tx))) throw new AppError("This organisation has no active subscription.", 402);
    const r = await tx.query(
      "INSERT INTO offices (organisation_id, name, address, default_arrival_time, working_days) VALUES ($1,$2,$3,$4,$5) RETURNING id",
      [o, d.name, d.address, d.defaultArrivalTime ?? null, d.workingDays],
    );
    await writeAudit(tx, { organisationId: o, actorUserId: ctx.userId, action: "office.created", targetType: "office", targetId: r.rows[0].id });
    return { id: r.rows[0].id as string };
  });
}

export async function updateOffice(ctx: TenantContext, role: Role, id: string, input: unknown): Promise<void> {
  assertCan(role, "org:offices.manage");
  const o = org(ctx);
  const d = officeSchema.parse(input);
  await withTenant(ctx, async (tx) => {
    await assertWritable(tx);
    const r = await tx.query(
      "UPDATE offices SET name=$2, address=$3, default_arrival_time=$4, working_days=$5 WHERE id=$1",
      [id, d.name, d.address, d.defaultArrivalTime ?? null, d.workingDays],
    );
    if (!r.rowCount) throw new AppError("Office not found", 404);
    await writeAudit(tx, { organisationId: o, actorUserId: ctx.userId, action: "office.updated", targetType: "office", targetId: id });
  });
}

export async function deleteOffice(ctx: TenantContext, role: Role, id: string): Promise<void> {
  assertCan(role, "org:offices.manage");
  const o = org(ctx);
  await withTenant(ctx, async (tx) => {
    const r = await tx.query("DELETE FROM offices WHERE id=$1", [id]);
    if (!r.rowCount) throw new AppError("Office not found", 404);
    await writeAudit(tx, { organisationId: o, actorUserId: ctx.userId, action: "office.deleted", targetType: "office", targetId: id });
  });
}
