import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerUser } from "../../src/modules/auth/auth";
import { closeAppPool } from "../../src/db/pool";
import { clearPlanCache, getCommuteSettings, getTodayPlan, nextWorkingDay, saveCommuteSettings } from "../../src/modules/commute/service";
import { saveStep } from "../../src/modules/onboarding/profile";
import { pollTransport } from "../../src/modules/transport/poller";
import { parseJourneys, parseLineStatuses } from "../../src/modules/transport/tfl";
import { TransportError, type LineStatus, type TransportAdapter } from "../../src/modules/transport/types";
import { withTenant } from "../../src/modules/tenancy/withTenant";

const run = Date.now();
const PW = "correct horse battery staple";
const P = `t-cs-${run}`; // isolated provider id: never touches the real 'tfl' data
let owner: pg.Client;

const statusFixture = parseLineStatuses(JSON.parse(readFileSync("tests/fixtures/tfl-line-status.json", "utf8")), new Date()).lines;
const journeyFixture = JSON.parse(readFileSync("tests/fixtures/tfl-journey.json", "utf8"));

let planCalls = 0;
let planError: TransportError | null = null;
let lastPlanRequest: { fromPostcode: string; toPostcode: string } | null = null;
let lines: LineStatus[];
const adapter: TransportAdapter = {
  id: P, displayName: "Test", attribution: "Powered by TfL Open Data",
  async fetchLineStatuses() { return { provider: P, fetchedAt: new Date(), lines: lines.map((l) => ({ ...l })) }; },
  async listLines() { return lines.map((l) => ({ lineId: l.lineId, name: l.name, mode: l.mode })); },
  async planJourney(req) {
    planCalls++;
    lastPlanRequest = { fromPostcode: req.fromPostcode, toPostcode: req.toPostcode };
    if (planError) throw planError;
    return parseJourneys(journeyFixture, "Europe/London");
  },
};
const reset = () => { lines = statusFixture.map((l) => ({ ...l, provider: P, statuses: l.statuses.map((s) => ({ ...s })) })); };

// Thursday 10 Dec 2026, 07:30 London (= UTC in winter). Real planner fixture: leave 08:27 to arrive 09:00.
const THU = new Date("2026-12-10T07:30:00Z");
const SAT = new Date("2026-12-12T07:30:00Z");

async function user(tag: string, opts: { home?: string; work?: string; arrive?: string; days?: number[]; buffer?: number } = {}) {
  const id = (await registerUser({ email: `cs-${tag}-${run}@example.test`, password: PW, fullName: tag })).userId;
  await saveStep(id, "home", { homeAddress: opts.home ?? "10 Downing Street, London SW1A 2AA" });
  await saveStep(id, "workplace", { workAddress: opts.work ?? "1 Canada Square, London E14 5AB" });
  await saveStep(id, "transport", { modes: ["underground"] });
  await saveStep(id, "schedule", { workingDays: opts.days ?? [1, 2, 3, 4, 5], arrivalTime: opts.arrive ?? "09:00", maxWalkMinutes: 15, bufferMinutes: opts.buffer ?? 0 });
  return id;
}
const settings = (over: Partial<{ typicalJourneyMinutes: number | null; disruptionExtraMinutes: number; lineIds: string[]; livePlanningConsent: boolean }> = {}) =>
  ({ typicalJourneyMinutes: 45, disruptionExtraMinutes: 15, lineIds: [], livePlanningConsent: false, ...over });

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  reset();
  await pollTransport(adapter, THU);
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});
beforeEach(() => { reset(); planCalls = 0; planError = null; lastPlanRequest = null; clearPlanCache(); });

describe("settings, line picks and consent", () => {
  it("not configured until the user has an arrival time", async () => {
    const id = (await registerUser({ email: `cs-new-${run}@example.test`, password: PW, fullName: "New" })).userId;
    const t = await getTodayPlan(id, adapter, THU);
    expect(t).toMatchObject({ state: "not_configured", result: null });
    await expect(saveCommuteSettings(id, settings(), P)).rejects.toMatchObject({ status: 409 }); // no profile yet
  });

  it("saves typical minutes, extra allowance and lines; replacing the list removes old lines", async () => {
    const id = await user("save");
    const [a, b] = [statusFixture[0]!.lineId, statusFixture[1]!.lineId];
    await saveCommuteSettings(id, settings({ lineIds: [a, b, a] }), P); // duplicate ignored
    expect((await getCommuteSettings(id, P))!.lineIds.sort()).toEqual([a, b].sort());
    await saveCommuteSettings(id, settings({ lineIds: [b], typicalJourneyMinutes: 50, disruptionExtraMinutes: 20 }), P);
    expect(await getCommuteSettings(id, P)).toMatchObject({ lineIds: [b], typicalJourneyMinutes: 50, disruptionExtraMinutes: 20, hasPostcodes: true, homePostcode: "SW1A 2AA", workPostcode: "E14 5AB" });
  });

  it("validates input and rejects unknown lines", async () => {
    const id = await user("valid");
    await expect(saveCommuteSettings(id, settings({ lineIds: ["not-a-line"] }), P)).rejects.toMatchObject({ status: 400 });
    await expect(saveCommuteSettings(id, settings({ typicalJourneyMinutes: 0 }), P)).rejects.toThrow();
    await expect(saveCommuteSettings(id, settings({ typicalJourneyMinutes: 601 }), P)).rejects.toThrow();
    await expect(saveCommuteSettings(id, settings({ disruptionExtraMinutes: -1 }), P)).rejects.toThrow();
    await expect(saveCommuteSettings(id, { ...settings(), lineIds: Array(31).fill("x") }, P)).rejects.toThrow();
  });

  it("consent to live planning is recorded when given and when withdrawn (append-only)", async () => {
    const id = await user("consent");
    await saveCommuteSettings(id, settings({ livePlanningConsent: true }), P);
    expect((await getCommuteSettings(id, P))!.livePlanningConsent).toBe(true);
    await saveCommuteSettings(id, settings({ livePlanningConsent: true }), P); // no duplicate event
    await saveCommuteSettings(id, settings({ livePlanningConsent: false }), P);
    expect((await getCommuteSettings(id, P))!.livePlanningConsent).toBe(false);
    const kinds = (await owner.query("SELECT kind FROM consents WHERE user_id=$1 AND kind LIKE 'tfl_journey_planner_postcodes%' ORDER BY accepted_at", [id])).rows.map((r) => r.kind);
    expect(kinds).toEqual(["tfl_journey_planner_postcodes", "tfl_journey_planner_postcodes_withdrawn"]);
  });
});

describe("today's plan: baseline mode (no consent, no postcodes sent anywhere)", () => {
  it("uses the user's typical time and NEVER calls the planner", async () => {
    const id = await user("base");
    await saveCommuteSettings(id, settings({ typicalJourneyMinutes: 45 }), P);
    const t = await getTodayPlan(id, adapter, THU);
    expect(t.state).toBe("ready");
    expect(t.result).toMatchObject({ basis: "baseline_estimate", status: "on_track" });
    expect(t.result!.recommendedDeparture!.toISOString()).toBe("2026-12-10T08:15:00.000Z"); // 09:00 - 45
    expect(planCalls).toBe(0);
    expect(t.sentPostcodesToProvider).toBe(false);
    expect(t.attribution).toBe("Powered by TfL Open Data");
  });

  it("the buffer comes from the user's profile; the arrival deadline is never moved", async () => {
    const id = await user("buf", { buffer: 15 });
    await saveCommuteSettings(id, settings({ typicalJourneyMinutes: 45 }), P);
    const t = await getTodayPlan(id, adapter, THU);
    expect(t.result!.recommendedDeparture!.toISOString()).toBe("2026-12-10T08:00:00.000Z");
    expect(t.arriveBy!.toISOString()).toBe("2026-12-10T09:00:00.000Z");
  });

  it("serious disruption on the user's selected line adds THEIR allowance; unrelated lines do not", async () => {
    const severe = statusFixture.find((l) => l.statuses.some((s) => s.category === "severe"))!;
    const calm = statusFixture.find((l) => l.statuses.every((s) => s.category === "good"))!;
    const a = await user("dis-a");
    await saveCommuteSettings(a, settings({ lineIds: [severe.lineId], disruptionExtraMinutes: 20 }), P);
    const ta = await getTodayPlan(a, adapter, THU);
    expect(ta.result).toMatchObject({ status: "at_risk" });
    expect(ta.result!.recommendedDeparture!.toISOString()).toBe("2026-12-10T07:55:00.000Z"); // 09:00 - 45 - 20
    expect(ta.yourLines.map((l) => l.lineId)).toContain(severe.lineId);
    const b = await user("dis-b");
    await saveCommuteSettings(b, settings({ lineIds: [calm.lineId] }), P);
    const tb = await getTodayPlan(b, adapter, THU);
    expect(tb.result!.status).toBe("on_track");
    expect(tb.yourLines).toEqual([]);
  });

  it("no typical time and no live planning -> says what is missing, never invents a time", async () => {
    const id = await user("none");
    await saveCommuteSettings(id, settings({ typicalJourneyMinutes: null }), P);
    const t = await getTodayPlan(id, adapter, THU);
    expect(t.result).toMatchObject({ basis: "insufficient_data", recommendedDeparture: null });
  });

  it("non-working days are recognised in the user's local time zone", async () => {
    const id = await user("sat");
    await saveCommuteSettings(id, settings(), P);
    expect(await getTodayPlan(id, adapter, SAT)).toMatchObject({ state: "not_a_working_day", result: null });
    // 23:30 UTC on Thursday is already Friday 00:30 in Asia/Karachi, but this user is in Europe/London: still THURSDAY (a working day,
    // so NOT "not a working day"), and the 09:00 arrival has passed, so the commute is over
    const late = await getTodayPlan(id, adapter, new Date("2026-12-10T23:30:00Z"));
    expect(late.state).toBe("after_arrival");
    expect(late.message).toMatch(/next commute is tomorrow/);
  });

  it("with no transport data ever polled, the plan still works but says live status is unavailable", async () => {
    const id = await user("nodata");
    await saveCommuteSettings(id, settings({ typicalJourneyMinutes: 45 }), P);
    const silent: TransportAdapter = { ...adapter, id: `t-silent-${run}` };
    const t = await getTodayPlan(id, silent, THU);
    expect(t.freshness).toBe("unavailable");
    expect(t.result!.status).toBe("unknown");
    expect(t.result!.notes.join(" ")).toMatch(/unavailable/);
  });
});

describe("today's plan: live journey planning (needs explicit consent + postcodes)", () => {
  it("with consent: uses the real planner result; sends ONLY the two postcodes", async () => {
    const id = await user("live");
    await saveCommuteSettings(id, settings({ livePlanningConsent: true }), P);
    const t = await getTodayPlan(id, adapter, THU);
    expect(t.result).toMatchObject({ basis: "live_journey", status: "on_track", journeyMinutes: 33 });
    expect(t.result!.recommendedDeparture!.toISOString()).toBe("2026-12-10T08:27:00.000Z");
    expect(t.sentPostcodesToProvider).toBe(true);
    expect(lastPlanRequest).toEqual({ fromPostcode: "SW1A 2AA", toPostcode: "E14 5AB" }); // no street, name, email or id
  });

  it("without consent the planner is never called even if postcodes exist", async () => {
    const id = await user("noconsent");
    await saveCommuteSettings(id, settings({ livePlanningConsent: false }), P);
    await getTodayPlan(id, adapter, THU);
    expect(planCalls).toBe(0);
  });

  it("withdrawing consent stops planner calls immediately", async () => {
    const id = await user("withdraw");
    await saveCommuteSettings(id, settings({ livePlanningConsent: true }), P);
    await getTodayPlan(id, adapter, THU);
    expect(planCalls).toBe(1);
    await saveCommuteSettings(id, settings({ livePlanningConsent: false }), P);
    expect((await getTodayPlan(id, adapter, THU)).result!.basis).toBe("baseline_estimate");
    expect(planCalls).toBe(1);
  });

  it("results are cached for 5 minutes so page views do not hammer TfL; a later request refreshes", async () => {
    const id = await user("cache");
    await saveCommuteSettings(id, settings({ livePlanningConsent: true }), P);
    await getTodayPlan(id, adapter, THU);
    const again = await getTodayPlan(id, adapter, new Date(THU.getTime() + 60_000));
    expect(planCalls).toBe(1);
    expect(again.sentPostcodesToProvider).toBe(false); // served from cache: nothing was sent this time
    await getTodayPlan(id, adapter, new Date(THU.getTime() + 6 * 60_000));
    expect(planCalls).toBe(2);
  });

  it("when the planner fails, falls back to the user's typical time and says so (no fake live data)", async () => {
    const id = await user("fallback");
    await saveCommuteSettings(id, settings({ livePlanningConsent: true, typicalJourneyMinutes: 45 }), P);
    planError = new TransportError("unavailable", "down");
    const t = await getTodayPlan(id, adapter, THU);
    expect(t.result!.basis).toBe("baseline_estimate");
    expect(t.plannerNote).toMatch(/unavailable right now/);
    expect(t.sentPostcodesToProvider).toBe(false);
    planError = new TransportError("ambiguous_location", "?");
    clearPlanCache();
    expect((await getTodayPlan(id, adapter, THU)).plannerNote).toMatch(/could not pin down/);
  });

  it("planner failure with no typical time -> insufficient data (still no invented numbers)", async () => {
    const id = await user("fallback2");
    await saveCommuteSettings(id, settings({ livePlanningConsent: true, typicalJourneyMinutes: null }), P);
    planError = new TransportError("unavailable", "down");
    expect((await getTodayPlan(id, adapter, THU)).result!.basis).toBe("insufficient_data");
  });

  it("without a postcode in the addresses, live planning explains why it cannot run (we do not geocode)", async () => {
    const id = await user("nopc", { home: "221B Baker Street, London" });
    await saveCommuteSettings(id, settings({ livePlanningConsent: true }), P);
    const t = await getTodayPlan(id, adapter, THU);
    expect(t.result!.basis).toBe("baseline_estimate");
    expect(t.plannerNote).toMatch(/needs a UK postcode/);
    expect(planCalls).toBe(0);
  });

  it("a user in a very different situation gets their OWN plan (no cross-user cache leakage)", async () => {
    const a = await user("iso-a");
    const b = await user("iso-b", { arrive: "10:00" });
    await saveCommuteSettings(a, settings({ livePlanningConsent: true }), P);
    await saveCommuteSettings(b, settings({ livePlanningConsent: true }), P);
    const ta = await getTodayPlan(a, adapter, THU);
    const tb = await getTodayPlan(b, adapter, THU);
    expect(planCalls).toBe(2);
    expect(ta.arriveBy!.toISOString()).not.toBe(tb.arriveBy!.toISOString());
  });
});

describe("privacy: commute settings and lines belong to their owner only", () => {
  it("another user, and an org admin context, cannot read someone else's lines or typical time", async () => {
    const victim = await user("priv-v");
    await saveCommuteSettings(victim, settings({ lineIds: [statusFixture[0]!.lineId], typicalJourneyMinutes: 33 }), P);
    const other = await user("priv-o");
    await withTenant({ userId: other, organisationId: null }, async (tx) => {
      expect((await tx.query("SELECT 1 FROM commute_lines WHERE user_id=$1", [victim])).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM commute_profiles WHERE user_id=$1", [victim])).rowCount).toBe(0);
      expect((await tx.query("DELETE FROM commute_lines WHERE user_id=$1", [victim])).rowCount).toBe(0);
    });
    expect((await getCommuteSettings(victim, P))!.lineIds).toHaveLength(1);
  });
});

describe("QA DEF-010: after the arrival time the commute is OVER (no 'you are late' all afternoon)", () => {
  it("shows a calm 'commute is over' message with the next working day", async () => {
    const id = await user("after");
    await saveCommuteSettings(id, settings(), P);
    const t = await getTodayPlan(id, adapter, new Date("2026-12-10T14:00:00Z")); // Thursday 14:00, arrival was 09:00
    expect(t.state).toBe("after_arrival");
    expect(t.result).toBeNull();
    expect(t.message).toBe("Today's commute is over. Your next commute is tomorrow, arriving by 09:00.");
    expect(t.message).not.toMatch(/late|team/i);
    const fri = await getTodayPlan(id, adapter, new Date("2026-12-11T14:00:00Z")); // Friday afternoon -> Monday
    expect(fri.message).toBe("Today's commute is over. Your next commute is Monday, arriving by 09:00.");
  });
  it("just before / exactly at the arrival time it is still today's commute", async () => {
    const id = await user("edge");
    await saveCommuteSettings(id, settings(), P);
    expect((await getTodayPlan(id, adapter, new Date("2026-12-10T08:59:00Z"))).state).toBe("ready");
    expect((await getTodayPlan(id, adapter, new Date("2026-12-10T09:00:00Z"))).state).toBe("ready");
    expect((await getTodayPlan(id, adapter, new Date("2026-12-10T09:01:00Z"))).state).toBe("after_arrival");
  });
  it("nextWorkingDay handles gaps, a single working day and none", () => {
    expect(nextWorkingDay(4, [1, 2, 3, 4, 5])).toEqual({ label: "tomorrow", daysAhead: 1 });
    expect(nextWorkingDay(5, [1, 2, 3, 4, 5])).toEqual({ label: "Monday", daysAhead: 3 });
    expect(nextWorkingDay(3, [3])).toEqual({ label: "Wednesday", daysAhead: 7 });
    expect(nextWorkingDay(7, [1])).toEqual({ label: "tomorrow", daysAhead: 1 });
    expect(nextWorkingDay(1, [])).toBeNull();
  });
});

describe("QA DEF-012 / DEF-014: planner cache and outage behaviour", () => {
  it("changing a postcode never serves a journey planned for the old address", async () => {
    const id = await user("cachekey");
    await saveCommuteSettings(id, settings({ livePlanningConsent: true }), P);
    await getTodayPlan(id, adapter, THU);
    expect(planCalls).toBe(1);
    await saveStep(id, "home", { homeAddress: "5 Other Road, London N1 9GU" });
    await getTodayPlan(id, adapter, new Date(THU.getTime() + 30_000));
    expect(planCalls).toBe(2); // new home postcode => new request, not the 30-second-old cache entry
    expect(lastPlanRequest).toEqual({ fromPostcode: "N1 9GU", toPostcode: "E14 5AB" });
  });

  it("during an outage the planner is not retried on every page view (60 s negative cache), then recovers", async () => {
    const id = await user("outage");
    await saveCommuteSettings(id, settings({ livePlanningConsent: true, typicalJourneyMinutes: 45 }), P);
    planError = new TransportError("unavailable", "down");
    for (let i = 0; i < 5; i++) {
      const t = await getTodayPlan(id, adapter, new Date(THU.getTime() + i * 5_000));
      expect(t.result!.basis).toBe("baseline_estimate");
    }
    expect(planCalls).toBe(1); // one real attempt, four served from the failure memory
    planError = null;
    const later = await getTodayPlan(id, adapter, new Date(THU.getTime() + 61_000));
    expect(planCalls).toBe(2);
    expect(later.result!.basis).toBe("live_journey"); // recovered automatically after the window
  });
});
