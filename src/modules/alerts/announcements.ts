import { createHash } from "node:crypto";
import { z } from "zod";
import { SYSTEM_USER_ID, writeAudit } from "../audit/audit";
import { requireFeature } from "../entitlements/entitlements";
import { AppError } from "../errors";
import { enqueueAll, type NewNotification } from "../notifications/queue";
import { assertCan, type Role } from "../rbac/permissions";
import { withTenant, type TenantContext } from "../tenancy/withTenant";
import { PROVIDER } from "../commute/service";
import { cleanLine, cleanText } from "../text";

/** Smallest group an administrator may see numbers about, or target by line. Never below 5 (also enforced in SQL). */
export const minGroupSize = (): number => Math.max(5, Math.floor(Number(process.env.REPORT_MIN_GROUP_SIZE) || 5));

export const announcementSchema = z.object({
  title: z.string().transform(cleanLine).pipe(z.string().min(1, "Please add a title").max(120, "Keep the title under 120 characters")),
  body: z.string().transform((s) => cleanText(s).trim()).pipe(z.string().min(1, "Please write a message").max(1000, "Keep the message under 1000 characters")),
  lineId: z.string().trim().min(1).max(60).nullish().transform((v) => v || null),
});

/** The suggested wording from the product brief, for a disrupted line. */
export const suggestedLineMessage = (lineName: string): string =>
  `Major ${lineName} disruption detected this morning. Your usual commute may be affected. Open LeaveBy to check your recommended alternative route and updated departure time.`;

export interface SendResult { announcementId: string; audience: number | null; audienceLabel: string }

const need = (ctx: TenantContext) => {
  if (!ctx.organisationId) throw new AppError("No organisation context", 400);
  return ctx.organisationId;
};
const sysFor = (org: string): TenantContext => ({ userId: SYSTEM_USER_ID, organisationId: org, orgRole: "system" });

/**
 * Company admin -> employees who opted in to workplace alerts (optionally only those who use one line).
 * Privacy: the admin never learns WHO received it or who uses a line. A line-targeted send is refused when fewer than
 * k employees use that line (the audience would single people out), and exact sizes below k are never shown.
 */
export async function sendAnnouncement(ctx: TenantContext, role: Role, input: unknown, now: Date = new Date(), appUrl = "http://localhost:3000", provider: string = PROVIDER): Promise<SendResult> {
  assertCan(role, "org:alerts.send");
  const org = need(ctx);
  const d = announcementSchema.parse(input);
  const k = minGroupSize();

  const orgName = await withTenant(ctx, async (tx) => {
    await requireFeature(tx, "office_alerts", "Office-wide alerts");
    if (d.lineId && !(await tx.query("SELECT 1 FROM transport_lines WHERE provider=$1 AND line_id=$2", [provider, d.lineId])).rowCount) {
      throw new AppError("That line is not recognised.", 404);
    }
    return (await tx.query("SELECT name FROM organisations WHERE id=$1", [org])).rows[0].name as string;
  });

  const sys = sysFor(org);
  const audience = await withTenant(sys, async (tx) => {
    if (d.lineId) {
      const n = (await tx.query("SELECT org_line_audience_count($1,$2,$3) AS n", [org, provider, d.lineId])).rows[0].n as number;
      if (n < k) throw new AppError(`Fewer than ${k} employees use that line, so it cannot be targeted without singling people out. Send it to everyone who opted in instead.`, 422);
    }
    return (await tx.query("SELECT * FROM announcement_audience($1,$2,$3)", [org, provider, d.lineId])).rows as { user_id: string; channel_inapp: boolean; channel_email: boolean; channel_whatsapp: boolean }[];
  });
  if (audience.length === 0) throw new AppError("No employees have opted in to workplace alerts yet, so nobody would receive this.", 409);

  const fingerprint = createHash("sha256").update([org, d.title, d.body, d.lineId ?? "", now.toISOString().slice(0, 10)].join("|")).digest("hex");
  const id = await withTenant(sys, async (tx) => {
    try {
      const r = await tx.query(
        `INSERT INTO announcements (organisation_id, created_by, title, body, line_provider, line_id, fingerprint, audience_size)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [org, ctx.userId, d.title, d.body, d.lineId ? provider : null, d.lineId, fingerprint, audience.length],
      );
      return r.rows[0].id as string;
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new AppError("This exact announcement was already sent today.", 409);
      throw e;
    }
  });

  const footer = `\n\n— Sent by ${orgName} through LeaveBy. You get workplace alerts because you opted in; you can change that in your notification settings: ${appUrl}/app/onboarding?step=5`;
  const items: NewNotification[] = audience.map((a) => ({
    userId: a.user_id, organisationId: org, kind: "announcement", title: d.title, body: d.body + footer, dedupeKey: `announce:${id}`, announcementId: id,
    channels: { inapp: a.channel_inapp, email: a.channel_email, whatsapp: a.channel_whatsapp },
  }));
  await enqueueAll(items, now);
  await withTenant(sys, (tx) => writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action: "announcement.sent", targetType: "announcement", targetId: id, metadata: { targeted: !!d.lineId } }));

  const shown = audience.length >= k ? audience.length : null;
  return { announcementId: id, audience: shown, audienceLabel: shown === null ? `fewer than ${k} employees` : `${shown} employee${shown === 1 ? "" : "s"}` };
}

export interface AnnouncementRow {
  id: string; title: string; body: string; targetLineId: string | null; createdAt: Date;
  /** null when the group is smaller than the minimum size. */
  audience: number | null;
  delivery: { inappDelivered: number | null; inappRead: number | null; emailSent: number | null; emailPending: number | null; emailFailed: number | null; whatsappSkipped: number | null };
}

export async function listAnnouncements(ctx: TenantContext, role: Role): Promise<AnnouncementRow[]> {
  assertCan(role, "org:alerts.send");
  const org = need(ctx);
  const k = minGroupSize();
  const rows = await withTenant(ctx, async (tx) => (await tx.query("SELECT * FROM announcements ORDER BY created_at DESC LIMIT 50")).rows);
  if (!rows.length) return [];
  // aggregate delivery counts only; the admin never sees per-person rows
  const stats = await withTenant(sysFor(org), async (tx) => (await tx.query(
    `SELECT announcement_id, channel, status, count(*)::int AS n, count(*) FILTER (WHERE read_at IS NOT NULL)::int AS reads
     FROM notifications WHERE announcement_id = ANY($1) GROUP BY 1,2,3`, [rows.map((r) => r.id)])).rows);
  return rows.map((a) => {
    const mine = stats.filter((s) => s.announcement_id === a.id);
    const sum = (ch: string, st: string[]) => mine.filter((s) => s.channel === ch && st.includes(s.status)).reduce((t, s) => t + s.n, 0);
    const big = (a.audience_size as number) >= k;
    return {
      id: a.id, title: a.title, body: a.body, targetLineId: a.line_id, createdAt: a.created_at, audience: big ? a.audience_size : null,
      delivery: {
        inappDelivered: big ? sum("inapp", ["sent"]) : null,
        inappRead: big ? mine.filter((s) => s.channel === "inapp").reduce((t, s) => t + s.reads, 0) : null,
        emailSent: big ? sum("email", ["sent"]) : null, emailPending: big ? sum("email", ["queued"]) : null, emailFailed: big ? sum("email", ["failed"]) : null,
        whatsappSkipped: big ? sum("whatsapp", ["skipped"]) : null,
      },
    };
  });
}
