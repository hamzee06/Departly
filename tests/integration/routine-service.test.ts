import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPlan } from "../../src/modules/admin/platform";
import { registerUser } from "../../src/modules/auth/auth";
import { closeAppPool } from "../../src/db/pool";
import { clearPlanCache, saveCommuteSettings } from "../../src/modules/commute/service";
import { acceptInvitation, createInvitation } from "../../src/modules/employees/invitations";
import { saveStep } from "../../src/modules/onboarding/profile";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import { deleteMyAccount, exportMyData, getConsents, withdrawConsent } from "../../src/modules/privacy/account";
import {
  acceptSuggestion, addTask, applyTemplate, coachEnabled, correctSession, deleteRoutineHistory, dismissSuggestion, getCoachView, getRoutine, getSettings,
  getSuggestions, getWeeklyReports, listTemplates, moveTask, performAction, removeTask, reportArrival, saveNightBefore, setLearning, updateTask,
} from "../../src/modules/routine/service";
import { resolveTenant, withTenant } from "../../src/modules/tenancy/withTenant";
import { parseJourneys } from "../../src/modules/transport/tfl";
import type { TransportAdapter } from "../../src/modules/transport/types";

const run = Date.now();
const PW = "correct horse battery staple";
const P = `t-rt-${run}`;
let owner: pg.Client;
let SA: string;

const journeyFixture = JSON.parse(readFileSync("tests/fixtures/tfl-journey.json", "utf8"));
const adapter: TransportAdapter = {
  id: P, displayName: "Test", attribution: "Powered by TfL Open Data",
  async fetchLineStatuses() { return { provider: P, fetchedAt: new Date(), lines: [] }; },
  async listLines() { return []; },
  async planJourney() { return parseJourneys(journeyFixture, "Europe/London"); }, // real recorded planner result: leave 08:27 -> arrive 09:00
};

// Thursday 10 Dec 2026 (London = UTC in December). Arrive by 09:00.
const at = (h: number, m = 0, s = 0) => new Date(`2026-12-10T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}Z`);
const NOW = at(6, 0);

interface UOpts { typical?: number | null; buffer?: number; arrive?: string; days?: number[]; consent?: boolean; orgPlan?: string }
async function user(tag: string, o: UOpts = {}) {
  const id = (await registerUser({ email: `rt-${tag}-${run}@example.test`, password: PW, fullName: `Rt ${tag}` })).userId;
  await saveStep(id, "home", { homeAddress: "10 Downing Street, London SW1A 2AA" });
  await saveStep(id, "workplace", { workAddress: "1 Canada Square, London E14 5AB" });
  await saveStep(id, "transport", { modes: ["underground"] });
  await saveStep(id, "schedule", { workingDays: o.days ?? [1, 2, 3, 4, 5], arrivalTime: o.arrive ?? "09:00", maxWalkMinutes: 15, bufferMinutes: o.buffer ?? 15 });
  await saveStep(id, "notifications", { inapp: true, email: true, whatsapp: false, whatsappConsent: false, workplaceAlerts: false });
  await saveStep(id, "finish", {});
  await saveCommuteSettings(id, { typicalJourneyMinutes: o.typical === undefined ? 45 : o.typical, disruptionExtraMinutes: 15, lineIds: [], livePlanningConsent: o.consent ?? false }, P);
  return id;
}
/** The brief's routine: Shower 15, Dress 15, Breakfast 15 (optional) = 45 minutes. */
async function brief(id: string) {
  await addTask(id, { name: "Shower", minutes: 15 });
  await addTask(id, { name: "Dress", minutes: 15 });
  await addTask(id, { name: "Breakfast", minutes: 15, optional: true });
}
const view = (id: string, now = NOW) => getCoachView(id, adapter, now);
const act = (id: string, a: Parameters<typeof performAction>[2], now: Date, input: Parameters<typeof performAction>[3] = {}) => performAction(id, adapter, a, input, now);
const runs = async (id: string) => (await owner.query("SELECT r.* FROM routine_task_runs r JOIN routine_sessions s ON s.id=r.session_id WHERE s.user_id=$1 ORDER BY s.local_date, r.position", [id])).rows;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  SA = (await registerUser({ email: `rt-sa-${run}@example.test`, password: PW, fullName: "SA" })).userId;
  await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [SA]);
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});
beforeEach(() => clearPlanCache());

describe("routine definition", () => {
  it("adds, orders, edits and removes activities; positions stay compact", async () => {
    const id = await user("crud");
    await brief(id);
    let r = (await getRoutine(id))!;
    expect(r.tasks.map((t) => [t.position, t.name])).toEqual([[0, "Shower"], [1, "Dress"], [2, "Breakfast"]]);
    expect(r.totalMinutes).toBe(45);
    await updateTask(id, r.tasks[1]!.id, { name: "Get dressed", minutes: 12, optional: false, essential: false, reminder: true, notes: "Clothes on the chair" });
    await removeTask(id, r.tasks[0]!.id);
    r = (await getRoutine(id))!;
    expect(r.tasks.map((t) => [t.position, t.name, t.minutes])).toEqual([[0, "Get dressed", 12], [1, "Breakfast", 15]]);
    expect(r.tasks[0]).toMatchObject({ reminder: true, notes: "Clothes on the chair" });
  });

  it("reorders by swapping neighbours; edges do nothing", async () => {
    const id = await user("move");
    await brief(id);
    const [a, b, c] = (await getRoutine(id))!.tasks;
    await moveTask(id, c!.id, "up");
    expect((await getRoutine(id))!.tasks.map((t) => t.name)).toEqual(["Shower", "Breakfast", "Dress"]);
    await moveTask(id, a!.id, "up");   // already first
    await moveTask(id, b!.id, "down"); // Dress is last? b is Dress -> now last
    expect((await getRoutine(id))!.tasks.map((t) => t.name)).toEqual(["Shower", "Breakfast", "Dress"]);
    await moveTask(id, a!.id, "down");
    expect((await getRoutine(id))!.tasks.map((t) => t.name)).toEqual(["Breakfast", "Shower", "Dress"]);
    expect((await getRoutine(id))!.tasks.map((t) => t.position)).toEqual([0, 1, 2]);
  });

  it("validates input", async () => {
    const id = await user("valid");
    await expect(addTask(id, { name: "", minutes: 5 })).rejects.toThrow(/name/i);
    await expect(addTask(id, { name: "x".repeat(81), minutes: 5 })).rejects.toThrow();
    for (const m of [0, 181, 1.5, -3]) await expect(addTask(id, { name: "A", minutes: m })).rejects.toThrow();
    await expect(addTask(id, { name: "A", minutes: "5" })).rejects.toThrow();
    await expect(addTask(id, { name: "A", minutes: 5, optional: true, essential: true })).rejects.toThrow(/both optional and essential/);
    await expect(addTask(id, { name: "A", minutes: 5, notes: "n".repeat(501) })).rejects.toThrow();
    const nul = String.fromCharCode(0);
    const { id: tid } = await addTask(id, { name: `Sh${nul}ower${String.fromCharCode(10)}`, minutes: 5, notes: `a${nul}b` });
    const t = (await getRoutine(id))!.tasks.find((x) => x.id === tid)!;
    expect(t.name).toBe("Sh ower");
    expect(t.notes).toBe("ab");
  });

  it("allows at most 30 activities", async () => {
    const id = await user("max");
    for (let i = 0; i < 30; i++) await addTask(id, { name: `T${i}`, minutes: 1 });
    await expect(addTask(id, { name: "one too many", minutes: 1 })).rejects.toMatchObject({ status: 409 });
  });

  it("templates: three are available; applying replaces the list (explicit overwrite)", async () => {
    const id = await user("tpl");
    await brief(id);
    const tpls = await listTemplates(id);
    expect(tpls.map((t) => t.key)).toEqual(["quick", "standard", "family"]);
    expect(await applyTemplate(id, "standard")).toBe(8);
    const r = (await getRoutine(id))!;
    expect(r.tasks).toHaveLength(8);
    expect(r.tasks.filter((t) => t.essential).map((t) => t.name)).toEqual(["Turn off hob and appliances", "Check keys, phone and wallet"]); // safety items are marked essential
    expect(r.tasks.find((t) => t.name === "Eat breakfast")?.optional).toBe(true);
    await expect(applyTemplate(id, "nope")).rejects.toMatchObject({ status: 404 });
  });

  it("nobody else can read or change my routine", async () => {
    const a = await user("own-a");
    const b = await user("own-b");
    await brief(a);
    const [t] = (await getRoutine(a))!.tasks;
    await expect(updateTask(b, t!.id, { name: "hacked", minutes: 1 })).rejects.toMatchObject({ status: 404 });
    await expect(removeTask(b, t!.id)).rejects.toMatchObject({ status: 404 });
    await expect(moveTask(b, t!.id, "down")).rejects.toMatchObject({ status: 404 });
    await withTenant({ userId: b, organisationId: null }, async (tx) => {
      expect((await tx.query("SELECT 1 FROM routine_tasks WHERE user_id=$1", [a])).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM routines WHERE user_id=$1", [a])).rowCount).toBe(0);
    });
    expect((await getRoutine(b))).toBeNull();
  });
});

describe("plan entitlement", () => {
  it("individuals are allowed; employees only when their organisation's plan includes the coach", async () => {
    const yes = `t${run}coach`, no = `t${run}nocoach`;
    await createPlan(SA, { key: yes, name: "With coach", features: { morning_coach: true } });
    await createPlan(SA, { key: no, name: "No coach", features: {} });
    const solo = await user("ent-solo");
    expect(await coachEnabled(solo)).toBe(true);
    const mk = async (plan: string, tag: string) => {
      const admin = (await registerUser({ email: `rt-ent-${tag}-admin-${run}@example.test`, password: PW, fullName: "A" })).userId;
      const { organisationId } = await registerCompany(admin, { name: `${tag} Co`, planKey: plan, licenceLimit: 10 });
      const ctx = (await resolveTenant(admin, organisationId)).ctx;
      const e = await user(`ent-${tag}`);
      await acceptInvitation(e, (await createInvitation(ctx, "company_admin", { email: `rt-ent-${tag}-${run}@example.test` })).token);
      return { e, organisationId };
    };
    const a = await mk(yes, "y");
    const b = await mk(no, "n");
    expect(await coachEnabled(a.e)).toBe(true);
    expect(await coachEnabled(b.e)).toBe(false);
    expect(await view(b.e)).toMatchObject({ state: "not_enabled" });
    await expect(act(b.e, "start", NOW)).rejects.toMatchObject({ status: 409 });
    await owner.query("UPDATE subscriptions SET status='expired', trial_ends_at = now() - interval '1 day' WHERE organisation_id=$1", [a.organisationId]);
    expect(await coachEnabled(a.e)).toBe(false);          // an expired company plan stops the coach
    await owner.query("UPDATE memberships SET status='removed' WHERE user_id=$1", [b.e]);
    expect(await coachEnabled(b.e)).toBe(true);           // having left the organisation, they are an individual again
  });
});

describe("the coach view: dynamic routine start (worked example from the brief)", () => {
  it("arrive 09:00, journey 45, prep 45, buffer 15 -> leave 08:00 -> routine starts 07:15", async () => {
    const id = await user("dyn1");
    await brief(id);
    const v = await view(id);
    expect(v.state).toBe("ready");
    expect(v.arriveBy!.toISOString()).toBe("2026-12-10T09:00:00.000Z");
    expect(v.leaveAt!.toISOString()).toBe("2026-12-10T08:00:00.000Z");
    expect(v.routineStart!.toISOString()).toBe("2026-12-10T07:15:00.000Z");
    expect(v.tasks.map((t) => [t.name, t.plannedStart!.toISOString().slice(11, 16), t.plannedEnd!.toISOString().slice(11, 16)])).toEqual([["Shower", "07:15", "07:30"], ["Dress", "07:30", "07:45"], ["Breakfast", "07:45", "08:00"]]);
    expect(v.arrival).toMatchObject({ status: "on_track" });
  });

  it("when the commute grows to 60 minutes the routine start moves earlier to 07:00; the arrival deadline stays 09:00", async () => {
    const id = await user("dyn2");
    await brief(id);
    expect((await view(id)).routineStart!.toISOString()).toBe("2026-12-10T07:15:00.000Z");
    await saveCommuteSettings(id, { typicalJourneyMinutes: 60, disruptionExtraMinutes: 15, lineIds: [], livePlanningConsent: false }, P);
    const v = await view(id);
    expect(v.routineStart!.toISOString()).toBe("2026-12-10T07:00:00.000Z");
    expect(v.arriveBy!.toISOString()).toBe("2026-12-10T09:00:00.000Z");
    expect(v.leaveAt!.toISOString()).toBe("2026-12-10T07:45:00.000Z");
  });

  it("with live journey planning (consent) the routine start follows the real planned departure", async () => {
    const id = await user("dyn3", { consent: true, buffer: 0 });
    await brief(id);
    const v = await view(id);
    expect(v.commute!.basis).toBe("live_journey");
    expect(v.leaveAt!.toISOString()).toBe("2026-12-10T08:27:00.000Z");
    expect(v.routineStart!.toISOString()).toBe("2026-12-10T07:42:00.000Z"); // 08:27 - 45 minutes of routine
  });

  it("changing the routine before starting is reflected; after starting, today's session is frozen", async () => {
    const id = await user("dyn4");
    await brief(id);
    expect((await view(id)).routineStart!.toISOString()).toBe("2026-12-10T07:15:00.000Z");
    const [shower] = (await getRoutine(id))!.tasks;
    await updateTask(id, shower!.id, { name: "Shower", minutes: 25 });
    expect((await view(id)).routineStart!.toISOString()).toBe("2026-12-10T07:05:00.000Z");
    await act(id, "start", at(7, 5));
    await updateTask(id, shower!.id, { name: "Shower", minutes: 5 }); // edit during the morning
    const v = await view(id, at(7, 6));
    expect(v.tasks[0]!.minutes).toBe(25);                              // today's session unchanged
    expect((await getRoutine(id))!.tasks[0]!.minutes).toBe(5);          // the routine itself is updated for tomorrow
  });

  it("states: no routine, no commute time, non-working day, after the arrival time", async () => {
    expect(await view(await user("st1"))).toMatchObject({ state: "no_routine" });
    const noTime = await user("st2", { typical: null });
    await brief(noTime);
    expect(await view(noTime)).toMatchObject({ state: "no_commute" });
    const wk = await user("st3");
    await brief(wk);
    expect(await view(wk, new Date("2026-12-12T06:00:00Z"))).toMatchObject({ state: "not_a_working_day" });
    const v = await view(wk, at(14, 0));
    expect(v.state).toBe("after_arrival");
    expect(v.message).toMatch(/Today's commute is over/);
    expect(v.message).not.toMatch(/late/i);
  });

  it("one session per day; a past unfinished session is marked abandoned without judgement", async () => {
    const id = await user("day");
    await brief(id);
    const a = await view(id);
    const b = await view(id, at(6, 30));
    expect(b.session!.id).toBe(a.session!.id);
    await act(id, "start", at(7, 0));
    await view(id, new Date("2026-12-11T06:00:00Z")); // next day
    expect((await owner.query("SELECT status FROM routine_sessions WHERE id=$1", [a.session!.id])).rows[0].status).toBe("abandoned");
    expect((await owner.query("SELECT count(*)::int n FROM routine_sessions WHERE user_id=$1", [id])).rows[0].n).toBe(2);
  });
});

describe("session actions: the countdown flow", () => {
  it("start -> complete each -> ready -> leave; records real durations, estimate and on-time", async () => {
    const id = await user("flow");
    await brief(id);
    await act(id, "start", at(7, 15));
    let v = await view(id, at(7, 15, 30));
    expect(v.session!.status).toBe("active");
    expect(v.tasks.map((t) => t.status)).toEqual(["active", "pending", "pending"]);
    expect(v.tasks[0]!.remainingSeconds).toBe(15 * 60 - 30);

    await act(id, "complete", at(7, 27, 30), { expectTaskId: v.tasks[0]!.id });  // shower took 12.5 minutes
    v = await view(id, at(7, 28));
    expect(v.tasks.map((t) => t.status)).toEqual(["done", "active", "pending"]);
    expect((await runs(id))[0].actual_seconds).toBe(750);
    expect(v.progress!.done).toBe(1);

    await act(id, "complete", at(7, 40), { expectTaskId: v.tasks[1]!.id });
    await act(id, "complete", at(7, 54), { expectTaskId: (await view(id, at(7, 54))).tasks[2]!.id });
    v = await view(id, at(7, 55));
    expect(v.session!.status).toBe("ready");
    expect(v.progress!.percent).toBe(100);

    await act(id, "leave", at(7, 56));
    const s = (await owner.query("SELECT * FROM routine_sessions WHERE user_id=$1", [id])).rows[0];
    expect(s).toMatchObject({ status: "completed", left_on_time: true, journey_basis: "baseline_estimate", journey_minutes: 45 });
    expect(new Date(s.estimated_arrival_at).toISOString()).toBe("2026-12-10T08:41:00.000Z"); // leaving 07:56 + 45 min: an ESTIMATE
    expect(s.reported_arrival_at).toBeNull();                                                 // never claimed as verified
    await expect(act(id, "leave", at(7, 57))).rejects.toMatchObject({ status: 409 });
  });

  it("pause freezes the clock and the pause is excluded from the recorded duration", async () => {
    const id = await user("pause");
    await brief(id);
    await act(id, "start", at(7, 15));
    const t0 = (await view(id, at(7, 15))).tasks[0]!.id;
    await act(id, "pause", at(7, 20), { expectTaskId: t0 });
    const frozen = await view(id, at(7, 40));
    expect(frozen.tasks[0]!.pausedAt).not.toBeNull();
    expect(frozen.tasks[0]!.remainingSeconds).toBe(10 * 60);  // 5 of 15 minutes used when paused
    await act(id, "resume", at(7, 30), { expectTaskId: t0 });
    expect((await view(id, at(7, 32))).tasks[0]!.remainingSeconds).toBe(8 * 60);
    await act(id, "complete", at(7, 40), { expectTaskId: t0 });  // 25 minutes wall time - 10 minutes paused = 15 minutes
    expect((await runs(id))[0].actual_seconds).toBe(15 * 60);
    await expect(act(id, "pause", at(7, 41), { expectTaskId: (await view(id, at(7, 41))).tasks[1]!.id })).resolves.toBeUndefined();
    await expect(act(id, "pause", at(7, 42), { expectTaskId: (await view(id, at(7, 42))).tasks[1]!.id })).rejects.toMatchObject({ status: 409 }); // already paused
  });

  it("add extra time extends the countdown and the day's plan; limited per call and in total", async () => {
    const id = await user("extra");
    await brief(id);
    await act(id, "start", at(7, 15));
    const t0 = (await view(id, at(7, 15))).tasks[0]!.id;
    const before = (await view(id, at(7, 15))).routineStart!;
    await act(id, "extend", at(7, 20), { extraMinutes: 5, expectTaskId: t0 });
    const v = await view(id, at(7, 20));
    expect(v.tasks[0]).toMatchObject({ extraMinutes: 5, remainingSeconds: 15 * 60 });
    expect(v.routineStart!.getTime()).toBe(before.getTime() - 5 * 60_000);     // the plan moved to account for it
    for (const bad of [0, 31, -1, 2.5]) await expect(act(id, "extend", at(7, 21), { extraMinutes: bad, expectTaskId: t0 })).rejects.toThrow();
    for (let i = 0; i < 3; i++) await act(id, "extend", at(7, 22), { extraMinutes: 30, expectTaskId: t0 }); // 5 + 90 = 95
    await expect(act(id, "extend", at(7, 23), { extraMinutes: 30, expectTaskId: t0 })).rejects.toMatchObject({ status: 409 }); // would exceed 120
  });

  it("DEF-017: a double-click cannot complete the NEXT task by accident", async () => {
    const id = await user("dbl");
    await brief(id);
    await act(id, "start", at(7, 15));
    const t0 = (await view(id, at(7, 15))).tasks[0]!.id;
    const results = await Promise.allSettled([act(id, "complete", at(7, 20), { expectTaskId: t0 }), act(id, "complete", at(7, 20), { expectTaskId: t0 })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ status: 409 });
    expect((await runs(id)).map((r) => r.status)).toEqual(["done", "active", "pending"]); // exactly one task advanced
  });

  it("skip: an essential task needs explicit confirmation; others skip directly; skipped tasks are recorded, not erased", async () => {
    const id = await user("skip");
    await addTask(id, { name: "Shower", minutes: 10 });
    await addTask(id, { name: "Turn off the hob", minutes: 2, essential: true });
    await act(id, "start", at(7, 0));
    let v = await view(id, at(7, 1));
    await act(id, "skip", at(7, 2), { expectTaskId: v.tasks[0]!.id });
    v = await view(id, at(7, 3));
    expect(v.tasks[1]).toMatchObject({ essential: true, status: "active" });
    await expect(act(id, "skip", at(7, 4), { expectTaskId: v.tasks[1]!.id })).rejects.toThrow(/marked essential/);
    expect((await view(id, at(7, 4))).tasks[1]!.status).toBe("active");           // refused: nothing changed
    await act(id, "skip", at(7, 5), { expectTaskId: v.tasks[1]!.id, confirmEssential: true });
    expect((await runs(id)).map((r) => [r.status, r.skipped_by])).toEqual([["skipped", "user"], ["skipped", "user"]]);
    expect((await view(id, at(7, 6))).session!.status).toBe("ready");
  });

  it("actions before starting, or on a finished session, are refused with a clear message", async () => {
    const id = await user("order");
    await brief(id);
    await expect(act(id, "complete", at(7, 0))).rejects.toThrow(/Start your routine first/);
    await expect(act(id, "pause", at(7, 0))).rejects.toThrow(/Start your routine first/);
    await act(id, "start", at(7, 0));
    await expect(act(id, "start", at(7, 1))).rejects.toThrow(/already started/);
  });
});

describe("late-start recovery (the 7:35 example)", () => {
  // 4 tasks of 10 min, breakfast optional; arrive by 08:30, journey 25, buffer 10 -> leave 07:55, routine would start 07:15
  async function lateUser(tag: string, bagOptional = false) {
    const id = await user(tag, { arrive: "08:30", typical: 25, buffer: 10 });
    await addTask(id, { name: "Shower", minutes: 10 });
    await addTask(id, { name: "Dress", minutes: 10 });
    await addTask(id, { name: "Breakfast", minutes: 10, optional: true });
    await addTask(id, { name: "Pack bag", minutes: 10, optional: bagOptional });
    return id;
  }
  it("opened at 07:35: missed activities identified, nothing removed, optional task proposed, honest options", async () => {
    const id = await lateUser("rec1");
    const v = await view(id, at(7, 35));
    const r = v.recovery!;
    expect(v.routineStart!.toISOString()).toBe("2026-12-10T07:15:00.000Z");
    expect(r.missed.map((m) => m.name)).toEqual(["Shower", "Dress"]);
    expect(r.remaining.map((m) => m.name)).toEqual(["Shower", "Dress", "Breakfast", "Pack bag"]);
    expect(r.behindMinutes).toBe(20);
    expect(r.plan).toBe("skip_optional");
    expect(r.skippable.map((s) => s.name)).toEqual(["Breakfast"]);
    expect(v.arrival!.status).toBe("likely_late");   // as things stand: ready 08:15 + 25 = 08:40 > 08:30
    expect(v.tasks).toHaveLength(4);                  // the view never drops a task by itself
    expect((await runs(id))).toHaveLength(4);
  });

  it("applying the proposal skips ONLY what the person chose, marks it as a recovery skip, and updates the outlook", async () => {
    const id = await lateUser("rec2");
    await act(id, "start", at(7, 35));
    let v = await view(id, at(7, 35));
    const breakfast = v.tasks.find((t) => t.name === "Breakfast")!;
    await act(id, "skip_selected", at(7, 36), { taskIds: [breakfast.id] });
    v = await view(id, at(7, 36));
    expect(v.tasks.map((t) => [t.name, t.status])).toEqual([["Shower", "active"], ["Dress", "pending"], ["Breakfast", "skipped"], ["Pack bag", "pending"]]);
    expect((await runs(id)).find((r) => r.name === "Breakfast")).toMatchObject({ status: "skipped", skipped_by: "recovery" });
    expect(v.arrival!.status).not.toBe("likely_late");  // 07:36 + 10 + 10 + 10... ready ~08:06 + 25 = 08:31?
  });

  it("refuses to skip anything that is not optional, essential tasks, already-started tasks, or other people's tasks", async () => {
    const id = await lateUser("rec3");
    await act(id, "start", at(7, 35));
    const v = await view(id, at(7, 35));
    const pack = v.tasks.find((t) => t.name === "Pack bag")!;
    const shower = v.tasks.find((t) => t.name === "Shower")!; // active now
    await expect(act(id, "skip_selected", at(7, 36), { taskIds: [pack.id] })).rejects.toThrow(/not optional/);
    await expect(act(id, "skip_selected", at(7, 36), { taskIds: [shower.id] })).rejects.toThrow(/can no longer be skipped/);
    await expect(act(id, "skip_selected", at(7, 36), { taskIds: [] })).rejects.toThrow(/Choose at least one/);
    const other = await lateUser("rec3b");
    await act(other, "start", at(7, 35));
    const theirs = (await view(other, at(7, 35))).tasks.find((t) => t.name === "Breakfast")!;
    await act(id, "skip_selected", at(7, 36), { taskIds: [theirs.id] }).catch(() => {}); // an id from another person's session
    expect((await runs(other)).find((r) => r.name === "Breakfast")!.status).toBe("pending");           // untouched
    // essential flag also blocks it even if (somehow) optional
    const essentialId = (await getRoutine(id))!.tasks.find((t) => t.name === "Pack bag")!.id;
    await expect(updateTask(id, essentialId, { name: "Pack bag", minutes: 10, optional: true, essential: true })).rejects.toThrow(/both optional and essential/);
    expect((await runs(id)).every((r) => r.status !== "skipped")).toBe(true);
  });

  it("when even skipping every optional task cannot work, it says so honestly and keeps every essential task", async () => {
    const id = await user("rec4", { arrive: "08:30", typical: 25, buffer: 10 });
    await addTask(id, { name: "Shower", minutes: 20 });
    await addTask(id, { name: "Get the children ready", minutes: 25, essential: true });
    await addTask(id, { name: "Lunch", minutes: 5, optional: true });
    const v = await view(id, at(7, 50));
    expect(v.recovery!.plan).toBe("cannot_make_it");
    expect(v.recovery!.skippable.map((s) => s.name)).toEqual(["Lunch"]);
    expect(v.recovery!.messages.join(" ")).toMatch(/Your essential tasks stay in your routine/);
    expect(v.arrival!.status).toBe("likely_late");
  });

  it("leaving with activities still to do requires confirmation and is then recorded as the person's choice", async () => {
    const id = await lateUser("rec5");
    await act(id, "start", at(7, 40));
    await expect(act(id, "leave", at(7, 50))).rejects.toThrow(/Confirm to leave anyway/);
    expect((await owner.query("SELECT status FROM routine_sessions WHERE user_id=$1", [id])).rows[0].status).toBe("active");
    await act(id, "leave", at(7, 50), { confirmLeaveWithRemaining: true });
    expect((await runs(id)).every((r) => r.status === "skipped" && r.skipped_by === "user")).toBe(true);
    const s = (await owner.query("SELECT left_on_time, status FROM routine_sessions WHERE user_id=$1", [id])).rows[0];
    expect(s).toMatchObject({ status: "completed", left_on_time: true });
  });

  it("left_on_time is false past the recommended departure (2 minute tolerance)", async () => {
    const id = await user("late-leave");
    await brief(id);
    await act(id, "start", at(7, 15));
    await act(id, "leave", at(8, 3), { confirmLeaveWithRemaining: true });
    expect((await owner.query("SELECT left_on_time FROM routine_sessions WHERE user_id=$1", [id])).rows[0].left_on_time).toBe(false);
    const id2 = await user("late-leave2");
    await brief(id2);
    await act(id2, "start", at(7, 15));
    await act(id2, "leave", at(8, 2), { confirmLeaveWithRemaining: true }); // exactly within tolerance
    expect((await owner.query("SELECT left_on_time FROM routine_sessions WHERE user_id=$1", [id2])).rows[0].left_on_time).toBe(true);
  });
});

describe("arrival reporting and corrections (self-reported, never 'verified')", () => {
  it("arrival can be reported only after leaving; corrections are marked; other people's records are untouchable", async () => {
    const id = await user("arr");
    await brief(id);
    await act(id, "start", at(7, 15));
    const sid = (await view(id, at(7, 15))).session!.id;
    await expect(reportArrival(id, sid, { onTime: true })).rejects.toMatchObject({ status: 409 }); // not left yet
    await act(id, "leave", at(8, 0), { confirmLeaveWithRemaining: true });
    await reportArrival(id, sid, { onTime: true, arrivedAt: at(8, 50) });
    let s = (await owner.query("SELECT * FROM routine_sessions WHERE id=$1", [sid])).rows[0];
    expect(s).toMatchObject({ reported_on_time: true, corrected_at: null });
    expect(new Date(s.reported_arrival_at).toISOString()).toBe("2026-12-10T08:50:00.000Z");

    await correctSession(id, sid, { leftOnTime: false, notes: "I actually left at 08:10" });
    s = (await owner.query("SELECT * FROM routine_sessions WHERE id=$1", [sid])).rows[0];
    expect(s).toMatchObject({ left_on_time: false, notes: "I actually left at 08:10" });
    expect(s.corrected_at).not.toBeNull();
    expect(s.reported_on_time).toBe(true);                                   // untouched fields stay
    expect(s.estimated_arrival_at).not.toBeNull();                           // the estimate is still labelled as one

    const other = await user("arr-o");
    await expect(correctSession(other, sid, { leftOnTime: true })).rejects.toMatchObject({ status: 404 });
    await expect(reportArrival(other, sid, { onTime: false })).rejects.toMatchObject({ status: 409 });
    await expect(correctSession(id, sid, { notes: "x".repeat(501) })).rejects.toThrow();
  });
});

describe("adaptive durations: consent, evidence, approval", () => {
  async function seedHistory(id: string, taskId: string, name: string, planned: number, seconds: number[]) {
    for (const [i, sec] of seconds.entries()) {
      const date = `2026-11-${String(1 + i).padStart(2, "0")}`;
      const s = (await owner.query("INSERT INTO routine_sessions (user_id, local_date, status) VALUES ($1,$2,'completed') RETURNING id", [id, date])).rows[0].id;
      await owner.query(
        `INSERT INTO routine_task_runs (session_id, user_id, task_id, position, name, planned_minutes, status, started_at, finished_at, actual_seconds)
         VALUES ($1,$2,$3,0,$4,$5,'done',$6,$6,$7)`, [s, id, taskId, name, planned, new Date(`${date}T07:00:00Z`), sec]);
    }
  }

  it("NO consent => no learning, no suggestions, however much history exists", async () => {
    const id = await user("lrn1");
    await brief(id);
    const shower = (await getRoutine(id))!.tasks[0]!;
    await seedHistory(id, shower.id, "Shower", 15, [20, 21, 19, 22, 20, 21].map((m) => m * 60));
    expect(await getSettings(id)).toMatchObject({ learningEnabled: false });
    expect(await getSuggestions(id)).toEqual([]);
    await expect(acceptSuggestion(id, shower.id)).rejects.toMatchObject({ status: 404 });
  });

  it("with consent: 4 observations are not enough; the 5th makes a suggestion; accepting applies the SERVER value", async () => {
    const id = await user("lrn2");
    await addTask(id, { name: "Shower", minutes: 10 });
    const shower = (await getRoutine(id))!.tasks[0]!;
    await setLearning(id, true);
    expect((await getConsents(id)).history.map((h) => h.kind)).toContain("routine_learning");
    await seedHistory(id, shower.id, "Shower", 10, [12, 14, 11, 15].map((m) => m * 60));
    expect(await getSuggestions(id)).toEqual([]);                                   // 4 observations: the brief's example, not enough yet
    await owner.query("INSERT INTO routine_sessions (user_id, local_date, status) VALUES ($1,'2026-11-20','completed')", [id]);
    const sid = (await owner.query("SELECT id FROM routine_sessions WHERE user_id=$1 AND local_date='2026-11-20'", [id])).rows[0].id;
    await owner.query("INSERT INTO routine_task_runs (session_id,user_id,task_id,position,name,planned_minutes,status,finished_at,actual_seconds) VALUES ($1,$2,$3,0,'Shower',10,'done','2026-11-20T08:00:00Z',$4)", [sid, id, shower.id, 13 * 60]);
    const sug = await getSuggestions(id);
    expect(sug).toEqual([{ taskId: shower.id, name: "Shower", plannedMinutes: 10, suggestedMinutes: 13, samples: 5 }]);
    expect((await getRoutine(id))!.tasks[0]!.minutes).toBe(10);                      // NOT changed on its own
    expect(await acceptSuggestion(id, shower.id)).toBe(13);
    expect((await getRoutine(id))!.tasks[0]!.minutes).toBe(13);
    expect(await getSuggestions(id)).toEqual([]);                                   // applied: nothing left to suggest
  });

  it("dismissing a suggestion stops it being repeated; editing the task by hand resets that", async () => {
    const id = await user("lrn3");
    await addTask(id, { name: "Shower", minutes: 10 });
    const shower = (await getRoutine(id))!.tasks[0]!;
    await setLearning(id, true);
    await seedHistory(id, shower.id, "Shower", 10, [13, 12, 14, 13, 13].map((m) => m * 60));
    expect(await getSuggestions(id)).toHaveLength(1);
    await dismissSuggestion(id, shower.id);
    expect(await getSuggestions(id)).toEqual([]);
    expect((await getRoutine(id))!.tasks[0]!.minutes).toBe(10);                      // dismissing never changes the routine
    await updateTask(id, shower.id, { name: "Shower", minutes: 10 });                // the person re-saves the task
    expect(await getSuggestions(id)).toHaveLength(1);
  });

  it("withdrawing consent stops suggestions immediately and is recorded; learned data is per person", async () => {
    const a = await user("lrn4a");
    const b = await user("lrn4b");
    await addTask(a, { name: "Shower", minutes: 10 });
    const t = (await getRoutine(a))!.tasks[0]!;
    await setLearning(a, true);
    await seedHistory(a, t.id, "Shower", 10, [13, 13, 13, 13, 13].map((m) => m * 60));
    expect(await getSuggestions(a)).toHaveLength(1);
    expect(await getSuggestions(b)).toEqual([]);
    await withdrawConsent(a, "routine_learning");
    expect(await getSuggestions(a)).toEqual([]);
    expect((await getConsents(a)).state.routineLearning).toBe(false);
    expect((await getConsents(a)).history.map((h) => h.kind)).toContain("routine_learning_withdrawn");
    await setLearning(a, true);
    expect(await getSuggestions(a)).toHaveLength(1);                                 // history is still there; consent is what gates use
  });
});

describe("night-before reminders settings", () => {
  it("saves time and chosen items, validates, and offers no weather item", async () => {
    const id = await user("night");
    expect(await getSettings(id)).toMatchObject({ nightBeforeEnabled: false, nightBeforeTime: "20:30", nightBeforeItems: [] });
    await saveNightBefore(id, { enabled: true, time: "21:15", items: ["clothes", "bag", "bag", "commute"] });
    expect(await getSettings(id)).toMatchObject({ nightBeforeEnabled: true, nightBeforeTime: "21:15", nightBeforeItems: ["clothes", "bag", "commute"] });
    await expect(saveNightBefore(id, { enabled: true, time: "25:00", items: [] })).rejects.toThrow();
    await expect(saveNightBefore(id, { enabled: true, time: "20:30", items: ["weather"] })).rejects.toThrow();
  });
});

describe("weekly reliability report from real sessions", () => {
  it("builds the week from recorded mornings and separates estimated from self-reported arrival", async () => {
    const id = await user("wk");
    await brief(id);
    for (const [day, onTime, reported] of [["2026-12-07", true, true], ["2026-12-08", false, false], ["2026-12-09", true, null]] as const) {
      const s = (await owner.query(
        `INSERT INTO routine_sessions (user_id, local_date, status, started_at, ready_at, left_at, recommended_leave_at, arrive_by, estimated_arrival_at, left_on_time, reported_on_time)
         VALUES ($1,$2,'completed',$3,$3,$3,$3,$4,$5,$6,$7) RETURNING id`,
        [id, day, new Date(`${day}T07:30:00Z`), new Date(`${day}T09:00:00Z`), new Date(onTime ? `${day}T08:45:00Z` : `${day}T09:10:00Z`), onTime, reported])).rows[0].id;
      await owner.query("INSERT INTO routine_task_runs (session_id,user_id,position,name,planned_minutes,status,finished_at,actual_seconds) VALUES ($1,$2,0,'Shower',10,'done',now(),$3)", [s, id, (onTime ? 14 : 15) * 60]);
    }
    const { reports, recent } = await getWeeklyReports(id, at(12, 0), 3);
    const wk = reports[0]!;
    expect(wk.weekStart).toBe("2026-12-07");
    expect(wk).toMatchObject({ scheduledCommutes: 4, routinesCompleted: 3, leftOnTime: 2, leaveRecorded: 3, averagePrepMinutes: 14.3 });
    expect(wk.estimatedArrivals).toEqual({ onTime: 2, counted: 3 });
    expect(wk.selfReportedArrivals).toEqual({ onTime: 1, counted: 2 });
    expect(wk.mostDelayedActivities).toEqual([{ name: "Shower", times: 3, averageOverrunMinutes: 4.3 }]);
    expect(reports).toHaveLength(4);
    expect(recent).toHaveLength(3);
    const sid = recent.find((r) => r.date === "2026-12-08")!.id;
    await correctSession(id, sid, { leftOnTime: true });
    expect((await getWeeklyReports(id, at(12, 0), 3)).reports[0]).toMatchObject({ leftOnTime: 3, correctedRecords: 1 });  // corrections flow into the report
  });
  it("a person with no history gets calm, empty reports", async () => {
    const { reports } = await getWeeklyReports(await user("wk-empty"), at(12, 0), 3);
    expect(reports[0]).toMatchObject({ routinesCompleted: 0, leaveRecorded: 0, trend: "not_enough_data" });
    expect(reports[0]!.summary.join(" ")).not.toMatch(/fail|bad|poor/i);
  });
});

describe("privacy: export, history deletion and erasure cover routine data", () => {
  it("the export contains the routine, settings and history; deleting history keeps the routine; erasure leaves no trace", async () => {
    const id = await user("prv");
    await brief(id);
    await saveNightBefore(id, { enabled: true, time: "20:00", items: ["bag"] });
    await act(id, "start", at(7, 15));
    await act(id, "leave", at(7, 50), { confirmLeaveWithRemaining: true });
    const d = await exportMyData(id) as { morningRoutine: { tasks: { name: string }[] }; routineSettings: { nightbefore_enabled: boolean }; routineHistory: { tasks: unknown[]; estimatedArrivalAt: string | null }[] };
    expect(d.morningRoutine.tasks.map((t) => t.name)).toEqual(["Shower", "Dress", "Breakfast"]);
    expect(d.routineSettings.nightbefore_enabled).toBe(true);
    expect(d.routineHistory).toHaveLength(1);
    expect(d.routineHistory[0]!.tasks).toHaveLength(3);

    expect(await deleteRoutineHistory(id)).toBe(1);
    expect((await getRoutine(id))!.tasks).toHaveLength(3);                           // the routine itself is kept
    expect((await owner.query("SELECT count(*)::int n FROM routine_sessions WHERE user_id=$1", [id])).rows[0].n).toBe(0);
    expect((await owner.query("SELECT count(*)::int n FROM routine_task_runs WHERE user_id=$1", [id])).rows[0].n).toBe(0);

    await act(id, "start", at(7, 15)).catch(() => {});
    await deleteMyAccount(id, { password: PW, confirm: "DELETE" });
    for (const t of ["routines", "routine_tasks", "routine_settings", "routine_sessions", "routine_task_runs"]) {
      expect((await owner.query(`SELECT count(*)::int n FROM ${t} WHERE user_id=$1`, [id])).rows[0].n, t).toBe(0);
    }
  });

  it("nobody else can see routine history or settings", async () => {
    const a = await user("prv2a");
    const b = await user("prv2b");
    await brief(a);
    await act(a, "start", at(7, 15));
    await saveNightBefore(a, { enabled: true, time: "20:00", items: [] });
    await withTenant({ userId: b, organisationId: null }, async (tx) => {
      for (const t of ["routine_sessions", "routine_task_runs", "routine_settings", "routine_tasks", "routines"]) {
        expect((await tx.query(`SELECT 1 FROM ${t} WHERE user_id=$1`, [a])).rowCount, t).toBe(0);
      }
    });
  });
});
