// Account & privacy self-service: name, password, data export, consent history/withdrawal, leaving an organisation, erasure,
// and retention. Every function acts ONLY on the caller's own account (the database functions re-check this).
import { z } from "zod";
import { AppError } from "../errors";
import { AuthError, hashPassword, registerSchema, verifyPassword } from "../auth/auth";
import { SYSTEM_USER_ID } from "../audit/audit";
import { cleanLine } from "../text";
import { withTenant } from "../tenancy/withTenant";

const own = (userId: string) => ({ userId, organisationId: null });

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------
export async function updateName(userId: string, input: unknown): Promise<void> {
  const name = z.string().transform(cleanLine).pipe(z.string().min(1, "Please enter your name").max(120, "Keep your name under 120 characters")).parse(input);
  await withTenant(own(userId), async (tx) => {
    await tx.query("UPDATE users SET full_name = $2, updated_at = now() WHERE id = $1", [userId, name]);
  });
}

/** Changes the password after re-checking the current one, signs out every OTHER session and invalidates reset links. */
export async function changePassword(userId: string, current: string, next: unknown, keepSessionHash: string | null): Promise<void> {
  const newPassword = registerSchema.shape.password.parse(next);
  await withTenant(own(userId), async (tx) => {
    const h = (await tx.query("SELECT auth_get_own_password_hash($1) AS h", [userId])).rows[0].h as string | null;
    if (!h || !(await verifyPassword(h, current))) throw new AuthError("Your current password is not correct.", 403);
    if (await verifyPassword(h, newPassword)) throw new AppError("Your new password must be different from the current one.", 400);
    await tx.query("SELECT auth_change_password($1,$2,$3)", [userId, await hashPassword(newPassword), keepSessionHash]);
  });
}

// ---------------------------------------------------------------------------
// Data export (access / portability)
// ---------------------------------------------------------------------------
export async function exportMyData(userId: string): Promise<Record<string, unknown>> {
  return withTenant(own(userId), async (tx) => {
    const r = (await tx.query("SELECT account_export($1) AS d", [userId])).rows[0].d as Record<string, unknown>;
    await tx.query("INSERT INTO audit_logs (organisation_id, actor_user_id, action, target_type) VALUES (NULL, $1, 'account.data_exported', 'user')", [userId]);
    return r;
  });
}

// ---------------------------------------------------------------------------
// Consents
// ---------------------------------------------------------------------------
export const CONSENT_LABEL: Record<string, string> = {
  org_membership_privacy_notice: "Accepted your organisation's privacy notice when joining",
  org_membership_left: "Left an organisation",
  tfl_journey_planner_postcodes: "Allowed sending home and work postcodes to Transport for London for live journey planning",
  tfl_journey_planner_postcodes_withdrawn: "Withdrew permission to send postcodes to Transport for London",
  whatsapp_messages: "Agreed to receive WhatsApp messages",
  whatsapp_messages_withdrawn: "Withdrew WhatsApp consent",
  workplace_alerts_opt_in: "Opted in to workplace alerts from your organisation",
  workplace_alerts_opt_out: "Opted out of workplace alerts",
  routine_learning: "Allowed LeaveBy to learn how long your routine activities really take",
  routine_learning_withdrawn: "Withdrew permission to learn from your routine history",
};

export interface ConsentState { livePlanning: boolean; whatsapp: boolean; workplaceAlerts: boolean; routineLearning: boolean }
export interface ConsentEvent { kind: string; label: string; at: Date; organisation: string | null }

export async function getConsents(userId: string): Promise<{ state: ConsentState; history: ConsentEvent[] }> {
  return withTenant(own(userId), async (tx) => {
    const p = (await tx.query("SELECT live_planning_consent_at FROM commute_profiles WHERE user_id=$1", [userId])).rows[0];
    const n = (await tx.query("SELECT channel_whatsapp, whatsapp_consent_at, workplace_alerts FROM notification_preferences WHERE user_id=$1", [userId])).rows[0];
    const rs = (await tx.query("SELECT learning_enabled, learning_consent_at FROM routine_settings WHERE user_id=$1", [userId])).rows[0];
    const h = (await tx.query(
      `SELECT c.kind, c.accepted_at, o.name FROM consents c LEFT JOIN organisations o ON o.id = c.organisation_id
       WHERE c.user_id=$1 ORDER BY c.accepted_at DESC LIMIT 200`, [userId])).rows;
    return {
      state: { livePlanning: !!p?.live_planning_consent_at, whatsapp: !!(n?.channel_whatsapp && n?.whatsapp_consent_at), workplaceAlerts: !!n?.workplace_alerts, routineLearning: !!(rs?.learning_enabled && rs?.learning_consent_at) },
      history: h.map((r) => ({ kind: r.kind, label: CONSENT_LABEL[r.kind as string] ?? (r.kind as string), at: r.accepted_at, organisation: r.name })),
    };
  });
}

export type ConsentKind = "live_planning" | "whatsapp" | "workplace_alerts" | "routine_learning";

/** Withdraws one consent immediately and records it. Withdrawing something not granted is a harmless no-op. */
export async function withdrawConsent(userId: string, which: ConsentKind): Promise<void> {
  await withTenant(own(userId), async (tx) => {
    if (which === "live_planning") {
      const r = await tx.query("UPDATE commute_profiles SET live_planning_consent_at = NULL, updated_at = now() WHERE user_id=$1 AND live_planning_consent_at IS NOT NULL", [userId]);
      if (r.rowCount) await tx.query("INSERT INTO consents (user_id, kind, version) VALUES ($1,'tfl_journey_planner_postcodes_withdrawn','2026-12')", [userId]);
    } else if (which === "whatsapp") {
      const r = await tx.query("UPDATE notification_preferences SET channel_whatsapp = false, whatsapp_number = NULL, whatsapp_consent_at = NULL, updated_at = now() WHERE user_id=$1 AND channel_whatsapp", [userId]);
      if (r.rowCount) await tx.query("INSERT INTO consents (user_id, kind, version) VALUES ($1,'whatsapp_messages_withdrawn','2026-12')", [userId]);
    } else if (which === "routine_learning") {
      const r = await tx.query("UPDATE routine_settings SET learning_enabled = false, learning_consent_at = NULL, updated_at = now() WHERE user_id=$1 AND learning_enabled", [userId]);
      if (r.rowCount) await tx.query("INSERT INTO consents (user_id, kind, version) VALUES ($1,'routine_learning_withdrawn','2026-12')", [userId]);
    } else {
      const r = await tx.query("UPDATE notification_preferences SET workplace_alerts = false, updated_at = now() WHERE user_id=$1 AND workplace_alerts", [userId]);
      if (r.rowCount) await tx.query("INSERT INTO consents (user_id, kind, version) VALUES ($1,'workplace_alerts_opt_out','2026-12')", [userId]);
    }
  });
}

// ---------------------------------------------------------------------------
// Leaving an organisation & erasure
// ---------------------------------------------------------------------------
const SOLE_ADMIN = "You are the only administrator of this organisation. Make another person an administrator first (Employees page), then try again.";

export async function leaveOrganisation(userId: string, organisationId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(organisationId)) throw new AppError("Organisation not found", 404);
  try {
    await withTenant(own(userId), (tx) => tx.query("SELECT membership_leave($1,$2)", [userId, organisationId]));
  } catch (e) {
    const m = (e as Error).message ?? "";
    if (m.includes("sole_admin")) throw new AppError(SOLE_ADMIN, 409);
    if (m.includes("not_a_member")) throw new AppError("You are not a member of that organisation.", 404);
    throw e;
  }
}

export const DELETE_PHRASE = "DELETE";

/**
 * Permanently erases the account and all personal data keyed to it. Requires the current password AND the typed phrase.
 * Refused for the sole administrator of an organisation (they must hand over first) and for platform admins.
 */
export async function deleteMyAccount(userId: string, input: { password: string; confirm: string }): Promise<void> {
  if (input.confirm.trim() !== DELETE_PHRASE) throw new AppError(`Type ${DELETE_PHRASE} to confirm.`, 400);
  try {
    await withTenant(own(userId), async (tx) => {
      const h = (await tx.query("SELECT auth_get_own_password_hash($1) AS h", [userId])).rows[0].h as string | null;
      if (!h || !(await verifyPassword(h, input.password))) throw new AuthError("Your password is not correct.", 403);
      await tx.query("SELECT account_delete($1)", [userId]);
    });
  } catch (e) {
    const m = (e as Error).message ?? "";
    if (m.includes("sole_admin")) throw new AppError(SOLE_ADMIN, 409);
    if (m.includes("platform_admin")) throw new AppError("Platform administrator accounts cannot be deleted here. Contact the platform owner.", 403);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Retention (run by `npm run retention:run`)
// ---------------------------------------------------------------------------
export interface RetentionConfig { notificationDays: number; pollRunDays: number; incidentDays: number }

/** Documented defaults; floors stop a typo from deleting data the product still needs (reports look back 26 weeks). */
export function retentionConfig(env: NodeJS.ProcessEnv = process.env): RetentionConfig {
  const num = (v: string | undefined, d: number, min: number) => Math.max(Math.floor(Number(v) || d), min);
  return {
    notificationDays: num(env.RETENTION_NOTIFICATION_DAYS, 180, 30),
    pollRunDays: num(env.RETENTION_POLL_RUN_DAYS, 90, 7),
    incidentDays: num(env.RETENTION_INCIDENT_DAYS, 730, 200),
  };
}

export async function runRetention(now: Date = new Date(), cfg: RetentionConfig = retentionConfig()): Promise<Record<string, number>> {
  return withTenant({ userId: SYSTEM_USER_ID, organisationId: null, orgRole: "system" }, async (tx) =>
    (await tx.query("SELECT retention_purge($1,$2,$3,$4) AS r", [now, cfg.notificationDays, cfg.pollRunDays, cfg.incidentDays])).rows[0].r as Record<string, number>);
}
