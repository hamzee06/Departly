import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerUser } from "../../src/modules/auth/auth";
import { closeAppPool } from "../../src/db/pool";
import { clearPlanCache, saveCommuteSettings } from "../../src/modules/commute/service";
import { saveStep } from "../../src/modules/onboarding/profile";
import { runCoachNotifications } from "../../src/modules/routine/notifications";
import { addTask, performAction, saveNightBefore } from "../../src/modules/routine/service";
import { createPlan } from "../../src/modules/admin/platform";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import { acceptInvitation, createInvitation } from "../../src/modules/employees/invitations";
import { resolveTenant } from "../../src/modules/tenancy/withTenant";
import type { TransportAdapter } from "../../src/modules/transport/types";

const run = Date.now();
const PW = "correct horse battery staple";
const APP = "http://app.test";
const P = `t-rn-${run}`;
let owner: pg.Client;
let SA: string;

const adapter: TransportAdapter = { id: P, displayName: "T", attribution: "Powered by TfL Open Data", async fetchLineStatuses() { return { provider: P, fetchedAt: new Date(), lines: [] }; }, async listLines() { return []; } };
const at = (iso: string) => new Date(iso);
const WED = (h: number, m = 0) => at(`2026-12-09T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`);
const THU = (h: number, m = 0) => at(`2026-12-10T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`);

async function user(tag: string, o: { typical?: number; buffer?: number; days?: number[]; email?: boolean; inapp?: boolean; noRoutine?: boolean } = {}) {
  const id = (await registerUser({ email: `rn-${tag}-${run}@example.test`, password: PW, fullName: `Rn ${tag}` })).userId;
  await saveStep(id, "home", { homeAddress: "10 Downing Street, London SW1A 2AA" });
  await saveStep(id, "workplace", { workAddress: "1 Canada Square, London E14 5AB" });
  await saveStep(id, "transport", { modes: ["underground"] });
  await saveStep(id, "schedule", { workingDays: o.days ?? [1, 2, 3, 4, 5], arrivalTime: "09:00", maxWalkMinutes: 15, bufferMinutes: o.buffer ?? 15 });
  await saveStep(id, "notifications", { inapp: o.inapp ?? true, email: o.email ?? true, whatsapp: false, whatsappConsent: false, workplaceAlerts: false });
  await saveStep(id, "finish", {});
  await saveCommuteSettings(id, { typicalJourneyMinutes: o.typical ?? 45, disruptionExtraMinutes: 15, lineIds: [], livePlanningConsent: false }, P);
  if (!o.noRoutine) {
    await addTask(id, { name: "Shower", minutes: 15 });
    await addTask(id, { name: "Dress", minutes: 15 });
    await addTask(id, { name: "Breakfast", minutes: 15, optional: true });
  }
  return id;
}
const go = (id: string, now: Date) => runCoachNotifications(adapter, now, APP, { userIds: [id] });
const notes = async (id: string, kind?: string) =>
  (await owner.query(`SELECT * FROM notifications WHERE user_id=$1 AND channel='inapp' ${kind ? "AND kind=$2" : ""} ORDER BY created_at`, kind ? [id, kind] : [id])).rows;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  SA = (await registerUser({ email: `rn-sa-${run}@example.test`, password: PW, fullName: "SA" })).userId;
  await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [SA]);
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});
beforeEach(() => clearPlanCache());

describe("'time to start your routine'", () => {
  it("is sent once, shortly before the routine must begin (07:15), with the real plan in it", async () => {
    const id = await user("st1");
    expect((await go(id, THU(6, 0))).start).toBe(0);           // too early
    expect((await go(id, THU(7, 5))).start).toBe(0);           // 10 minutes before: still early
    const r = await go(id, THU(7, 11));                        // within the 5-minute lead
    expect(r.start).toBe(1);
    const n = (await notes(id, "routine_start"))[0];
    expect(n.title).toBe("Time to start your morning routine (07:15)");
    expect(n.body).toContain("leave by 08:00");
    expect(n.body).toContain("arrive by 09:00");
    expect(n.body).toContain("Your first step is Shower");
    expect(n.body).toContain(`${APP}/app/routine/go`);
    await go(id, THU(7, 12));
    await go(id, THU(7, 40));
    expect(await notes(id, "routine_start")).toHaveLength(1);   // never repeated that day
    expect((await notes(id, "routine_start"))[0].meta.routineStart).toBe("2026-12-10T07:15:00.000Z");
  });

  it("not sent once the person has already started, on non-working days, or after the leave time", async () => {
    const started = await user("st2");
    await performAction(started, adapter, "start", {}, THU(7, 0));
    await go(started, THU(7, 12));
    expect(await notes(started, "routine_start")).toHaveLength(0);
    const sat = await user("st3");
    expect((await runCoachNotifications(adapter, at("2026-12-12T07:12:00Z"), APP, { userIds: [sat] })).start).toBe(0);
    const late = await user("st4");
    await go(late, THU(7, 30));                                 // after the routine start: the nudge is still useful
    expect(await notes(late, "routine_start")).toHaveLength(1);
    const gone = await user("st5");
    await go(gone, THU(8, 10));                                 // after the planned departure: too late to nudge
    expect(await notes(gone, "routine_start")).toHaveLength(0);
  });

  it("respects channel choices", async () => {
    const id = await user("st6", { email: false });
    await go(id, THU(7, 12));
    expect((await owner.query("SELECT channel FROM notifications WHERE user_id=$1 AND kind='routine_start'", [id])).rows.map((r) => r.channel)).toEqual(["inapp"]);
    const none = await user("st7", { email: false, inapp: false });
    await go(none, THU(7, 12));
    expect(await notes(none)).toEqual([]);
  });
});

describe("revised start when the commute changes (the dynamic routine)", () => {
  it("a longer commute moves the start EARLIER and the person is told; the arrival time is unchanged", async () => {
    const id = await user("up1");
    await go(id, THU(6, 0));                                    // records today's baseline: leave 08:00, start 07:15
    expect(await notes(id, "routine_update")).toHaveLength(0);
    await saveCommuteSettings(id, { typicalJourneyMinutes: 60, disruptionExtraMinutes: 15, lineIds: [], livePlanningConsent: false }, P);
    const r = await go(id, THU(6, 30));
    expect(r.update).toBe(1);
    const n = (await notes(id, "routine_update"))[0];
    expect(n.title).toBe("Start your routine earlier today: 07:00");
    expect(n.body).toContain("changed from 07:15 to 07:00");
    expect(n.body).toContain("Your arrival time has not changed");
    await go(id, THU(6, 45));                                    // same situation again: no repeat
    expect(await notes(id, "routine_update")).toHaveLength(1);
  });

  it("a small change (under 5 minutes) is ignored; a shorter commute produces a gentle 'a little later'", async () => {
    const id = await user("up2");
    await go(id, THU(6, 0));
    await saveCommuteSettings(id, { typicalJourneyMinutes: 48, disruptionExtraMinutes: 15, lineIds: [], livePlanningConsent: false }, P);
    await go(id, THU(6, 10));
    expect(await notes(id, "routine_update")).toHaveLength(0);
    await saveCommuteSettings(id, { typicalJourneyMinutes: 30, disruptionExtraMinutes: 15, lineIds: [], livePlanningConsent: false }, P);
    await go(id, THU(6, 20));
    const n = (await notes(id, "routine_update"))[0];
    expect(n.title).toMatch(/You can start a little later today: 07:30/);
  });

  it("each distinct new start time produces at most one update", async () => {
    const id = await user("up3");
    await go(id, THU(6, 0));
    for (const [typ, h, m] of [[60, 6, 10], [60, 6, 11], [75, 6, 20], [75, 6, 21]] as const) {
      await saveCommuteSettings(id, { typicalJourneyMinutes: typ, disruptionExtraMinutes: 15, lineIds: [], livePlanningConsent: false }, P);
      await go(id, THU(h, m));
    }
    expect((await notes(id, "routine_update")).map((n) => n.title)).toEqual(["Start your routine earlier today: 07:00", "Start your routine earlier today: 06:45"]);
  });
});

describe("night-before preparation", () => {
  it("sent once in the 3 hours after the chosen time, the evening before a working day, with the chosen items and a labelled estimate", async () => {
    const id = await user("nb1");
    await saveNightBefore(id, { enabled: true, time: "20:30", items: ["clothes", "bag", "commute"] });
    expect((await go(id, WED(20, 0))).nightBefore).toBe(0);     // before the chosen time
    expect((await go(id, WED(20, 45))).nightBefore).toBe(1);
    const n = (await notes(id, "night_before"))[0];
    expect(n.title).toBe("Getting ready for tomorrow");
    expect(n.body).toContain("Tomorrow you need to arrive by 09:00.");
    expect(n.body).toContain("you would start your routine around 07:15");   // 09:00 - 15 - 45 - 45
    expect(n.body).toContain("rough estimate");
    for (const line of ["• Lay out tomorrow's clothes", "• Pack your work bag", "• Check tomorrow's commute"]) expect(n.body).toContain(line);
    expect(n.body).not.toMatch(/Charge your phone|Prepare lunch|weather/i);   // only what they chose; no weather item exists
    await go(id, WED(21, 30));
    expect(await notes(id, "night_before")).toHaveLength(1);                  // once
    expect((await go(id, WED(23, 45))).nightBefore).toBe(0);                   // window over
  });

  it("not before a non-working day; Sunday evening reminds for Monday; disabled means nothing", async () => {
    const id = await user("nb2");
    await saveNightBefore(id, { enabled: true, time: "20:30", items: ["bag"] });
    expect((await runCoachNotifications(adapter, at("2026-12-11T20:45:00Z"), APP, { userIds: [id] })).nightBefore).toBe(0); // Friday evening -> Saturday off
    expect((await runCoachNotifications(adapter, at("2026-12-13T20:45:00Z"), APP, { userIds: [id] })).nightBefore).toBe(1); // Sunday evening -> Monday
    const off = await user("nb3");
    await saveNightBefore(off, { enabled: false, time: "20:30", items: ["bag"] });
    await go(off, WED(20, 45));
    expect(await notes(off, "night_before")).toEqual([]);
  });

  it("without a typical journey time it still reminds, but offers no invented start time", async () => {
    const id = await user("nb4");
    await owner.query("UPDATE commute_profiles SET typical_journey_minutes = NULL WHERE user_id=$1", [id]);
    await saveNightBefore(id, { enabled: true, time: "20:30", items: ["phone"] });
    await go(id, WED(20, 45));
    const n = (await notes(id, "night_before"))[0];
    expect(n.body).toContain("• Charge your phone");
    expect(n.body).not.toMatch(/start your routine around/);
  });
});

describe("weekly summary", () => {
  it("Monday morning, for the week just finished, once; supportive wording; says estimates are estimates", async () => {
    const id = await user("wk1");
    for (const [day, onTime] of [["2026-12-07", true], ["2026-12-08", true], ["2026-12-09", false]] as const) {
      await owner.query(
        `INSERT INTO routine_sessions (user_id, local_date, status, started_at, ready_at, left_at, recommended_leave_at, arrive_by, estimated_arrival_at, left_on_time)
         VALUES ($1,$2,'completed',$3,$3,$3,$3,$4,$5,$6)`, [id, day, new Date(`${day}T07:30:00Z`), new Date(`${day}T09:00:00Z`), new Date(`${day}T08:50:00Z`), onTime]);
    }
    const monday = at("2026-12-14T08:00:00Z");
    expect((await runCoachNotifications(adapter, at("2026-12-14T06:00:00Z"), APP, { userIds: [id] })).weekly).toBe(0); // too early
    expect((await runCoachNotifications(adapter, monday, APP, { userIds: [id] })).weekly).toBe(1);
    const n = (await notes(id, "weekly_report"))[0];
    expect(n.title).toBe("Your week in mornings");
    expect(n.body).toContain("You had 5 scheduled commutes");
    expect(n.body).toContain("estimates unless you reported them yourself");
    expect(n.body).toContain(`${APP}/app/routine/report`);
    expect(n.body).not.toMatch(/fail|bad|poor|lazy|should have/i);
    await runCoachNotifications(adapter, at("2026-12-14T09:30:00Z"), APP, { userIds: [id] });
    expect(await notes(id, "weekly_report")).toHaveLength(1);
    expect((await runCoachNotifications(adapter, at("2026-12-16T08:00:00Z"), APP, { userIds: [id] })).weekly).toBe(0);  // Wednesday: not the day
  });

  it("nothing is sent for a week with no recorded mornings", async () => {
    const id = await user("wk2");
    expect((await runCoachNotifications(adapter, at("2026-12-14T08:00:00Z"), APP, { userIds: [id] })).weekly).toBe(0);
  });
});

describe("who is notified", () => {
  it("only people with a routine, a configured commute and the coach in their plan", async () => {
    const none = await user("who1", { noRoutine: true });
    expect((await go(none, THU(7, 12))).candidates).toBe(0);

    const yes = `t${run}rn1`, no = `t${run}rn2`;
    await createPlan(SA, { key: yes, name: "Coach", features: { morning_coach: true } });
    await createPlan(SA, { key: no, name: "No coach", features: {} });
    const mk = async (plan: string, tag: string) => {
      const admin = (await registerUser({ email: `rn-who-${tag}-admin-${run}@example.test`, password: PW, fullName: "A" })).userId;
      const { organisationId } = await registerCompany(admin, { name: `${tag} Co`, planKey: plan, licenceLimit: 5 });
      const ctx = (await resolveTenant(admin, organisationId)).ctx;
      const e = await user(`who-${tag}`);
      await acceptInvitation(e, (await createInvitation(ctx, "company_admin", { email: `rn-who-${tag}-${run}@example.test` })).token);
      return e;
    };
    const withCoach = await mk(yes, "y");
    const withoutCoach = await mk(no, "n");
    expect((await go(withCoach, THU(7, 12))).start).toBe(1);
    expect((await go(withoutCoach, THU(7, 12))).candidates).toBe(0);
    expect(await notes(withoutCoach)).toEqual([]);
  });

  it("a person erased mid-run does not break anyone else's notification", async () => {
    const a = await user("era-a");
    const b = await user("era-b");
    const { deleteMyAccount } = await import("../../src/modules/privacy/account");
    const r = runCoachNotifications(adapter, THU(7, 12), APP, { userIds: [a, b] });
    await deleteMyAccount(b, { password: PW, confirm: "DELETE" }).catch(() => {});
    await r;
    expect(await notes(a, "routine_start")).toHaveLength(1);
  });
});
