import type { Tx } from "../tenancy/withTenant";

/** Actor id used by background jobs / the billing system. Stored as NULL in the audit log (no such user exists). */
export const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000000";

/** Append-only. `metadata` must never contain personal commute data (addresses, routes, routines). */
export async function writeAudit(
  tx: Tx,
  e: {
    organisationId: string | null;
    actorUserId: string | null;
    action: string;
    targetType?: string;
    targetId?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_logs (organisation_id, actor_user_id, action, target_type, target_id, metadata)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      e.organisationId,
      e.actorUserId === SYSTEM_USER_ID ? null : e.actorUserId,
      e.action,
      e.targetType ?? null,
      e.targetId ?? null,
      JSON.stringify(e.metadata ?? {}),
    ],
  );
}
