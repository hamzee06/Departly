// Routine coach service. Everything here acts on the CALLER'S OWN data only (RLS: user_id = current user).
import { z } from "zod";
import { AppError } from "../errors";
import { getTodayPlan, type TodayPlan } from "../commute/service";
import { cleanLine, cleanText } from "../text";
import { withTenant, type Tx } from "../tenancy/withTenant";
import { localDateKey } from "../transport/tz";
import type { TransportAdapter } from "../transport/types";
import {
  assessArrival, buildWeeklyReport, countdown, mondayOf, planBackwards, progress, recover, suggestDurations, addDaysKey,
  type ArrivalAssessment, type CoachTask, type DurationSuggestion, type Progress, type Recovery, type SessionFacts, type WeeklyReport,
} from "./schedule";

const own = (userId: string) => ({ userId, organisationId: null });
export const MAX_TASKS = 30;
export const LEFT_ON_TIME_TOLERANCE_MIN = 2;

export const NIGHT_BEFORE_ITEMS = {
  clothes: "Lay out tomorrow's clothes",
  bag: "Pack your work bag",
  phone: "Charge your phone",
  lunch: "Prepare lunch",
  commute: "Check tomorrow's commute",
} as const; // a weather item is deliberately absent: no reliable weather provider is integrated
export type NightItem = keyof typeof NIGHT_BEFORE_ITEMS;

// ---------------------------------------------------------------------------
// Entitlement
// ---------------------------------------------------------------------------
/** Is the morning coach included for this person? Individuals: yes (B2C billing not built). Employees: only if their organisation's plan includes it. */
export async function coachEnabled(userId: string): Promise<boolean> {
  return withTenant(own(userId), async (tx) => (await tx.query("SELECT coach_enabled_for($1) AS ok", [userId])).rows[0].ok as boolean);
}

// ---------------------------------------------------------------------------
// Routine definition
// ---------------------------------------------------------------------------
export interface RoutineTask { id: string; position: number; name: string; minutes: number; optional: boolean; essential: boolean; reminder: boolean; notes: string | null }
export interface Routine { id: string; name: string; tasks: RoutineTask[]; totalMinutes: number }

const taskSchema = z.object({
  name: z.string().transform(cleanLine).pipe(z.string().min(1, "Please name the activity").max(80, "Keep the name under 80 characters")),
  minutes: z.number({ error: "Enter how many minutes it takes" }).int("Use whole minutes").min(1, "At least 1 minute").max(180, "At most 180 minutes"),
  optional: z.boolean().default(false),
  essential: z.boolean().default(false),
  reminder: z.boolean().default(false),
  notes: z.string().transform((s) => cleanText(s).trim()).pipe(z.string().max(500, "Keep notes under 500 characters")).nullish().transform((v) => v || null),
}).refine((v) => !(v.optional && v.essential), { message: "A task cannot be both optional and essential." });

const toTask = (r: Record<string, unknown>): RoutineTask => ({
  id: r.id as string, position: r.position as number, name: r.name as string, minutes: r.minutes as number,
  optional: r.is_optional as boolean, essential: r.is_essential as boolean, reminder: r.reminder as boolean, notes: (r.notes as string) ?? null,
});

async function loadRoutine(tx: Tx, userId: string): Promise<Routine | null> {
  const r = (await tx.query("SELECT id, name FROM routines WHERE user_id=$1", [userId])).rows[0];
  if (!r) return null;
  const tasks = (await tx.query("SELECT * FROM routine_tasks WHERE routine_id=$1 ORDER BY position", [r.id])).rows.map(toTask);
  return { id: r.id, name: r.name, tasks, totalMinutes: tasks.reduce((s, t) => s + t.minutes, 0) };
}
async function ensureRoutine(tx: Tx, userId: string): Promise<string> {
  const r = await tx.query("INSERT INTO routines (user_id) VALUES ($1) ON CONFLICT (user_id) DO UPDATE SET updated_at = now() RETURNING id", [userId]);
  return r.rows[0].id as string;
}

export const getRoutine = (userId: string) => withTenant(own(userId), (tx) => loadRoutine(tx, userId));

export async function listTemplates(userId: string): Promise<{ key: string; name: string; description: string; tasks: { name: string; minutes: number; optional: boolean; essential: boolean }[] }[]> {
  return withTenant(own(userId), async (tx) => (await tx.query("SELECT key, name, description, tasks FROM routine_templates ORDER BY sort_order")).rows);
}

export async function addTask(userId: string, input: unknown): Promise<{ id: string }> {
  const d = taskSchema.parse(input);
  return withTenant(own(userId), async (tx) => {
    const routineId = await ensureRoutine(tx, userId);
    const pos = (await tx.query("SELECT COALESCE(max(position), -1) + 1 AS p, count(*)::int AS n FROM routine_tasks WHERE routine_id=$1", [routineId])).rows[0];
    if (pos.n >= MAX_TASKS) throw new AppError(`A routine can have up to ${MAX_TASKS} activities.`, 409);
    const r = await tx.query(
      `INSERT INTO routine_tasks (routine_id, user_id, position, name, minutes, is_optional, is_essential, reminder, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [routineId, userId, pos.p, d.name, d.minutes, d.optional, d.essential, d.reminder, d.notes],
    );
    return { id: r.rows[0].id as string };
  });
}

export async function updateTask(userId: string, taskId: string, input: unknown): Promise<void> {
  const d = taskSchema.parse(input);
  await withTenant(own(userId), async (tx) => {
    const r = await tx.query(
      `UPDATE routine_tasks SET name=$3, minutes=$4, is_optional=$5, is_essential=$6, reminder=$7, notes=$8, suggestion_dismissed_minutes=NULL
       WHERE id=$1 AND user_id=$2`, [taskId, userId, d.name, d.minutes, d.optional, d.essential, d.reminder, d.notes]);
    if (!r.rowCount) throw new AppError("Activity not found", 404);
  });
}

export async function removeTask(userId: string, taskId: string): Promise<void> {
  await withTenant(own(userId), async (tx) => {
    const t = (await tx.query("DELETE FROM routine_tasks WHERE id=$1 AND user_id=$2 RETURNING routine_id", [taskId, userId])).rows[0];
    if (!t) throw new AppError("Activity not found", 404);
    await tx.query(
      `UPDATE routine_tasks x SET position = y.rn FROM (SELECT id, row_number() OVER (ORDER BY position) - 1 AS rn FROM routine_tasks WHERE routine_id=$1) y WHERE x.id = y.id`, [t.routine_id]);
  });
}

/** Swap with the neighbour. Positions are a deferrable unique constraint, so the swap is atomic. */
export async function moveTask(userId: string, taskId: string, dir: "up" | "down"): Promise<void> {
  await withTenant(own(userId), async (tx) => {
    const t = (await tx.query("SELECT id, routine_id, position FROM routine_tasks WHERE id=$1 AND user_id=$2 FOR UPDATE", [taskId, userId])).rows[0];
    if (!t) throw new AppError("Activity not found", 404);
    const other = (await tx.query(
      `SELECT id, position FROM routine_tasks WHERE routine_id=$1 AND position ${dir === "up" ? "<" : ">"} $2 ORDER BY position ${dir === "up" ? "DESC" : "ASC"} LIMIT 1`, [t.routine_id, t.position])).rows[0];
    if (!other) return; // already at the edge
    await tx.query("UPDATE routine_tasks SET position = $2 WHERE id = $1", [t.id, other.position]);
    await tx.query("UPDATE routine_tasks SET position = $2 WHERE id = $1", [other.id, t.position]);
  });
}

/** Replaces the routine's activities with a template's. The caller must have confirmed: this overwrites the current list. */
export async function applyTemplate(userId: string, key: string): Promise<number> {
  return withTenant(own(userId), async (tx) => {
    const tpl = (await tx.query("SELECT tasks FROM routine_templates WHERE key=$1", [key])).rows[0];
    if (!tpl) throw new AppError("Template not found", 404);
    const routineId = await ensureRoutine(tx, userId);
    await tx.query("DELETE FROM routine_tasks WHERE routine_id=$1", [routineId]);
    const tasks = tpl.tasks as { name: string; minutes: number; optional: boolean; essential: boolean }[];
    for (const [i, t] of tasks.entries()) {
      await tx.query("INSERT INTO routine_tasks (routine_id, user_id, position, name, minutes, is_optional, is_essential) VALUES ($1,$2,$3,$4,$5,$6,$7)", [routineId, userId, i, t.name, t.minutes, t.optional, t.essential]);
    }
    return tasks.length;
  });
}

// ---------------------------------------------------------------------------
// Settings, learning consent
// ---------------------------------------------------------------------------
export interface CoachSettings { learningEnabled: boolean; nightBeforeEnabled: boolean; nightBeforeTime: string; nightBeforeItems: NightItem[] }

export async function getSettings(userId: string): Promise<CoachSettings> {
  return withTenant(own(userId), async (tx) => {
    const s = (await tx.query("SELECT * FROM routine_settings WHERE user_id=$1", [userId])).rows[0];
    return {
      learningEnabled: !!s?.learning_enabled && !!s?.learning_consent_at,
      nightBeforeEnabled: !!s?.nightbefore_enabled,
      nightBeforeTime: s?.nightbefore_time ? String(s.nightbefore_time).slice(0, 5) : "20:30",
      nightBeforeItems: ((s?.nightbefore_items ?? []) as string[]).filter((x): x is NightItem => x in NIGHT_BEFORE_ITEMS),
    };
  });
}

const nightSchema = z.object({
  enabled: z.boolean(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour time, e.g. 20:30"),
  items: z.array(z.enum(Object.keys(NIGHT_BEFORE_ITEMS) as [NightItem, ...NightItem[]])).max(10),
});

export async function saveNightBefore(userId: string, input: unknown): Promise<void> {
  const d = nightSchema.parse(input);
  await withTenant(own(userId), async (tx) => {
    await tx.query(
      `INSERT INTO routine_settings (user_id, nightbefore_enabled, nightbefore_time, nightbefore_items) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id) DO UPDATE SET nightbefore_enabled=$2, nightbefore_time=$3, nightbefore_items=$4, updated_at=now()`,
      [userId, d.enabled, d.time, [...new Set(d.items)]]);
  });
}

/** Turning learning ON is a consent (recorded). Turning it OFF withdraws it (recorded) and stops suggestions immediately. */
export async function setLearning(userId: string, enabled: boolean): Promise<void> {
  await withTenant(own(userId), async (tx) => {
    const prev = (await tx.query("SELECT learning_enabled FROM routine_settings WHERE user_id=$1", [userId])).rows[0];
    await tx.query(
      `INSERT INTO routine_settings (user_id, learning_enabled, learning_consent_at) VALUES ($1,$2, CASE WHEN $2 THEN now() END)
       ON CONFLICT (user_id) DO UPDATE SET learning_enabled=$2, learning_consent_at = CASE WHEN $2 THEN COALESCE(routine_settings.learning_consent_at, now()) ELSE NULL END, updated_at=now()`,
      [userId, enabled]);
    if (enabled && !prev?.learning_enabled) await tx.query("INSERT INTO consents (user_id, kind, version) VALUES ($1,'routine_learning','2026-12')", [userId]);
    if (!enabled && prev?.learning_enabled) await tx.query("INSERT INTO consents (user_id, kind, version) VALUES ($1,'routine_learning_withdrawn','2026-12')", [userId]);
  });
}

// ---------------------------------------------------------------------------
// Learned durations (suggestions only; never applied without approval)
// ---------------------------------------------------------------------------
export async function getSuggestions(userId: string): Promise<DurationSuggestion[]> {
  return withTenant(own(userId), async (tx) => {
    const s = (await tx.query("SELECT learning_enabled, learning_consent_at FROM routine_settings WHERE user_id=$1", [userId])).rows[0];
    if (!s?.learning_enabled || !s.learning_consent_at) return []; // no consent => no learning, no suggestions
    const tasks = (await tx.query("SELECT id, name, minutes, suggestion_dismissed_minutes FROM routine_tasks WHERE user_id=$1 ORDER BY position", [userId])).rows;
    const stats = [];
    for (const t of tasks) {
      const runs = (await tx.query(
        "SELECT actual_seconds FROM routine_task_runs WHERE user_id=$1 AND task_id=$2 AND status='done' AND actual_seconds IS NOT NULL ORDER BY finished_at DESC LIMIT 20", [userId, t.id])).rows;
      stats.push({ taskId: t.id as string, name: t.name as string, plannedMinutes: t.minutes as number, dismissedMinutes: (t.suggestion_dismissed_minutes as number) ?? null, actualSeconds: runs.map((r) => r.actual_seconds as number) });
    }
    return suggestDurations(stats);
  });
}

/** Applies the SERVER-computed suggestion (a client-supplied number is never trusted). */
export async function acceptSuggestion(userId: string, taskId: string): Promise<number> {
  const s = (await getSuggestions(userId)).find((x) => x.taskId === taskId);
  if (!s) throw new AppError("There is no suggestion for that activity any more.", 404);
  await withTenant(own(userId), (tx) => tx.query("UPDATE routine_tasks SET minutes=$3, suggestion_dismissed_minutes=NULL WHERE id=$1 AND user_id=$2", [taskId, userId, s.suggestedMinutes]));
  return s.suggestedMinutes;
}
export async function dismissSuggestion(userId: string, taskId: string): Promise<void> {
  const s = (await getSuggestions(userId)).find((x) => x.taskId === taskId);
  if (!s) return;
  await withTenant(own(userId), (tx) => tx.query("UPDATE routine_tasks SET suggestion_dismissed_minutes=$3 WHERE id=$1 AND user_id=$2", [taskId, userId, s.suggestedMinutes]));
}

// ---------------------------------------------------------------------------
// Sessions (one per local day)
// ---------------------------------------------------------------------------
interface RunRow {
  id: string; task_id: string | null; position: number; name: string; planned_minutes: number; extra_minutes: number;
  is_optional: boolean; is_essential: boolean; reminder: boolean; status: CoachTask["status"]; skipped_by: string | null;
  started_at: Date | null; finished_at: Date | null; paused_at: Date | null; paused_seconds: number; actual_seconds: number | null;
}
interface SessionRow {
  id: string; local_date: string; status: "planned" | "active" | "ready" | "completed" | "abandoned"; started_at: Date | null; ready_at: Date | null; left_at: Date | null;
  recommended_leave_at: Date | null; arrive_by: Date | null; journey_minutes: number | null; journey_basis: string | null; estimated_arrival_at: Date | null;
  arrival_status: string | null; left_on_time: boolean | null; reported_arrival_at: Date | null; reported_on_time: boolean | null; corrected_at: Date | null; notes: string | null;
}

const toCoachTask = (r: RunRow): CoachTask => ({
  id: r.id, name: r.name, minutes: r.planned_minutes, extraMinutes: r.extra_minutes, optional: r.is_optional, essential: r.is_essential,
  status: r.status, startedAt: r.started_at, finishedAt: r.finished_at, pausedAt: r.paused_at, pausedSeconds: r.paused_seconds,
});

const dateOnly = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

async function loadRuns(tx: Tx, sessionId: string): Promise<RunRow[]> {
  return (await tx.query("SELECT * FROM routine_task_runs WHERE session_id=$1 ORDER BY position", [sessionId])).rows as RunRow[];
}

/** Past sessions that were never finished are marked abandoned (lazily, no judgement). */
async function closeStale(tx: Tx, userId: string, todayKey: string) {
  await tx.query("UPDATE routine_sessions SET status='abandoned' WHERE user_id=$1 AND local_date < $2 AND status IN ('planned','active','ready')", [userId, todayKey]);
}

async function snapshotRuns(tx: Tx, userId: string, sessionId: string, routine: Routine) {
  await tx.query("DELETE FROM routine_task_runs WHERE session_id=$1", [sessionId]);
  for (const [i, t] of routine.tasks.entries()) {
    await tx.query(
      `INSERT INTO routine_task_runs (session_id, user_id, task_id, position, name, planned_minutes, is_optional, is_essential, reminder)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [sessionId, userId, t.id, i, t.name, t.minutes, t.optional, t.essential, t.reminder]);
  }
}

const signature = (xs: { id: string | null; minutes: number; optional: boolean; essential: boolean; name: string }[]) =>
  xs.map((x) => `${x.id}|${x.minutes}|${x.optional}|${x.essential}|${x.name}`).join(";");

/** Finds today's session or creates it, snapshotting the routine. While still 'planned', routine edits refresh the snapshot; once started it is frozen. */
async function getOrCreateSession(tx: Tx, userId: string, dateKey: string, routine: Routine): Promise<{ session: SessionRow; runs: RunRow[] }> {
  let s = (await tx.query("SELECT * FROM routine_sessions WHERE user_id=$1 AND local_date=$2 FOR UPDATE", [userId, dateKey])).rows[0] as SessionRow | undefined;
  if (!s) {
    s = (await tx.query("INSERT INTO routine_sessions (user_id, routine_id, local_date) VALUES ($1,$2,$3) RETURNING *", [userId, routine.id, dateKey])).rows[0] as SessionRow;
    await snapshotRuns(tx, userId, s.id, routine);
  } else if (s.status === "planned") {
    const runs = await loadRuns(tx, s.id);
    if (signature(runs.map((r) => ({ id: r.task_id, minutes: r.planned_minutes, optional: r.is_optional, essential: r.is_essential, name: r.name })))
        !== signature(routine.tasks.map((t) => ({ id: t.id, minutes: t.minutes, optional: t.optional, essential: t.essential, name: t.name })))) {
      await snapshotRuns(tx, userId, s.id, routine);
    }
  }
  return { session: s, runs: await loadRuns(tx, s.id) };
}

// ---------------------------------------------------------------------------
// The coach view
// ---------------------------------------------------------------------------
export interface TaskView {
  id: string; name: string; minutes: number; extraMinutes: number; optional: boolean; essential: boolean; reminder: boolean;
  status: CoachTask["status"]; skippedBy: string | null; startedAt: Date | null; pausedAt: Date | null; pausedSeconds: number;
  remainingSeconds: number; overtimeSeconds: number; plannedStart: Date | null; plannedEnd: Date | null;
}
export type CoachState = "not_enabled" | "no_routine" | "no_commute" | "not_a_working_day" | "after_arrival" | "ready";

export interface CoachView {
  state: CoachState;
  message: string | null;
  serverNow: Date;
  session: { id: string; status: SessionRow["status"]; startedAt: Date | null; readyAt: Date | null; leftAt: Date | null; leftOnTime: boolean | null; estimatedArrivalAt: Date | null; reportedArrivalAt: Date | null; reportedOnTime: boolean | null } | null;
  tasks: TaskView[];
  routineStart: Date | null;
  leaveAt: Date | null;
  arriveBy: Date | null;
  bufferMinutes: number;
  journeyMinutes: number | null;
  progress: Progress | null;
  arrival: ArrivalAssessment | null;
  recovery: Recovery | null;
  commute: { basis: string; status: string; notes: string[]; messages: string[]; yourLines: TodayPlan["yourLines"]; attribution: string; freshness: string; lastSuccessAt: Date | null; plannerNote: string | null } | null;
  /** Shown when the routine start has moved because the commute changed. */
  note: string | null;
}

const empty = (state: CoachState, message: string | null, now: Date): CoachView => ({
  state, message, serverNow: now, session: null, tasks: [], routineStart: null, leaveAt: null, arriveBy: null, bufferMinutes: 0, journeyMinutes: null, progress: null, arrival: null, recovery: null, commute: null, note: null,
});

export async function getCoachView(userId: string, adapter: TransportAdapter | null, now: Date = new Date()): Promise<CoachView> {
  if (!(await coachEnabled(userId))) return empty("not_enabled", "The morning routine coach is not included in your organisation's plan.", now);
  const plan = await getTodayPlan(userId, adapter, now);
  const routine = await getRoutine(userId);
  if (!routine || routine.tasks.length === 0) return empty("no_routine", "Build your routine to get started.", now);
  if (plan.state === "not_configured") return empty("no_commute", plan.message, now);
  if (plan.state === "not_a_working_day") return empty("not_a_working_day", "Today is not one of your working days.", now);
  if (plan.state === "after_arrival") return empty("after_arrival", plan.message, now);
  const res = plan.result;
  if (!res || !res.recommendedDeparture || res.journeyMinutes === null || !plan.arriveBy) {
    return empty("no_commute", "Add your typical journey time (or turn on live journey planning) so we can work out when to start.", now);
  }

  const tz = "Europe/London";
  const dateKey = localDateKey(now, tz);
  const { session, runs } = await withTenant(own(userId), async (tx) => {
    await closeStale(tx, userId, dateKey);
    return getOrCreateSession(tx, userId, dateKey, routine);
  });

  const tasks = runs.map(toCoachTask);
  const leaveAt = res.recommendedDeparture;
  const { routineStart, slots } = planBackwards(tasks, leaveAt);
  const p = progress(tasks, now);
  const arrival = assessArrival({
    now, arriveBy: plan.arriveBy, bufferMinutes: plan.bufferMinutes ?? 0,
    journeyMinutes: res.journeyMinutes, projectedReadyAt: session.status === "completed" || session.status === "abandoned" ? (session.left_at ?? p.projectedReadyAt) : p.projectedReadyAt,
    unreflectedDisruption: false, timeZone: tz,
  });
  const recovery = ["planned", "active"].includes(session.status) ? recover({ now, tasks, leaveAt, arriveBy: plan.arriveBy, journeyMinutes: res.journeyMinutes, timeZone: tz }) : null;

  const views: TaskView[] = runs.map((r) => {
    const t = toCoachTask(r);
    const slot = slots.find((s) => s.id === r.id);
    const cd = r.status === "active" ? countdown(t, now) : null;
    return {
      id: r.id, name: r.name, minutes: r.planned_minutes, extraMinutes: r.extra_minutes, optional: r.is_optional, essential: r.is_essential, reminder: r.reminder,
      status: r.status, skippedBy: r.skipped_by, startedAt: r.started_at, pausedAt: r.paused_at, pausedSeconds: r.paused_seconds,
      remainingSeconds: cd ? cd.remainingSeconds : (r.planned_minutes + r.extra_minutes) * 60, overtimeSeconds: cd ? cd.overtimeSeconds : 0,
      plannedStart: slot?.start ?? null, plannedEnd: slot?.end ?? null,
    };
  });

  const notes: string[] = [];
  if (res.basis === "live_journey" && p.projectedReadyAt.getTime() > leaveAt.getTime() && session.status !== "completed") {
    notes.push("Your journey time comes from a live plan for your recommended departure. Leaving later may change it, so check again before you go.");
  }
  return {
    state: "ready", message: null, serverNow: now,
    session: { id: session.id, status: session.status, startedAt: session.started_at, readyAt: session.ready_at, leftAt: session.left_at, leftOnTime: session.left_on_time, estimatedArrivalAt: session.estimated_arrival_at, reportedArrivalAt: session.reported_arrival_at, reportedOnTime: session.reported_on_time },
    tasks: views, routineStart, leaveAt, arriveBy: plan.arriveBy, bufferMinutes: plan.bufferMinutes ?? 0, journeyMinutes: res.journeyMinutes, progress: p, arrival, recovery,
    commute: { basis: res.basis, status: res.status, notes: [...res.notes, ...notes], messages: res.messages, yourLines: plan.yourLines, attribution: plan.attribution, freshness: plan.freshness, lastSuccessAt: plan.lastSuccessAt, plannerNote: plan.plannerNote },
    note: null,
  };
}

// ---------------------------------------------------------------------------
// Session actions. Each re-reads the live plan so what is recorded reflects the real situation.
// ---------------------------------------------------------------------------
type Action = "start" | "pause" | "resume" | "complete" | "skip" | "extend" | "skip_selected" | "leave";
export interface ActionInput {
  extraMinutes?: number; confirmEssential?: boolean; taskIds?: string[]; confirmLeaveWithRemaining?: boolean;
  /** The task the person is looking at. Complete/skip/extend must name it, so a double-tap can never act on the NEXT task by accident. */
  expectTaskId?: string;
}

async function advance(tx: Tx, sessionId: string, now: Date): Promise<void> {
  const runs = await loadRuns(tx, sessionId);
  if (runs.some((r) => r.status === "active")) return;
  const next = runs.find((r) => r.status === "pending");
  if (next) {
    await tx.query("UPDATE routine_task_runs SET status='active', started_at=$2 WHERE id=$1", [next.id, now]);
  } else {
    await tx.query("UPDATE routine_sessions SET status='ready', ready_at=$2 WHERE id=$1 AND status='active'", [sessionId, now]);
  }
}

export async function performAction(userId: string, adapter: TransportAdapter | null, action: Action, input: ActionInput = {}, now: Date = new Date()): Promise<void> {
  const view = await getCoachView(userId, adapter, now);
  if (view.state !== "ready" || !view.session) throw new AppError(view.message ?? "The coach is not available right now.", 409);
  const sid = view.session.id;

  await withTenant(own(userId), async (tx) => {
    const s = (await tx.query("SELECT * FROM routine_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE", [sid, userId])).rows[0] as SessionRow;
    const runs = await loadRuns(tx, sid);
    const active = runs.find((r) => r.status === "active");
    const need = (cond: boolean, msg: string) => { if (!cond) throw new AppError(msg, 409); };
    // Stale-click guard (QA DEF-017): the active task must be the one the person was looking at.
    if (["complete", "skip", "extend", "pause", "resume"].includes(action) && active) {
      if (action !== "pause" && action !== "resume" && !input.expectTaskId) throw new AppError("Missing activity reference.", 400);
      if (input.expectTaskId && input.expectTaskId !== active.id) throw new AppError("That activity has already moved on. Your screen has been refreshed.", 409);
    }

    if (action === "start") {
      need(s.status === "planned", "Your routine has already started.");
      await tx.query(
        `UPDATE routine_sessions SET status='active', started_at=$2, recommended_leave_at=$3, arrive_by=$4, journey_minutes=$5, journey_basis=$6 WHERE id=$1`,
        [sid, now, view.leaveAt, view.arriveBy, view.journeyMinutes, view.commute?.basis ?? null]);
      await advance(tx, sid, now);
      return;
    }
    need(s.status === "active" || s.status === "ready" || (action === "leave" && s.status === "planned"), "Start your routine first.");

    if (action === "pause") {
      need(!!active && !active.paused_at, "Nothing to pause.");
      await tx.query("UPDATE routine_task_runs SET paused_at=$2 WHERE id=$1", [active!.id, now]);
    } else if (action === "resume") {
      need(!!active && !!active.paused_at, "Nothing to resume.");
      await tx.query("UPDATE routine_task_runs SET paused_seconds = paused_seconds + $2, paused_at = NULL WHERE id=$1", [active!.id, Math.max(Math.round((now.getTime() - active!.paused_at!.getTime()) / 1000), 0)]);
    } else if (action === "complete") {
      need(!!active, "There is no activity in progress.");
      const t = toCoachTask(active!);
      const cd = countdown(t, now);
      await tx.query("UPDATE routine_task_runs SET status='done', finished_at=$2, paused_at=NULL, paused_seconds = paused_seconds + $3, actual_seconds=$4 WHERE id=$1",
        [active!.id, now, active!.paused_at ? Math.max(Math.round((now.getTime() - active!.paused_at.getTime()) / 1000), 0) : 0, cd.elapsedSeconds]);
      await advance(tx, sid, now);
    } else if (action === "skip") {
      need(!!active, "There is no activity in progress.");
      if (active!.is_essential && !input.confirmEssential) throw new AppError("This activity is marked essential (for example a safety check). Please confirm that you want to skip it.", 409);
      await tx.query("UPDATE routine_task_runs SET status='skipped', skipped_by='user', finished_at=$2, paused_at=NULL WHERE id=$1", [active!.id, now]);
      await advance(tx, sid, now);
    } else if (action === "extend") {
      need(!!active, "There is no activity in progress.");
      const add = z.number().int().min(1).max(30).parse(input.extraMinutes);
      need(active!.extra_minutes + add <= 120, "That is a lot of extra time for one activity.");
      await tx.query("UPDATE routine_task_runs SET extra_minutes = extra_minutes + $2 WHERE id=$1", [active!.id, add]);
    } else if (action === "skip_selected") {
      // The recovery proposal: ONLY pending tasks that are optional and not essential, and only those the person ticked.
      const ids = new Set(input.taskIds ?? []);
      need(ids.size > 0, "Choose at least one activity to skip.");
      for (const r of runs.filter((x) => ids.has(x.id))) {
        need(r.status === "pending", `"${r.name}" can no longer be skipped from here.`);
        need(r.is_optional && !r.is_essential, `"${r.name}" is not optional, so it was not skipped.`);
      }
      await tx.query("UPDATE routine_task_runs SET status='skipped', skipped_by='recovery', finished_at=$3 WHERE session_id=$1 AND id = ANY($2) AND status='pending'", [sid, [...ids], now]);
      await advance(tx, sid, now);
    } else if (action === "leave") {
      const remaining = runs.filter((r) => r.status === "pending" || r.status === "active");
      if (remaining.length > 0 && !input.confirmLeaveWithRemaining) {
        throw new AppError(`You still have ${remaining.length} activit${remaining.length === 1 ? "y" : "ies"} to do (${remaining.map((r) => r.name).join(", ")}). Confirm to leave anyway.`, 409);
      }
      if (remaining.length) {
        // explicit, confirmed by the person: the remaining activities are recorded as skipped by them
        await tx.query("UPDATE routine_task_runs SET status='skipped', skipped_by='user', finished_at=$2, paused_at=NULL WHERE session_id=$1 AND status IN ('pending','active')", [sid, now]);
      }
      const recommended = view.leaveAt!;
      const journey = view.journeyMinutes ?? 0;
      const estimated = new Date(now.getTime() + journey * 60_000);
      const onTime = now.getTime() <= recommended.getTime() + LEFT_ON_TIME_TOLERANCE_MIN * 60_000;
      const status = assessArrival({ now, arriveBy: view.arriveBy!, bufferMinutes: view.bufferMinutes, journeyMinutes: journey, projectedReadyAt: now, unreflectedDisruption: false, timeZone: "Europe/London" }).status;
      await tx.query(
        `UPDATE routine_sessions SET status='completed', left_at=$2, ready_at = COALESCE(ready_at, $2), started_at = COALESCE(started_at, $2),
           recommended_leave_at=$3, arrive_by=$4, journey_minutes=$5, journey_basis=$6, estimated_arrival_at=$7, arrival_status=$8, left_on_time=$9 WHERE id=$1`,
        [sid, now, recommended, view.arriveBy, journey, view.commute?.basis ?? null, estimated, status, onTime]);
    }
  });
}

// ---------------------------------------------------------------------------
// Arrival reporting and corrections (self-reported; never "verified")
// ---------------------------------------------------------------------------
const noteSchema = z.string().transform((s) => cleanText(s).trim()).pipe(z.string().max(500, "Keep notes under 500 characters")).nullish().transform((v) => v || null);

export async function reportArrival(userId: string, sessionId: string, input: { onTime: boolean; arrivedAt?: Date | null }): Promise<void> {
  await withTenant(own(userId), async (tx) => {
    const r = await tx.query(
      `UPDATE routine_sessions SET reported_on_time=$3, reported_arrival_at=$4 WHERE id=$1 AND user_id=$2 AND left_at IS NOT NULL`,
      [sessionId, userId, input.onTime, input.arrivedAt ?? null]);
    if (!r.rowCount) throw new AppError("You can report your arrival after you have left home.", 409);
  });
}

/** The person fixes an inaccurate record (e.g. forgot to press Leave). Marked as corrected; originals of estimates stay estimates. */
export async function correctSession(userId: string, sessionId: string, input: { leftOnTime?: boolean | null; reportedOnTime?: boolean | null; notes?: unknown }): Promise<void> {
  const notes = noteSchema.parse(input.notes ?? null);
  await withTenant(own(userId), async (tx) => {
    const r = await tx.query(
      `UPDATE routine_sessions SET left_on_time = CASE WHEN $3::boolean IS NULL AND NOT $4 THEN left_on_time ELSE $3 END,
          reported_on_time = CASE WHEN $5::boolean IS NULL AND NOT $6 THEN reported_on_time ELSE $5 END,
          notes = $7, corrected_at = now()
       WHERE id=$1 AND user_id=$2 AND status IN ('completed','abandoned','ready','active','planned') AND local_date < (now() AT TIME ZONE 'Europe/London')::date + 1`,
      [sessionId, userId, input.leftOnTime ?? null, input.leftOnTime !== undefined, input.reportedOnTime ?? null, input.reportedOnTime !== undefined, notes]);
    if (!r.rowCount) throw new AppError("Record not found", 404);
  });
}

export async function deleteRoutineHistory(userId: string): Promise<number> {
  return withTenant(own(userId), async (tx) => (await tx.query("DELETE FROM routine_sessions WHERE user_id=$1", [userId])).rowCount ?? 0);
}

// ---------------------------------------------------------------------------
// Weekly reports
// ---------------------------------------------------------------------------
export interface SessionSummary {
  id: string; date: string; status: SessionRow["status"]; recommendedLeaveAt: Date | null; leftAt: Date | null; leftOnTime: boolean | null;
  estimatedArrivalAt: Date | null; arriveBy: Date | null; reportedArrivalAt: Date | null; reportedOnTime: boolean | null; corrected: boolean; notes: string | null;
}

async function loadFacts(tx: Tx, userId: string, fromKey: string): Promise<{ facts: SessionFacts[]; summaries: SessionSummary[] }> {
  const rows = (await tx.query("SELECT * FROM routine_sessions WHERE user_id=$1 AND local_date >= $2 ORDER BY local_date DESC", [userId, fromKey])).rows as SessionRow[];
  const facts: SessionFacts[] = [], summaries: SessionSummary[] = [];
  for (const s of rows) {
    const runs = await loadRuns(tx, s.id);
    const done = runs.filter((r) => r.status === "done" && r.actual_seconds !== null);
    const date = dateOnly(s.local_date);
    facts.push({
      date, routineCompleted: s.ready_at !== null && runs.every((r) => r.status === "done" || r.status === "skipped"),
      leftOnTime: s.left_on_time, prepSeconds: done.length ? done.reduce((t, r) => t + (r.actual_seconds ?? 0), 0) : null,
      estimatedOnTime: s.estimated_arrival_at && s.arrive_by ? s.estimated_arrival_at.getTime() <= s.arrive_by.getTime() : null,
      reportedOnTime: s.reported_on_time, corrected: s.corrected_at !== null,
      tasks: runs.map((r) => ({ name: r.name, plannedSeconds: (r.planned_minutes + r.extra_minutes) * 60, actualSeconds: r.actual_seconds, status: r.status })),
    });
    summaries.push({ id: s.id, date, status: s.status, recommendedLeaveAt: s.recommended_leave_at, leftAt: s.left_at, leftOnTime: s.left_on_time, estimatedArrivalAt: s.estimated_arrival_at,
      arriveBy: s.arrive_by, reportedArrivalAt: s.reported_arrival_at, reportedOnTime: s.reported_on_time, corrected: s.corrected_at !== null, notes: s.notes });
  }
  return { facts, summaries };
}

export async function getWeeklyReports(userId: string, now: Date = new Date(), weeks = 4): Promise<{ reports: WeeklyReport[]; recent: SessionSummary[] }> {
  return withTenant(own(userId), async (tx) => {
    const p = (await tx.query("SELECT working_days, timezone FROM commute_profiles WHERE user_id=$1", [userId])).rows[0];
    const workingDays = (p?.working_days as number[]) ?? [1, 2, 3, 4, 5];
    const todayKey = localDateKey(now, (p?.timezone as string) ?? "Europe/London");
    const thisMonday = mondayOf(todayKey);
    const oldest = addDaysKey(thisMonday, -7 * weeks);
    const { facts, summaries } = await loadFacts(tx, userId, oldest);
    const reports: WeeklyReport[] = [];
    let previous: WeeklyReport | null = null;
    for (let w = weeks; w >= 0; w--) {
      const weekStart = addDaysKey(thisMonday, -7 * w);
      const r = buildWeeklyReport({ weekStart, todayKey, workingDays, sessions: facts, previous });
      reports.push(r);
      previous = r;
    }
    return { reports: reports.reverse(), recent: summaries.slice(0, 21) };
  });
}

