import { toCsv } from "../employees/csv";
import { IMPORT_LIMITS } from "../employees/csv";
import { runImport, type ImportOutcome } from "../employees/bulkInvites";
import { listInvitations } from "../employees/invitations";
import { listMembers, type MemberRow } from "../employees/members";
import { AppError } from "../errors";
import type { Role } from "../rbac/permissions";
import { withTenant, type TenantContext } from "../tenancy/withTenant";

/**
 * HR connector architecture.
 *
 * A connector is anything that can produce a roster (people who SHOULD have access) from an HR system.
 * LeaveBy does NOT ship connectors to named HR products: none has been built or tested against a real vendor
 * account, and we do not pretend otherwise. What exists today and is tested:
 *   - the REST API (push model): your HR system or middleware calls /api/v1/roster/diff and /api/v1/roster/invitations;
 *   - signed webhooks (pull model): LeaveBy tells your systems when someone joins, changes or leaves;
 *   - CSV import/export in the company area.
 * A vendor connector would implement this interface and be registered below; the sync rules (never auto-remove,
 * invitation-based, audit-logged) are enforced by the functions in this file, not by the connector.
 */
export interface HrPerson { email: string; department?: string | null }
export interface HrConnector {
  /** Stable id, e.g. "bamboohr". */
  id: string;
  displayName: string;
  fetchRoster(config: unknown): Promise<HrPerson[]>;
}
export const HR_CONNECTORS: readonly HrConnector[] = []; // intentionally empty; see the note above

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_ROSTER_SIZE = 5000;

export function normaliseRoster(people: unknown): HrPerson[] {
  if (!Array.isArray(people)) throw new AppError("Expected an array of people.", 400);
  if (people.length > MAX_ROSTER_SIZE) throw new AppError(`At most ${MAX_ROSTER_SIZE} people per request.`, 400);
  return people.map((p, i) => {
    const o = (p ?? {}) as Record<string, unknown>;
    const email = typeof o.email === "string" ? o.email.trim().toLowerCase() : "";
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) throw new AppError(`Person ${i + 1} has an invalid email address.`, 400);
    const department = typeof o.department === "string" && o.department.trim() ? o.department.trim().slice(0, 80) : null;
    return { email, department };
  });
}

export interface RosterDiff {
  toInvite: string[];
  alreadyMembers: string[];
  alreadyInvited: string[];
  /** In LeaveBy but absent from the HR list. REPORT ONLY: nobody is ever suspended or removed automatically. */
  inLeaveByNotInHr: string[];
}

/** Pure comparison used by the API. */
export function diffRoster(hr: HrPerson[], members: { email: string; status: string }[], pendingInvites: string[]): RosterDiff {
  const hrSet = new Set(hr.map((p) => p.email));
  const memberSet = new Set(members.filter((m) => m.status !== "removed").map((m) => m.email.toLowerCase()));
  const invited = new Set(pendingInvites.map((e) => e.toLowerCase()));
  const out: RosterDiff = { toInvite: [], alreadyMembers: [], alreadyInvited: [], inLeaveByNotInHr: [] };
  for (const e of [...hrSet].sort()) {
    if (memberSet.has(e)) out.alreadyMembers.push(e);
    else if (invited.has(e)) out.alreadyInvited.push(e);
    else out.toInvite.push(e);
  }
  out.inLeaveByNotInHr = [...memberSet].filter((e) => !hrSet.has(e)).sort();
  return out;
}

export async function rosterDiff(ctx: TenantContext, role: Role, people: unknown): Promise<RosterDiff> {
  const hr = normaliseRoster(people);
  const members = await listMembers(ctx, role);
  const pending = (await listInvitations(ctx, role)).filter((i) => i.status === "pending").map((i) => i.email);
  return diffRoster(hr, members, pending);
}

export interface RosterPage { people: Pick<MemberRow, "membershipId" | "fullName" | "email" | "role" | "status" | "department">[]; page: number; pageSize: number; total: number }

export async function listRosterPage(ctx: TenantContext, role: Role, page = 1, pageSize = 100): Promise<RosterPage> {
  const size = Math.min(Math.max(Math.trunc(pageSize) || 100, 1), 500);
  const pg = Math.max(Math.trunc(page) || 1, 1);
  const all = await listMembers(ctx, role);
  return {
    total: all.length, page: pg, pageSize: size,
    people: all.slice((pg - 1) * size, pg * size).map((m) => ({ membershipId: m.membershipId, fullName: m.fullName, email: m.email, role: m.role, status: m.status, department: m.department })),
  };
}

/** Invitation-based provisioning through the SAME validated import path as the company UI (licence/duplicate/format checks, audit log). */
export async function inviteFromApi(
  ctx: TenantContext, role: Role, people: unknown,
  send: (to: { email: string; token: string }) => Promise<void>,
): Promise<{ outcomes: ImportOutcome[] }> {
  const hr = normaliseRoster(people);
  if (hr.length > IMPORT_LIMITS.maxRows) throw new AppError(`At most ${IMPORT_LIMITS.maxRows} invitations per request.`, 400);
  const csv = toCsv(["email", "department"], hr.map((p) => [p.email, p.department ?? ""]));
  const { outcomes } = await runImport(ctx, role, csv, send);
  return { outcomes };
}

export async function orgNameFor(ctx: TenantContext): Promise<string> {
  return withTenant(ctx, async (tx) => ((await tx.query("SELECT name FROM organisations WHERE id = $1", [ctx.organisationId])).rows[0]?.name as string) ?? "your organisation");
}
