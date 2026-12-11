// Morning-routine engine. PURE: no clock, no database, no network. Everything arrives as input so every rule is testable.
//
// Principles (from the product brief):
//  * Work BACKWARDS from the real deadline. The arrival deadline is never moved to make the numbers look better.
//  * A routine never silently loses a task. Recovery only PROPOSES; only tasks the person marked "optional" are ever proposed
//    for skipping; "essential" (safety) tasks are never proposed.
//  * Arrival status is derived from real margins in minutes, never from invented probabilities.
//  * Tone is calm and supportive. No blame, no shaming, no pressure to rush.
import type { ArrivalStatus } from "../commute/departure";

export type RunStatus = "pending" | "active" | "done" | "skipped";

export interface CoachTask {
  id: string;
  name: string;
  minutes: number;
  extraMinutes: number; // time the person added during the session
  optional: boolean;
  essential: boolean;
  status: RunStatus;
  startedAt: Date | null;
  finishedAt: Date | null;
  pausedAt: Date | null;
  pausedSeconds: number;
}

const MIN = 60_000;
export const taskMinutes = (t: Pick<CoachTask, "minutes" | "extraMinutes">): number => t.minutes + t.extraMinutes;
const addMin = (d: Date, m: number) => new Date(d.getTime() + m * MIN);
const minutesBetween = (a: Date, b: Date) => (a.getTime() - b.getTime()) / MIN; // a - b
const hhmm = (d: Date, tz: string) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);

// ---------------------------------------------------------------------------
// Timing of one task
// ---------------------------------------------------------------------------
export interface Countdown { remainingSeconds: number; overtimeSeconds: number; elapsedSeconds: number; paused: boolean }

/** Time left on the ACTIVE task. While paused the clock is frozen. Negative remaining becomes overtime (never a punishment, just information). */
export function countdown(t: CoachTask, now: Date): Countdown {
  if (!t.startedAt) return { remainingSeconds: taskMinutes(t) * 60, overtimeSeconds: 0, elapsedSeconds: 0, paused: false };
  const end = t.pausedAt ?? now;
  const elapsed = Math.max(Math.floor((end.getTime() - t.startedAt.getTime()) / 1000) - t.pausedSeconds, 0);
  const left = taskMinutes(t) * 60 - elapsed;
  return { remainingSeconds: Math.max(left, 0), overtimeSeconds: Math.max(-left, 0), elapsedSeconds: elapsed, paused: !!t.pausedAt };
}

// ---------------------------------------------------------------------------
// Planning backwards from the departure time
// ---------------------------------------------------------------------------
export interface Slot { id: string; name: string; start: Date; end: Date; status: RunStatus }

const live = (t: CoachTask) => t.status !== "skipped";

/** Plan for the day: tasks laid out so that the LAST one ends exactly at `leaveAt`. */
export function planBackwards(tasks: CoachTask[], leaveAt: Date): { routineStart: Date; slots: Slot[] } {
  const ordered = tasks.filter(live);
  const total = ordered.reduce((s, t) => s + taskMinutes(t), 0);
  const routineStart = addMin(leaveAt, -total);
  let cursor = routineStart;
  const slots = ordered.map((t) => {
    const start = cursor;
    cursor = addMin(cursor, taskMinutes(t));
    return { id: t.id, name: t.name, start, end: cursor, status: t.status };
  });
  return { routineStart, slots };
}

/** When the routine must BEGIN so that you can leave at `leaveAt`. If the commute grows, this moves earlier: the deadline does not. */
export const routineStartFor = (tasks: CoachTask[], leaveAt: Date): Date => planBackwards(tasks, leaveAt).routineStart;

// ---------------------------------------------------------------------------
// Progress and projection
// ---------------------------------------------------------------------------
export interface Progress {
  active: CoachTask | null;
  next: CoachTask | null;
  pending: CoachTask[];
  done: number;
  skipped: number;
  total: number;
  /** Share of PLANNED MINUTES finished or skipped (not of task count) so a 2-minute task does not weigh like a 20-minute one. */
  percent: number;
  remainingMinutes: number;
  /** When all remaining work would be finished if the person continues steadily from `now`. */
  projectedReadyAt: Date;
  overtime: boolean;
}

export function progress(tasks: CoachTask[], now: Date): Progress {
  const active = tasks.find((t) => t.status === "active") ?? null;
  const pending = tasks.filter((t) => t.status === "pending");
  const next = pending[0] ?? null;
  const done = tasks.filter((t) => t.status === "done").length;
  const skipped = tasks.filter((t) => t.status === "skipped").length;
  const totalMin = tasks.reduce((s, t) => s + taskMinutes(t), 0) || 1;
  const cd = active ? countdown(active, now) : null;
  const activeRemainingMin = cd ? cd.remainingSeconds / 60 : 0;
  const pendingMin = pending.reduce((s, t) => s + taskMinutes(t), 0);
  const finishedMin = tasks.filter((t) => t.status === "done" || t.status === "skipped").reduce((s, t) => s + taskMinutes(t), 0)
    + (active && cd ? taskMinutes(active) - activeRemainingMin : 0);
  const remaining = activeRemainingMin + pendingMin;
  return {
    active, next, pending, done, skipped, total: tasks.length,
    percent: Math.min(100, Math.round((finishedMin / totalMin) * 100)),
    remainingMinutes: Math.ceil(remaining),
    projectedReadyAt: addMin(now, remaining),
    overtime: !!cd && cd.overtimeSeconds > 0,
  };
}

// ---------------------------------------------------------------------------
// Arrival status: from real margins, never a made-up probability
// ---------------------------------------------------------------------------
export interface ArrivalAssessment {
  status: ArrivalStatus;
  projectedLeaveAt: Date;
  projectedArrival: Date | null;
  /** Minutes between the projected arrival and the required arrival time (negative = after the deadline). */
  marginMinutes: number | null;
  messages: string[];
}

export function assessArrival(i: {
  now: Date; arriveBy: Date; bufferMinutes: number; journeyMinutes: number | null; projectedReadyAt: Date;
  /** A serious disruption on the person's lines that the journey time may not reflect (baseline mode only). */
  unreflectedDisruption: boolean; timeZone: string;
}): ArrivalAssessment {
  const leave = i.projectedReadyAt;
  if (i.journeyMinutes === null) {
    return { status: "unknown", projectedLeaveAt: leave, projectedArrival: null, marginMinutes: null, messages: ["Add your typical journey time (or turn on live journey planning) to see your arrival estimate."] };
  }
  const arrival = addMin(leave, i.journeyMinutes);
  const margin = Math.round(minutesBetween(i.arriveBy, arrival));
  const t = (d: Date) => hhmm(d, i.timeZone);
  let status: ArrivalStatus;
  const messages: string[] = [];
  if (margin < 0) {
    status = "likely_late";
    messages.push(`At this pace you would arrive around ${t(arrival)}, ${-margin} minute${-margin === 1 ? "" : "s"} after ${t(i.arriveBy)}.`);
  } else if (margin < 5) {
    status = "at_risk";
    messages.push(`It is getting tight: you would arrive around ${t(arrival)}, just ${margin} minute${margin === 1 ? "" : "s"} before ${t(i.arriveBy)}.`);
  } else if (margin < i.bufferMinutes) {
    status = "minor_delay";
    messages.push(`You have used some of your buffer. You would still arrive around ${t(arrival)}.`);
  } else {
    status = "on_track";
    messages.push(`You are on schedule. You would arrive around ${t(arrival)}.`);
  }
  if (i.unreflectedDisruption && (status === "on_track" || status === "minor_delay")) {
    status = "at_risk";
    messages.push("Your line is disrupted, so your journey may take longer than usual.");
  }
  return { status, projectedLeaveAt: leave, projectedArrival: arrival, marginMinutes: margin, messages };
}

// ---------------------------------------------------------------------------
// Late-start recovery
// ---------------------------------------------------------------------------
export type RecoveryPlan = "on_track" | "use_buffer" | "skip_optional" | "cannot_make_it";

export interface RecoveryTaskRef { id: string; name: string; minutes: number }
export interface Recovery {
  plan: RecoveryPlan;
  /** Minutes behind the recommended departure if nothing changes (0 = not behind). */
  behindMinutes: number;
  /** Tasks whose planned time has already passed without being started. Identified, never deleted. */
  missed: RecoveryTaskRef[];
  /** Everything still to do (the active task, if any, plus pending tasks). */
  remaining: RecoveryTaskRef[];
  /** Minutes of the buffer you could use and still arrive on time. */
  slackMinutes: number;
  /** ONLY tasks marked optional and not essential, biggest first. Proposals, not actions. */
  skippable: RecoveryTaskRef[];
  /** Smallest set of skippable tasks that gets you back to the recommended departure time. null if skipping cannot do it. */
  skipToRestore: RecoveryTaskRef[] | null;
  /** Smallest set that lets you arrive on time by also using your buffer. null if impossible. */
  skipWithBuffer: RecoveryTaskRef[] | null;
  /** If nothing is skipped: when you would leave and arrive. */
  leaveIfProceed: Date;
  arrivalIfProceed: Date;
  /** If every optional task is skipped (essential tasks stay): the best achievable arrival. */
  bestPossibleArrival: Date;
  messages: string[];
}

const ref = (t: CoachTask): RecoveryTaskRef => ({ id: t.id, name: t.name, minutes: taskMinutes(t) });

/** Smallest prefix (largest-first) of `items` whose minutes reach `need`; null if all together fall short. */
function smallestCover(items: CoachTask[], need: number): CoachTask[] | null {
  if (need <= 0) return [];
  const picked: CoachTask[] = [];
  let sum = 0;
  for (const t of items) {
    picked.push(t);
    sum += taskMinutes(t);
    if (sum >= need) return picked;
  }
  return null;
}

export function recover(i: { now: Date; tasks: CoachTask[]; leaveAt: Date; arriveBy: Date; journeyMinutes: number; timeZone: string }): Recovery {
  const tz = i.timeZone;
  const t = (d: Date) => hhmm(d, tz);
  const p = progress(i.tasks, i.now);
  const { slots } = planBackwards(i.tasks, i.leaveAt);

  const missed = i.tasks.filter((x) => x.status === "pending" && (slots.find((s) => s.id === x.id)?.end.getTime() ?? Infinity) <= i.now.getTime()).map(ref);
  const remainingTasks = [...(p.active ? [p.active] : []), ...p.pending];
  const remainingRefs = remainingTasks.map(ref);

  const behind = Math.max(Math.ceil(minutesBetween(p.projectedReadyAt, i.leaveAt)), 0);
  const latestLeave = addMin(i.arriveBy, -i.journeyMinutes);
  const slack = Math.max(Math.floor(minutesBetween(latestLeave, i.leaveAt)), 0);

  // Proposals only ever come from tasks the person marked OPTIONAL (and never essential), and only tasks not yet started.
  const skippableTasks = p.pending.filter((x) => x.optional && !x.essential).sort((a, b) => taskMinutes(b) - taskMinutes(a));
  const skippableTotal = skippableTasks.reduce((s, x) => s + taskMinutes(x), 0);
  const skipToRestore = behind === 0 ? [] : smallestCover(skippableTasks, behind);
  const skipWithBuffer = behind <= slack ? [] : smallestCover(skippableTasks, behind - slack);

  const arrivalIfProceed = addMin(p.projectedReadyAt, i.journeyMinutes);
  const bestPossibleArrival = addMin(p.projectedReadyAt, i.journeyMinutes - skippableTotal);

  let plan: RecoveryPlan;
  if (behind === 0) plan = "on_track";
  else if (behind <= slack) plan = "use_buffer";
  else if (skipWithBuffer) plan = "skip_optional";
  else plan = "cannot_make_it";

  const names = (xs: RecoveryTaskRef[]) => xs.map((x) => `"${x.name}" (${x.minutes} min)`).join(" and ");
  const messages: string[] = [];
  if (missed.length > 0 && behind > 0) messages.push(`You started ${missed.length === 1 ? "a little" : "some time"} later than planned. Let's adjust your morning.`);
  if (plan === "on_track") {
    messages.push("You are on schedule. Nothing needs to change.");
  } else if (plan === "use_buffer") {
    messages.push(`You are ${behind} minute${behind === 1 ? "" : "s"} behind, but you can still arrive on time by using part of your buffer. You would leave around ${t(p.projectedReadyAt)} and arrive around ${t(arrivalIfProceed)}.`);
  } else if (plan === "skip_optional") {
    if (skipToRestore) messages.push(`You are ${behind} minute${behind === 1 ? "" : "s"} behind. If you skip ${names(skipToRestore)}, you can still leave at ${t(i.leaveAt)} as planned.`);
    const bufferOnly = skipWithBuffer ?? [];
    messages.push(`Or skip ${names(bufferOnly)} and leave around ${t(addMin(p.projectedReadyAt, -bufferOnly.reduce((s, x) => s + x.minutes, 0)))}, still arriving by ${t(i.arriveBy)}.`);
    messages.push("Nothing is removed unless you choose it. You could also do these tasks later, for example at work.");
  } else {
    messages.push(`Even if you skip every optional task, you would arrive around ${t(bestPossibleArrival)}, after ${t(i.arriveBy)}. Your essential tasks stay in your routine.`);
    messages.push("It may be worth letting your team know and checking for a faster journey. A calm, safe departure matters more than rushing.");
  }

  return { plan, behindMinutes: behind, missed, remaining: remainingRefs, slackMinutes: slack, skippable: skippableTasks.map(ref), skipToRestore, skipWithBuffer, leaveIfProceed: p.projectedReadyAt, arrivalIfProceed, bestPossibleArrival, messages };
}

// ---------------------------------------------------------------------------
// Adaptive durations (learning). Only runs with the person's consent; only ever SUGGESTS.
// ---------------------------------------------------------------------------
export const MIN_OBSERVATIONS = 5;
export const MAX_SAMPLES = 10;

export interface TaskStats { taskId: string; name: string; plannedMinutes: number; dismissedMinutes: number | null; actualSeconds: number[] /* most recent first */ }
export interface DurationSuggestion { taskId: string; name: string; plannedMinutes: number; suggestedMinutes: number; samples: number }

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Observations that are plausible: not "pressed complete instantly" and not "forgot to press complete" (more than 4x planned). */
export const plausibleSample = (actualSeconds: number, plannedMinutes: number): boolean => actualSeconds >= 20 && actualSeconds <= plannedMinutes * 60 * 4;

export function suggestDurations(stats: TaskStats[]): DurationSuggestion[] {
  const out: DurationSuggestion[] = [];
  for (const s of stats) {
    const samples = s.actualSeconds.filter((x) => plausibleSample(x, s.plannedMinutes)).slice(0, MAX_SAMPLES);
    if (samples.length < MIN_OBSERVATIONS) continue;                                   // not enough evidence yet
    const suggested = Math.max(1, Math.round(median(samples) / 60));
    const diff = Math.abs(suggested - s.plannedMinutes);
    if (diff < 2 || diff / s.plannedMinutes < 0.2) continue;                           // close enough: do not nag
    if (s.dismissedMinutes !== null && Math.abs(suggested - s.dismissedMinutes) < 2) continue; // already said no to about this
    out.push({ taskId: s.taskId, name: s.name, plannedMinutes: s.plannedMinutes, suggestedMinutes: suggested, samples: samples.length });
  }
  return out.sort((a, b) => Math.abs(b.suggestedMinutes - b.plannedMinutes) - Math.abs(a.suggestedMinutes - a.plannedMinutes));
}

// ---------------------------------------------------------------------------
// Weekly reliability report
// ---------------------------------------------------------------------------
export interface SessionFacts {
  date: string;                       // local YYYY-MM-DD
  routineCompleted: boolean;          // all tasks finished or skipped
  leftOnTime: boolean | null;         // null = leave not recorded
  prepSeconds: number | null;         // sum of actual time on finished tasks
  estimatedOnTime: boolean | null;    // ESTIMATE made when leaving
  reportedOnTime: boolean | null;     // SELF-REPORTED by the person
  corrected: boolean;
  tasks: { name: string; plannedSeconds: number; actualSeconds: number | null; status: RunStatus }[];
}

export interface WeeklyReport {
  weekStart: string;                  // Monday, YYYY-MM-DD
  scheduledCommutes: number;
  routinesCompleted: number;
  leftOnTime: number;
  leaveRecorded: number;
  averagePrepMinutes: number | null;
  /** Based on ESTIMATES made when leaving. Not verified attendance. */
  estimatedArrivals: { onTime: number; counted: number };
  /** Reported by the person themselves. Not verified attendance. */
  selfReportedArrivals: { onTime: number; counted: number };
  correctedRecords: number;
  mostDelayedActivities: { name: string; times: number; averageOverrunMinutes: number }[];
  trend: "improving" | "steady" | "needs_attention" | "not_enough_data";
  summary: string[];
}

const dateKeyToUtc = (k: string) => { const [y, m, d] = k.split("-").map(Number); return Date.UTC(y!, m! - 1, d!); };
export const addDaysKey = (k: string, n: number): string => new Date(dateKeyToUtc(k) + n * 86_400_000).toISOString().slice(0, 10);
/** 1 = Monday ... 7 = Sunday */
export const weekdayOfKey = (k: string): number => ((new Date(dateKeyToUtc(k)).getUTCDay() + 6) % 7) + 1;
export const mondayOf = (k: string): string => addDaysKey(k, -(weekdayOfKey(k) - 1));

export function buildWeeklyReport(i: { weekStart: string; todayKey: string; workingDays: number[]; sessions: SessionFacts[]; previous?: WeeklyReport | null }): WeeklyReport {
  const weekDates = Array.from({ length: 7 }, (_, n) => addDaysKey(i.weekStart, n));
  const scheduled = weekDates.filter((d) => i.workingDays.includes(weekdayOfKey(d)) && d <= i.todayKey).length;
  const ss = i.sessions.filter((s) => weekDates.includes(s.date));

  const completed = ss.filter((s) => s.routineCompleted).length;
  const recorded = ss.filter((s) => s.leftOnTime !== null);
  const onTime = recorded.filter((s) => s.leftOnTime).length;
  const preps = ss.map((s) => s.prepSeconds).filter((x): x is number => x !== null && x > 0);
  const avgPrep = preps.length ? Math.round((preps.reduce((a, b) => a + b, 0) / preps.length / 60) * 10) / 10 : null;
  const est = ss.filter((s) => s.estimatedOnTime !== null);
  const rep = ss.filter((s) => s.reportedOnTime !== null);

  const byName = new Map<string, { n: number; over: number }>();
  for (const s of ss) for (const t of s.tasks) {
    if (t.status !== "done" || t.actualSeconds === null) continue;
    const overrun = t.actualSeconds - t.plannedSeconds;
    if (overrun >= Math.max(120, t.plannedSeconds * 0.2)) {
      const e = byName.get(t.name) ?? { n: 0, over: 0 };
      e.n++; e.over += overrun;
      byName.set(t.name, e);
    }
  }
  const delayed = [...byName.entries()].filter(([, v]) => v.n >= 2).map(([name, v]) => ({ name, times: v.n, averageOverrunMinutes: Math.round((v.over / v.n / 60) * 10) / 10 }))
    .sort((a, b) => b.times - a.times || b.averageOverrunMinutes - a.averageOverrunMinutes).slice(0, 3);

  // Trend: only with at least 2 recorded departures this week AND last week to compare with. No numbers are invented.
  let trend: WeeklyReport["trend"] = "not_enough_data";
  const prev = i.previous;
  if (recorded.length >= 2 && prev && prev.leaveRecorded >= 2) {
    const now = onTime / recorded.length, before = prev.leftOnTime / prev.leaveRecorded;
    trend = now - before >= 0.15 ? "improving" : before - now >= 0.15 ? "needs_attention" : "steady";
  }

  const summary: string[] = [];
  if (scheduled === 0) summary.push("No commutes were scheduled so far this week.");
  else {
    summary.push(`You had ${scheduled} scheduled commute${scheduled === 1 ? "" : "s"} and completed your routine on ${completed} of them.`);
    if (recorded.length) summary.push(`You left on time on ${onTime} of ${recorded.length} morning${recorded.length === 1 ? "" : "s"} where you recorded your departure.`);
    if (avgPrep !== null) summary.push(`Getting ready took ${avgPrep} minutes on average.`);
  }
  if (delayed.length) summary.push(`${delayed[0]!.name} most often ran over (about ${delayed[0]!.averageOverrunMinutes} minutes). If that is normal for you, you can adjust its time.`);
  if (trend === "improving") summary.push("You are leaving on time more often than last week. Nice progress.");
  else if (trend === "steady") summary.push("Your mornings are about the same as last week.");
  else if (trend === "needs_attention") summary.push("Mornings were a little harder than last week. That happens; small changes can help.");

  return {
    weekStart: i.weekStart, scheduledCommutes: scheduled, routinesCompleted: completed, leftOnTime: onTime, leaveRecorded: recorded.length, averagePrepMinutes: avgPrep,
    estimatedArrivals: { onTime: est.filter((s) => s.estimatedOnTime).length, counted: est.length },
    selfReportedArrivals: { onTime: rep.filter((s) => s.reportedOnTime).length, counted: rep.length },
    correctedRecords: ss.filter((s) => s.corrected).length, mostDelayedActivities: delayed, trend, summary,
  };
}
