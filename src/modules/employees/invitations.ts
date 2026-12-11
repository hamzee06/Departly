import { z } from "zod";
import { writeAudit } from "../audit/audit";
import { newToken, sha256 } from "../auth/auth";
import { assertWritable } from "../entitlements/entitlements";
import { assertCan, type Role } from "../rbac/permissions";
import { withTenant, type TenantContext } from "../tenancy/withTenant";

const INVITE_TTL_MS = 1000 * 60 * 60 * 24 * 7;

export const inviteSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: z.enum(["employee", "company_admin"]).default("employee"),
  departmentId: z.string().uuid().optional(),
});

export class InvitationError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Company admin invites one person. Returns the raw token for the email sender; only its hash is stored. */
export async function createInvitation(
  ctx: TenantContext,
  role: Role,
  input: unknown,
): Promise<{ invitationId: string; token: string }> {
  assertCan(role, "org:invitations.send");
  if (!ctx.organisationId) throw new InvitationError("No organisation context", 400);
  const data = inviteSchema.parse(input);
  const token = newToken();
  return withTenant(ctx, async (tx) => {
    await assertWritable(tx);
    try {
      const r = await tx.query(
        `INSERT INTO invitations (organisation_id, email, role, department_id, token_hash, invited_by, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [ctx.organisationId, data.email, data.role, data.departmentId ?? null, sha256(token), ctx.userId,
         new Date(Date.now() + INVITE_TTL_MS)],
      );
      const invitationId = r.rows[0].id as string;
      await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId,
        action: "invitation.created", targetType: "invitation", targetId: invitationId });
      return { invitationId, token };
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new InvitationError("A pending invitation already exists for this email", 409);
      throw e;
    }
  });
}

export async function revokeInvitation(ctx: TenantContext, role: Role, invitationId: string): Promise<void> {
  assertCan(role, "org:invitations.send");
  await withTenant(ctx, async (tx) => {
    const r = await tx.query("UPDATE invitations SET status='revoked' WHERE id=$1 AND status='pending'", [invitationId]);
    if (!r.rowCount) throw new InvitationError("Invitation not found", 404);
    await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId,
      action: "invitation.revoked", targetType: "invitation", targetId: invitationId });
  });
}

const CODES: Record<string, [string, number]> = {
  invitation_invalid: ["Invitation is invalid or has expired", 400],
  invitation_email_mismatch: ["This invitation was sent to a different email address", 403],
  organisation_inactive: ["This organisation is not active", 403],
  no_active_subscription: ["This organisation has no active subscription", 402],
  licence_limit_reached: ["No licences are available. Ask your administrator.", 409],
};

/** The signed-in user accepts an invitation. Existing accounts are linked; no duplicate account is created. */
export async function acceptInvitation(userId: string, token: string): Promise<{ organisationId: string }> {
  try {
    const org = await withTenant({ userId, organisationId: null }, async (tx) => {
      const r = await tx.query("SELECT auth_accept_invitation($1,$2) AS org", [sha256(token), userId]);
      return r.rows[0].org as string;
    });
    return { organisationId: org };
  } catch (e) {
    const hit = Object.entries(CODES).find(([code]) => (e as Error).message?.includes(code));
    if (hit) throw new InvitationError(hit[1][0], hit[1][1]);
    throw e;
  }
}

export interface InvitationRow {
  id: string;
  email: string;
  role: "company_admin" | "employee";
  department: string | null;
  status: "pending" | "accepted" | "revoked" | "expired";
  sendStatus: "pending" | "sent" | "failed";
  lastSentAt: Date | null;
  expiresAt: Date;
  resendCount: number;
  createdAt: Date;
}

/** Delivery + acceptance tracking for the admin invitation list (no personal commute data involved). */
export async function listInvitations(ctx: TenantContext, role: Role): Promise<InvitationRow[]> {
  assertCan(role, "org:invitations.send");
  return withTenant(ctx, async (tx) => {
    const r = await tx.query(
      `SELECT i.id, i.email, i.role, d.name AS department, i.status, i.send_status, i.last_sent_at, i.expires_at, i.resend_count, i.created_at
       FROM invitations i LEFT JOIN departments d ON d.id = i.department_id
       ORDER BY i.created_at DESC LIMIT 500`,
    );
    return r.rows.map((x) => ({
      id: x.id, email: x.email, role: x.role, department: x.department,
      status: x.status === "pending" && new Date(x.expires_at) <= new Date() ? "expired" : x.status,
      sendStatus: x.send_status, lastSentAt: x.last_sent_at, expiresAt: x.expires_at, resendCount: x.resend_count, createdAt: x.created_at,
    }));
  });
}

/** Records whether the email provider accepted the message. Error text is truncated and must not contain tokens. */
export async function recordSendResult(ctx: TenantContext, invitationId: string, ok: boolean, error?: string): Promise<void> {
  await withTenant(ctx, async (tx) => {
    await tx.query(
      `UPDATE invitations SET send_status = $2, last_sent_at = CASE WHEN $2 = 'sent' THEN now() ELSE last_sent_at END, send_error = $3
       WHERE id = $1`,
      [invitationId, ok ? "sent" : "failed", ok ? null : (error ?? "send failed").slice(0, 200)],
    );
  });
}

/** Issues a NEW token (the old link stops working), extends expiry, and returns the raw token to email. */
export async function resendInvitation(ctx: TenantContext, role: Role, invitationId: string): Promise<{ email: string; token: string }> {
  assertCan(role, "org:invitations.send");
  const token = newToken();
  return withTenant(ctx, async (tx) => {
    await assertWritable(tx);
    const r = await tx.query(
      `UPDATE invitations SET token_hash = $2, expires_at = $3, resend_count = resend_count + 1, send_status = 'pending'
       WHERE id = $1 AND status = 'pending' RETURNING email`,
      [invitationId, sha256(token), new Date(Date.now() + INVITE_TTL_MS)],
    );
    if (!r.rows[0]) throw new InvitationError("Only pending invitations can be resent", 404);
    await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId,
      action: "invitation.resent", targetType: "invitation", targetId: invitationId });
    return { email: r.rows[0].email as string, token };
  });
}
