// Coach notifications (run by the worker). Each kind is sent at most once per person per day/week (idempotent dedupe keys),
// only to people whose plan includes the coach, only on the channels they chose.
import { SYSTEM_USER_ID } from "../audit/audit";
import { getCommuteSettings } from "../commute/service";
import { enqueueAll, type NewNotification } from "../notifications/queue";
import { withTenant } from "../tenancy/withTenant";
import { formatLocalTime, localDateKey, timeOnLocalDay, utcToLocal } from "../transport/tz";
import type { TransportAdapter } from "../transport/types";
import { addDaysKey, weekdayOfKey } from "./schedule";
import { getCoachView, getRoutine, getSettings, getWeeklyReports, NIGHT_BEFORE_ITEMS } from "./service";

const sysCtx = { userId: SYSTEM_USER_ID, organisationId: null, orgRole: "system" as const };
export const START_LEAD_MINUTES = 5;        // "time to start" goes out this long before the routine must begin
export const CHANGE_THRESHOLD_MINUTES = 5;  // a recalculated start only re-notifies if it moved by at least this much
export const NIGHT_BEFORE_WINDOW_HOURS = 3; // sent in the 3 hours after the person's chosen time, once
const PLANNING_HORIZON_MS = 4 * 3_600_000;

export interface CoachNotifyResult { candidates: number; considered: number; start: number; update: number; nightBefore: number; weekly: number; duplicates: number }

export async function runCoachNotifications(adapter: TransportAdapter | null, now: Date, appUrl: string, opts: { userIds?: string[] } = {}): Promise<CoachNotifyResult> {
  const out: CoachNotifyResult = { candidates: 0, considered: 0, start: 0, update: 0, nightBefore: 0, weekly: 0, duplicates: 0 };
  const only = opts.userIds ? new Set(opts.userIds) : null;
  const cands = (await withTenant(sysCtx, async (tx) => (await tx.query("SELECT * FROM coach_notify_candidates()")).rows)).filter((c) => !only || only.has(c.user_id));
  out.candidates = cands.length;
  const items: NewNotification[] = [];

  for (const c of cands) {
    const userId = c.user_id as string;
    const tz = c.timezone as string;
    const workingDays = c.working_days as number[];
    const channels = { inapp: c.channel_inapp as boolean, email: c.channel_email as boolean, whatsapp: c.channel_whatsapp as boolean };
    const local = utcToLocal(now, tz);
    const day = localDateKey(now, tz);
    const t = (d: Date) => formatLocalTime(d, tz);
    const base = { userId, channels };
    let touched = false;

    // ---- A. start of the routine, and changes to it ---------------------------------------------------------------
    if (workingDays.includes(local.weekday)) {
      const arriveBy = timeOnLocalDay(now, String(c.arrival_time).slice(0, 5), tz);
      if (now.getTime() <= arriveBy.getTime() && arriveBy.getTime() - now.getTime() <= PLANNING_HORIZON_MS) {
        touched = true;
        const v = await getCoachView(userId, adapter, now).catch(() => null);
        if (v && v.state === "ready" && v.session?.status === "planned" && v.routineStart && v.leaveAt) {
          // the baseline we last told (or silently noted) for today
          const last = await withTenant({ userId, organisationId: null }, async (tx) =>
            (await tx.query("SELECT recommended_leave_at, id FROM routine_sessions WHERE id=$1", [v.session!.id])).rows[0] as { recommended_leave_at: Date | null; id: string });
          const baselineLeave = last.recommended_leave_at;
          if (!baselineLeave) {
            await withTenant({ userId, organisationId: null }, (tx) => tx.query("UPDATE routine_sessions SET recommended_leave_at=$2 WHERE id=$1 AND recommended_leave_at IS NULL", [v.session!.id, v.leaveAt]));
          } else {
            const shiftMin = Math.round((v.leaveAt.getTime() - baselineLeave.getTime()) / 60_000);
            if (Math.abs(shiftMin) >= CHANGE_THRESHOLD_MINUTES) {
              const oldStart = new Date(v.routineStart.getTime() - shiftMin * 60_000);
              const earlier = shiftMin < 0;
              items.push({ ...base, kind: "routine_update", dedupeKey: `routineupd:${day}:${t(v.routineStart)}`, meta: { day, routineStart: v.routineStart.toISOString() },
                title: earlier ? `Start your routine earlier today: ${t(v.routineStart)}` : `You can start a little later today: ${t(v.routineStart)}`,
                body: [`Your recommended routine start has changed from ${t(oldStart)} to ${t(v.routineStart)}.`,
                  earlier ? "Your journey looks longer than usual, so there is more time to get ready. Your arrival time has not changed." : "Your journey looks shorter than usual.",
                  ...(v.commute?.notes ?? []), `Open LeaveBy: ${appUrl}/app/routine/go`].join("\n") });
              out.update++;
              await withTenant({ userId, organisationId: null }, (tx) => tx.query("UPDATE routine_sessions SET recommended_leave_at=$2 WHERE id=$1", [v.session!.id, v.leaveAt]));
            }
          }
          // the "time to start" nudge, once
          if (now.getTime() >= v.routineStart.getTime() - START_LEAD_MINUTES * 60_000 && now.getTime() < v.leaveAt.getTime()) {
            items.push({ ...base, kind: "routine_start", dedupeKey: `routine:${day}`, meta: { day, routineStart: v.routineStart.toISOString() },
              title: `Time to start your morning routine (${t(v.routineStart)})`,
              body: [`Starting now keeps you on track to leave by ${t(v.leaveAt)} and arrive by ${t(v.arriveBy!)}.`, `Your first step is ${v.tasks.find((x) => x.status === "pending")?.name ?? "your routine"}.`, `Open LeaveBy: ${appUrl}/app/routine/go`].join("\n") });
            out.start++;
          }
        }
      }
    }

    // ---- B. night-before reminders --------------------------------------------------------------------------------
    if (c.nightbefore_enabled) {
      const tomorrow = addDaysKey(day, 1);
      const [hh, mm] = String(c.nightbefore_time).split(":").map(Number);
      const minutesNow = local.hour * 60 + local.minute, from = hh! * 60 + mm!;
      if (minutesNow >= from && minutesNow < from + NIGHT_BEFORE_WINDOW_HOURS * 60 && workingDays.includes(weekdayOfKey(tomorrow))) {
        touched = true;
        const [settings, commute, routine] = await Promise.all([getSettings(userId), getCommuteSettings(userId), getRoutine(userId)]);
        const arrival = String(c.arrival_time).slice(0, 5);
        const lines = [`Tomorrow you need to arrive by ${arrival}.`];
        if (commute?.typicalJourneyMinutes && routine) {
          const [ah, am] = arrival.split(":").map(Number);
          const startMin = ah! * 60 + am! - commute.bufferMinutes - commute.typicalJourneyMinutes - routine.totalMinutes;
          const hhmm = `${String(Math.floor(((startMin % 1440) + 1440) % 1440 / 60)).padStart(2, "0")}:${String((((startMin % 60) + 60) % 60)).padStart(2, "0")}`;
          lines.push(`Based on your usual times, you would start your routine around ${hhmm}. This is a rough estimate; live disruption can change it.`);
        }
        if (settings.nightBeforeItems.length) lines.push("", "Tonight:", ...settings.nightBeforeItems.map((k) => `• ${NIGHT_BEFORE_ITEMS[k]}`));
        lines.push("", `Open LeaveBy: ${appUrl}/app/routine`);
        items.push({ ...base, kind: "night_before", title: "Getting ready for tomorrow", body: lines.join("\n"), dedupeKey: `night:${tomorrow}`, meta: { day, for: tomorrow } });
        out.nightBefore++;
      }
    }

    // ---- C. weekly summary (Monday morning, for the week just finished) -------------------------------------------
    if (local.weekday === 1 && local.hour >= 7 && local.hour < 12) {
      touched = true;
      const { reports, recent } = await getWeeklyReports(userId, now, 1);
      const prev = reports[1];
      if (prev && prev.scheduledCommutes > 0 && recent.some((s) => s.date >= prev.weekStart && s.date < addDaysKey(prev.weekStart, 7))) {
        items.push({ ...base, kind: "weekly_report", title: "Your week in mornings", dedupeKey: `weekly:${prev.weekStart}`, meta: { weekStart: prev.weekStart },
          body: [...prev.summary, "", "Arrival figures are estimates unless you reported them yourself. You can correct any record.", `See details: ${appUrl}/app/routine/report`].join("\n") });
        out.weekly++;
      }
    }
    if (touched) out.considered++;
  }

  const q = await enqueueAll(items, now);
  out.duplicates = q.duplicates;
  return out;
}
