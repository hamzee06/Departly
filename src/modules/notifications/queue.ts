// Notification queue. Guarantees:
//  * IDEMPOTENT: (user, channel, dedupe_key) is unique, so replays/retries/overlapping jobs never notify twice.
//  * Preference-respecting: rows are only created for channels the person enabled (WhatsApp also requires recorded consent).
//  * In-app messages are "sent" instantly; email/WhatsApp are queued and delivered with bounded retries.
//  * Network I/O never happens inside a DB transaction. At-least-once delivery (a crash between send and status update can
//    cause one repeat email; the dedupe key prevents repeats from NEW events).
import { SYSTEM_USER_ID } from "../audit/audit";
import { cleanLine, cleanText } from "../text";
import { withTenant, type Tx } from "../tenancy/withTenant";

export type Channel = "inapp" | "email" | "whatsapp";
export type NotificationKind = "incident" | "briefing" | "departure_update" | "leave_reminder" | "announcement" | "routine_start" | "routine_update" | "night_before" | "weekly_report";
export interface ChannelFlags { inapp: boolean; email: boolean; whatsapp: boolean }

export interface NewNotification {
  userId: string;
  organisationId?: string | null;
  kind: NotificationKind;
  title: string;
  body: string;
  /** Same key + same user + same channel = same notification. */
  dedupeKey: string;
  channels: ChannelFlags;
  meta?: Record<string, unknown>;
  announcementId?: string | null;
}

/** ASCII control characters (0-31 and 127), built from char codes so the source contains no escapes. */
const CONTROL_CHARS = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]+`, "g");

const NL = String.fromCharCode(10);
export const MAX_ATTEMPTS = 3;
export const RETRY_AFTER_MS = 5 * 60_000;
const sysCtx = { userId: SYSTEM_USER_ID, organisationId: null, orgRole: "system" as const };

/** Inserts one row per enabled channel. Returns the channels that were NEWLY created (duplicates are silently ignored). */
export async function enqueue(tx: Tx, n: NewNotification, now: Date = new Date()): Promise<Channel[]> {
  const created: Channel[] = [];
  for (const channel of ["inapp", "email", "whatsapp"] as const) {
    if (!n.channels[channel]) continue;
    const instant = channel === "inapp";
    const r = await tx.query(
      `INSERT INTO notifications (user_id, organisation_id, kind, channel, title, body, dedupe_key, meta, announcement_id, status, sent_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (user_id, channel, dedupe_key) DO NOTHING RETURNING id`,
      [n.userId, n.organisationId ?? null, n.kind, channel, cleanLine(n.title).slice(0, 200), cleanText(n.body).slice(0, 2000), n.dedupeKey, JSON.stringify(n.meta ?? {}),
       n.announcementId ?? null, instant ? "sent" : "queued", instant ? now : null],
    );
    if (r.rowCount) created.push(channel);
  }
  return created;
}

export async function enqueueAll(items: NewNotification[], now: Date = new Date()): Promise<{ created: number; duplicates: number; skipped: number }> {
  let created = 0, wanted = 0, skipped = 0;
  await withTenant(sysCtx, async (tx) => {
    for (const n of items) {
      const channels = (["inapp", "email", "whatsapp"] as const).filter((c) => n.channels[c]).length;
      // Each recipient gets a savepoint: if the person was erased between "who should hear this?" and "notify them"
      // (foreign-key violation), they are skipped and everybody else in the batch still gets their message (QA DEF-016).
      await tx.query("SAVEPOINT enqueue_one");
      try {
        created += (await enqueue(tx, n, now)).length;
        wanted += channels;
        await tx.query("RELEASE SAVEPOINT enqueue_one");
      } catch (e) {
        await tx.query("ROLLBACK TO SAVEPOINT enqueue_one");
        if ((e as { code?: string }).code === "23503") { skipped++; continue; }
        throw e;
      }
    }
  });
  return { created, duplicates: wanted - created, skipped };
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------
export interface DeliveryDeps {
  /** Appended to every email (e.g. how to change notification settings). */
  emailFooter?: string;
  sendEmail(to: { email: string; name: string }, subject: string, text: string): Promise<void>;
  /** Not configured by default: no WhatsApp Business provider/templates exist yet, so nothing is ever sent or claimed as sent. */
  sendWhatsApp?(toNumber: string, title: string, body: string): Promise<void>;
}
export interface DeliveryResult { sent: number; failed: number; skipped: number; retrying: number }

interface Claimed { id: string; user_id: string; channel: Channel; title: string; body: string; attempts: number; email: string | null; full_name: string | null; whatsapp_number: string | null }

export async function deliverQueued(deps: DeliveryDeps, now: Date = new Date(), limit = 100, opts: { userIds?: string[] } = {}): Promise<DeliveryResult> {
  // 1) claim (short transaction)
  const claimed: Claimed[] = await withTenant(sysCtx, async (tx) => {
    const rows = (await tx.query(
      `UPDATE notifications SET attempts = attempts + 1, last_attempt_at = $1
       WHERE id IN (SELECT id FROM notifications WHERE status='queued' AND channel IN ('email','whatsapp') AND attempts < $2
                      AND (last_attempt_at IS NULL OR last_attempt_at <= $3)
                      AND ($5::uuid[] IS NULL OR user_id = ANY($5))
                    ORDER BY created_at LIMIT $4 FOR UPDATE SKIP LOCKED)
       RETURNING id, user_id, channel, title, body, attempts`,
      [now, MAX_ATTEMPTS, new Date(now.getTime() - RETRY_AFTER_MS), limit, opts.userIds ?? null],
    )).rows;
    const out: Claimed[] = [];
    for (const r of rows) {
      const c = (await tx.query("SELECT * FROM system_user_contact($1)", [r.user_id])).rows[0];
      out.push({ ...r, email: c?.email ?? null, full_name: c?.full_name ?? null, whatsapp_number: c?.whatsapp_number ?? null });
    }
    return out;
  });

  // 2) send (no transaction held)
  const result: DeliveryResult = { sent: 0, failed: 0, skipped: 0, retrying: 0 };
  const outcomes: { id: string; status: "sent" | "failed" | "skipped" | "queued"; error?: string }[] = [];
  for (const c of claimed) {
    try {
      if (c.channel === "email") {
        if (!c.email) { outcomes.push({ id: c.id, status: "skipped", error: "no_contact" }); result.skipped++; continue; }
        // Subjects are single-line by construction: strip control characters so a title can never inject headers (QA DEF-011).
        const subject = c.title.replace(CONTROL_CHARS, " ").trim().slice(0, 200);
        const text = deps.emailFooter ? [c.body, "", "--", deps.emailFooter].join(NL) : c.body;
        await deps.sendEmail({ email: c.email, name: c.full_name ?? "" }, subject, text);
      } else {
        if (!deps.sendWhatsApp) { outcomes.push({ id: c.id, status: "skipped", error: "whatsapp_not_configured" }); result.skipped++; continue; }
        if (!c.whatsapp_number) { outcomes.push({ id: c.id, status: "skipped", error: "no_consented_number" }); result.skipped++; continue; }
        await deps.sendWhatsApp(c.whatsapp_number, c.title, c.body);
      }
      outcomes.push({ id: c.id, status: "sent" });
      result.sent++;
    } catch (e) {
      const msg = String((e as Error).message ?? "send failed").slice(0, 200);
      if (c.attempts >= MAX_ATTEMPTS) { outcomes.push({ id: c.id, status: "failed", error: msg }); result.failed++; }
      else { outcomes.push({ id: c.id, status: "queued", error: msg }); result.retrying++; }
    }
  }

  // 3) record
  if (outcomes.length) {
    await withTenant(sysCtx, async (tx) => {
      for (const o of outcomes) {
        await tx.query("UPDATE notifications SET status=$2, error=$3, sent_at = CASE WHEN $2='sent' THEN $4::timestamptz ELSE sent_at END WHERE id=$1", [o.id, o.status, o.error ?? null, now]);
      }
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// The employee's own inbox (user context only)
// ---------------------------------------------------------------------------
export interface InboxItem { id: string; kind: NotificationKind; title: string; body: string; createdAt: Date; readAt: Date | null }

export async function listMyNotifications(userId: string, limit = 50): Promise<InboxItem[]> {
  return withTenant({ userId, organisationId: null }, async (tx) =>
    (await tx.query("SELECT id, kind, title, body, created_at, read_at FROM notifications WHERE user_id=$1 AND channel='inapp' ORDER BY created_at DESC LIMIT $2", [userId, Math.min(limit, 200)]))
      .rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, createdAt: r.created_at, readAt: r.read_at })),
  );
}
export async function unreadCount(userId: string): Promise<number> {
  return withTenant({ userId, organisationId: null }, async (tx) =>
    (await tx.query("SELECT count(*)::int n FROM notifications WHERE user_id=$1 AND channel='inapp' AND read_at IS NULL", [userId])).rows[0].n as number);
}
/** Marks one (or all, when id is omitted) of the user's OWN in-app notifications as read. */
export async function markRead(userId: string, id?: string): Promise<number> {
  return withTenant({ userId, organisationId: null }, async (tx) =>
    (await tx.query("UPDATE notifications SET read_at = now() WHERE user_id=$1 AND channel='inapp' AND read_at IS NULL AND ($2::uuid IS NULL OR id = $2)", [userId, id ?? null])).rowCount ?? 0);
}
