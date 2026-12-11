import { SYSTEM_USER_ID } from "../audit/audit";
import { getTodayPlan } from "../commute/service";
import { withTenant } from "../tenancy/withTenant";
import { formatLocalTime, localDateKey, timeOnLocalDay, utcToLocal } from "../transport/tz";
import type { TransportAdapter } from "../transport/types";
import { enqueueAll, type NewNotification } from "./queue";

const sysCtx = { userId: SYSTEM_USER_ID, organisationId: null, orgRole: "system" as const };
export const BRIEFING_LEAD_MINUTES = 60;   // morning briefing goes out this long before the recommended departure
export const REMINDER_WINDOW_MINUTES = 15; // "time to leave" reminder window
export const UPDATE_THRESHOLD_MINUTES = 5; // a changed departure only re-notifies if it moved by at least this much
const PLANNING_HORIZON_MS = 4 * 3_600_000; // do not compute anyone's plan until we are within 4h of their arrival time

export interface BriefingResult { candidates: number; considered: number; briefings: number; reminders: number; updates: number; duplicates: number }

/**
 * Morning briefing, "leave now" reminder and "your departure changed" update — each at most once per person per day
 * (updates once per distinct departure time). Safe to run every minute. Uses ONLY real plan data: if no departure can be
 * computed (insufficient data), nothing is sent.
 */
export async function runBriefings(adapter: TransportAdapter | null, now: Date, appUrl: string, opts: { userIds?: string[] } = {}): Promise<BriefingResult> {
  const out: BriefingResult = { candidates: 0, considered: 0, briefings: 0, reminders: 0, updates: 0, duplicates: 0 };
  const only = opts.userIds ? new Set(opts.userIds) : null;
  const cands = (await withTenant(sysCtx, async (tx) => (await tx.query("SELECT * FROM notify_briefing_candidates()")).rows)).filter((c) => !only || only.has(c.user_id));
  out.candidates = cands.length;
  const items: NewNotification[] = [];

  for (const c of cands) {
    const tz = c.timezone as string;
    if (!(c.working_days as number[]).includes(utcToLocal(now, tz).weekday)) continue;
    const arriveBy = timeOnLocalDay(now, String(c.arrival_time).slice(0, 5), tz);
    if (now.getTime() > arriveBy.getTime() || arriveBy.getTime() - now.getTime() > PLANNING_HORIZON_MS) continue;
    out.considered++;

    const plan = await getTodayPlan(c.user_id, adapter, now).catch(() => null);
    const r = plan?.result;
    if (!plan || plan.state !== "ready" || !r || !r.recommendedDeparture) continue;

    const day = localDateKey(now, tz);
    const depLocal = formatLocalTime(r.recommendedDeparture, tz);
    const channels = { inapp: c.channel_inapp as boolean, email: c.channel_email as boolean, whatsapp: c.channel_whatsapp as boolean };
    const footer = `\n\n${plan.attribution}. Open LeaveBy: ${appUrl}/app`;
    const caveats = r.notes.length ? `\n\n${r.notes.join(" ")}` : "";
    const lead = r.minutesUntilLeave ?? 0;

    // what did we already tell them today?
    const last = await withTenant({ userId: c.user_id, organisationId: null }, async (tx) =>
      (await tx.query("SELECT meta FROM notifications WHERE user_id=$1 AND channel='inapp' AND kind IN ('briefing','departure_update') AND meta->>'day'=$2 ORDER BY created_at DESC LIMIT 1", [c.user_id, day])).rows[0]?.meta as { departure?: string } | undefined);

    const base = { userId: c.user_id, channels, meta: { day, departure: r.recommendedDeparture.toISOString(), status: r.status } };
    if (!last) {
      if (lead <= BRIEFING_LEAD_MINUTES) {
        items.push({ ...base, kind: "briefing", title: `Your commute today: leave by ${depLocal}`, body: `${r.messages.join("\n")}${caveats}${footer}`, dedupeKey: `briefing:${day}` });
        out.briefings++;
      }
    } else if (last.departure && Math.abs(new Date(last.departure).getTime() - r.recommendedDeparture.getTime()) >= UPDATE_THRESHOLD_MINUTES * 60_000) {
      items.push({ ...base, kind: "departure_update", title: `Updated departure: leave by ${depLocal}`, body: `Your recommended departure has changed.\n${r.messages.join("\n")}${caveats}${footer}`, dedupeKey: `dep:${day}:${depLocal}` });
      out.updates++;
    }
    if (lead >= 0 && lead <= REMINDER_WINDOW_MINUTES) {
      items.push({ ...base, kind: "leave_reminder", title: `Time to leave soon (${depLocal})`, body: `${r.messages[0] ?? `Leave by ${depLocal}.`}${footer}`, dedupeKey: `leave:${day}` });
      out.reminders++;
    }
  }
  const q = await enqueueAll(items, now);
  out.duplicates = q.duplicates;
  return out;
}
