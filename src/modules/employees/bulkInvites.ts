import { writeAudit } from "../audit/audit";
import { requireFeature } from "../entitlements/entitlements";
import { assertCan, type Role } from "../rbac/permissions";
import { AppError } from "../errors";
import { withTenant, type TenantContext, type Tx } from "../tenancy/withTenant";
import { toCsv, validateImport, type ParsedRow } from "./csv";
import { createInvitation, recordSendResult } from "./invitations";

export interface ImportPreview {
  rows: ParsedRow[];
  counts: Record<ParsedRow["status"], number>;
  departmentsToCreate: string[];
  licencesAvailable: number;
  /** Informational: licence capacity is enforced when each person accepts, not at send time. */
  exceedsLicences: boolean;
}

async function context(tx: Tx) {
  const members = await tx.query(
    `SELECT lower(u.email) AS e FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.status IN ('active','suspended')`,
  );
  const pending = await tx.query("SELECT lower(email) AS e FROM invitations WHERE status = 'pending' AND expires_at > now()");
  const depts = await tx.query("SELECT id, name FROM departments");
  const lic = await tx.query(
    `SELECT s.licence_limit, (SELECT count(*)::int FROM memberships WHERE status = 'active') AS used
     FROM subscriptions s WHERE s.status IN ('trial','active','past_due') LIMIT 1`,
  );
  return {
    members: new Set<string>(members.rows.map((r) => r.e as string)),
    pending: new Set<string>(pending.rows.map((r) => r.e as string)),
    depts: new Map<string, string>(depts.rows.map((r) => [(r.name as string).toLowerCase(), r.id as string])),
    available: Math.max((lic.rows[0]?.licence_limit ?? 0) - (lic.rows[0]?.used ?? 0), 0),
  };
}

function summarise(rows: ParsedRow[], depts: Map<string, string>, available: number): ImportPreview {
  const counts = { valid: 0, invalid_email: 0, duplicate_in_file: 0, already_member: 0, already_invited: 0 };
  const toCreate = new Map<string, string>();
  for (const r of rows) {
    counts[r.status]++;
    if (r.status === "valid" && r.department && !depts.has(r.department.toLowerCase())) toCreate.set(r.department.toLowerCase(), r.department);
  }
  return { rows, counts, departmentsToCreate: [...toCreate.values()], licencesAvailable: available, exceedsLicences: counts.valid > available };
}

/** Step 1-4 of the import: validate, detect duplicates, and show a preview. Writes nothing. */
export async function previewImport(ctx: TenantContext, role: Role, csvText: string): Promise<ImportPreview> {
  assertCan(role, "org:invitations.bulk");
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, "bulk_invites", "Bulk invitations");
    const c = await context(tx);
    return summarise(validateImport(csvText, c.members, c.pending), c.depts, c.available);
  });
}

export interface ImportOutcome {
  email: string;
  outcome: "sent" | "send_failed" | "skipped";
  reason?: string;
}

/**
 * Re-validates server-side (the preview is never trusted), creates missing departments, then creates + emails one
 * invitation per VALID row. Each row is independent: one failure never blocks the others, and a failed send leaves a
 * visible `failed` invitation that can be resent. `send` receives only the raw token for that row.
 * NOTE: runs inside the request; capped at IMPORT_LIMITS.maxRows. Moves to a background job in Phase 7.
 */
export async function runImport(
  ctx: TenantContext,
  role: Role,
  csvText: string,
  send: (to: { email: string; token: string }) => Promise<void>,
): Promise<{ outcomes: ImportOutcome[]; preview: ImportPreview }> {
  assertCan(role, "org:invitations.bulk");
  if (!ctx.organisationId) throw new AppError("No organisation context", 400);
  const org = ctx.organisationId;

  const { preview, deptIds } = await withTenant(ctx, async (tx) => {
    await requireFeature(tx, "bulk_invites", "Bulk invitations");
    const c = await context(tx);
    const preview = summarise(validateImport(csvText, c.members, c.pending), c.depts, c.available);
    const deptIds = new Map(c.depts);
    for (const name of preview.departmentsToCreate) {
      const r = await tx.query("INSERT INTO departments (organisation_id, name) VALUES ($1,$2) ON CONFLICT (organisation_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id", [org, name]);
      deptIds.set(name.toLowerCase(), r.rows[0].id as string);
    }
    return { preview, deptIds };
  });

  const outcomes: ImportOutcome[] = [];
  for (const row of preview.rows) {
    if (row.status !== "valid") { outcomes.push({ email: row.email, outcome: "skipped", reason: row.status }); continue; }
    try {
      const inv = await createInvitation(ctx, role, {
        email: row.email, role: "employee",
        departmentId: row.department ? deptIds.get(row.department.toLowerCase()) : undefined,
      });
      try {
        await send({ email: row.email, token: inv.token });
        await recordSendResult(ctx, inv.invitationId, true);
        outcomes.push({ email: row.email, outcome: "sent" });
      } catch (e) {
        await recordSendResult(ctx, inv.invitationId, false, (e as Error).message);
        outcomes.push({ email: row.email, outcome: "send_failed" });
      }
    } catch (e) {
      outcomes.push({ email: row.email, outcome: "skipped", reason: (e as Error).message });
    }
  }
  await withTenant(ctx, (tx) =>
    writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action: "invitations.bulk_imported",
      metadata: { total: outcomes.length, sent: outcomes.filter((o) => o.outcome === "sent").length } }),
  );
  return { outcomes, preview };
}

/** Export of ACCOUNT + LICENCE information only. Formula-injection-safe. Audit-logged. */
export async function exportMembersCsv(ctx: TenantContext, role: Role): Promise<string> {
  assertCan(role, "org:employees.manage");
  if (!ctx.organisationId) throw new AppError("No organisation context", 400);
  const org = ctx.organisationId;
  return withTenant(ctx, async (tx) => {
    const r = await tx.query(
      `SELECT u.full_name, u.email, m.role, m.status, d.name AS department, m.created_at
       FROM memberships m JOIN users u ON u.id = m.user_id LEFT JOIN departments d ON d.id = m.department_id
       WHERE m.status IN ('active','suspended') ORDER BY lower(u.full_name)`,
    );
    await writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action: "members.exported", metadata: { rows: r.rowCount } });
    return toCsv(
      ["name", "email", "role", "status", "department", "licence", "joined"],
      r.rows.map((x) => [x.full_name, x.email, x.role, x.status, x.department ?? "", x.status === "active" ? "assigned" : "released", new Date(x.created_at).toISOString().slice(0, 10)]),
    );
  });
}
