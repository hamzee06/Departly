import { SYSTEM_USER_ID } from "../audit/audit";
import { withTenant } from "../tenancy/withTenant";
import type { IncidentEvent } from "../transport/poller";
import { localDateKey, utcToLocal } from "../transport/tz";
import { enqueueAll, type NewNotification } from "./queue";

/** No push alerts between 22:00 and 05:00 local time. The morning briefing covers anything still ongoing. */
export const QUIET_FROM_HOUR = 22;
export const QUIET_UNTIL_HOUR = 5;
export const inQuietHours = (hour: number): boolean => hour >= QUIET_FROM_HOUR || hour < QUIET_UNTIL_HOUR;

const sysCtx = { userId: SYSTEM_USER_ID, organisationId: null, orgRole: "system" as const };

export interface FanOutResult { events: number; recipients: number; created: number; duplicates: number; skippedQuiet: number; skippedNotWorking: number; skippedErased?: number }

/**
 * Turns NEWLY OPENED, serious incidents into notifications for people who selected that line.
 * De-duplicated per person, per channel, per incident, per local day — repeated polls or job re-runs can never re-alert.
 * Resolved / updated events, minor delays and info-only statuses do not push.
 */
export async function fanOutIncidentEvents(events: IncidentEvent[], now: Date, appUrl: string): Promise<FanOutResult> {
  const out: FanOutResult = { events: 0, recipients: 0, created: 0, duplicates: 0, skippedQuiet: 0, skippedNotWorking: 0 };
  const items: NewNotification[] = [];

  for (const ev of events) {
    if (ev.type !== "opened" || !ev.alertable) continue;
    out.events++;
    const users = await withTenant(sysCtx, async (tx) => (await tx.query("SELECT * FROM notify_users_on_line($1,$2)", [ev.provider, ev.lineId])).rows);
    for (const u of users) {
      out.recipients++;
      const local = utcToLocal(now, u.timezone);
      if (!(u.working_days as number[]).includes(local.weekday)) { out.skippedNotWorking++; continue; }
      if (inQuietHours(local.hour)) { out.skippedQuiet++; continue; }
      items.push({
        userId: u.user_id, kind: "incident",
        title: `${ev.lineName}: ${ev.description}`,
        body: `${ev.reason ?? ev.description}\n\nOpen LeaveBy to check your updated departure time: ${appUrl}/app`,
        dedupeKey: `incident:${ev.fingerprint}:${localDateKey(now, u.timezone)}`,
        channels: { inapp: u.channel_inapp, email: u.channel_email, whatsapp: u.channel_whatsapp },
        meta: { lineId: ev.lineId, fingerprint: ev.fingerprint },
      });
    }
  }
  const r = await enqueueAll(items, now);
  return { ...out, created: r.created, duplicates: r.duplicates, skippedErased: r.skipped };
}
