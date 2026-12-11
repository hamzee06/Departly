import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { calculateDeparture, type DepartureInput, type LineDisruption } from "../../src/modules/commute/departure";
import { parseJourneys } from "../../src/modules/transport/tfl";
import type { Journey } from "../../src/modules/transport/types";

const d = (s: string) => new Date(s);
const realJourneys = parseJourneys(JSON.parse(readFileSync("tests/fixtures/tfl-journey.json", "utf8")), "Europe/London");

// Real planner result: departures 08:23 / 08:25 / 08:27, arrivals 08:55 / 08:58 / 09:00 (London = UTC in December)
const ARRIVE_BY = d("2026-12-10T09:00:00Z");
const base = (over: Partial<DepartureInput> = {}): DepartureInput => ({
  arriveBy: ARRIVE_BY, bufferMinutes: 0, now: d("2026-12-10T07:30:00Z"), freshness: "fresh", activeDisruptions: [],
  plan: { kind: "live", journeys: realJourneys }, ...over,
});
const jubilee = (cat: LineDisruption["category"]): LineDisruption => ({ lineId: "jubilee", lineName: "Jubilee", category: cat });
const baseline = (typical = 45, extra = 15, userLines: LineDisruption[] = []) => ({ kind: "baseline" as const, typicalMinutes: typical, extraMinutesIfDisrupted: extra, userLines });

describe("live journey basis (real TfL planner data)", () => {
  it("recommends the LATEST departure that still arrives in time", () => {
    const r = calculateDeparture(base());
    expect(r.basis).toBe("live_journey");
    expect(r.recommendedDeparture!.toISOString()).toBe("2026-12-10T08:27:00.000Z"); // arrives 09:00, exactly by 09:00
    expect(r.expectedArrival!.toISOString()).toBe("2026-12-10T09:00:00.000Z");
    expect(r.journeyMinutes).toBe(33);
    expect(r.walkingMinutes).toBe(20);
    expect(r.status).toBe("on_track");
    expect(r.messages[0]).toBe("Leave by 08:27 to arrive around 09:00.");
    expect(r.minutesUntilLeave).toBe(57);
  });
  it("the buffer moves the target earlier: aim to arrive BEFORE the deadline", () => {
    const r = calculateDeparture(base({ bufferMinutes: 10 })); // must arrive by 08:50 -> none of the 3 (08:55+) qualifies
    expect(r.status).toBe("likely_late");
    expect(r.recommendedDeparture).toBeNull();
    const r2 = calculateDeparture(base({ bufferMinutes: 3 })); // target 08:57 -> 08:55 arrival
    expect(r2.recommendedDeparture!.toISOString()).toBe("2026-12-10T08:23:00.000Z");
    expect(r2.expectedArrival!.getTime()).toBeLessThanOrEqual(d("2026-12-10T08:57:00Z").getTime());
  });
  it("offers genuinely different alternatives (never the same journey twice)", () => {
    const r = calculateDeparture(base());
    expect(r.alternatives.map((a) => a.departure.toISOString())).toEqual(["2026-12-10T08:25:00.000Z", "2026-12-10T08:23:00.000Z"]);
  });
  it("past the departure time but can still make it: minor delay with a calm message", () => {
    const r = calculateDeparture(base({ now: d("2026-12-10T08:30:00Z") })); // 3 min late; leaving now arrives 09:03 -> after 09:00!
    expect(r.status).toBe("likely_late");
    const r2 = calculateDeparture(base({ now: d("2026-12-10T08:28:00Z"), arriveBy: d("2026-12-10T09:05:00Z") }));
    expect(["minor_delay", "on_track"]).toContain(r2.status);
  });
  it("started late but still on time: minor_delay, tells them how late they are and when they would arrive", () => {
    const journeys: Journey[] = [{ ...realJourneys[0]!, minutes: 20, departure: d("2026-12-10T08:20:00Z"), arrival: d("2026-12-10T08:40:00Z") }];
    const r = calculateDeparture(base({ plan: { kind: "live", journeys }, now: d("2026-12-10T08:25:00Z") }));
    expect(r.status).toBe("minor_delay");
    expect(r.minutesUntilLeave).toBe(-5);
    expect(r.messages[0]).toMatch(/5 minutes past your planned departure/);
    expect(r.messages[0]).toMatch(/arrive around 08:45/);
  });
  it("honest about lateness: says so plainly and suggests letting the team know, without blame", () => {
    const journeys: Journey[] = [{ ...realJourneys[0]!, minutes: 30, departure: d("2026-12-10T08:25:00Z"), arrival: d("2026-12-10T08:55:00Z") }];
    const r = calculateDeparture(base({ plan: { kind: "live", journeys }, now: d("2026-12-10T08:50:00Z") }));
    expect(r.status).toBe("likely_late");
    expect(r.messages[0]).toMatch(/after 09:00/);
    expect(r.messages[0]).toMatch(/letting your team know/);
    expect(r.messages.join(" ")).not.toMatch(/fail|should have|your fault|late again/i);
  });
  it("no journey arrives in time -> likely_late, with a helpful message", () => {
    const r = calculateDeparture(base({ arriveBy: d("2026-12-10T08:00:00Z") }));
    expect(r.status).toBe("likely_late");
    expect(r.recommendedDeparture).toBeNull();
    expect(r.messages[0]).toMatch(/could not find a journey/);
  });
  it("a disrupted journey is flagged (minor_delay) with a caveat; serious disruption on its lines = at_risk", () => {
    const disrupted = realJourneys.map((j) => ({ ...j, disrupted: true }));
    const r = calculateDeparture(base({ plan: { kind: "live", journeys: disrupted } }));
    expect(r.status).toBe("minor_delay");
    expect(r.notes.join(" ")).toMatch(/affected by disruption/);
    const r2 = calculateDeparture(base({ activeDisruptions: [jubilee("severe")] }));
    expect(r2.status).toBe("at_risk");
    expect(r2.affected).toEqual([jubilee("severe")]);
    expect(r2.messages.join(" ")).toMatch(/Jubilee/);
  });
  it("disruption on a line the journey does NOT use is ignored", () => {
    const r = calculateDeparture(base({ activeDisruptions: [{ lineId: "central", lineName: "Central", category: "severe" }] }));
    expect(r.status).toBe("on_track");
    expect(r.affected).toEqual([]);
  });
  it("stale / unavailable transport status is stated, never hidden", () => {
    expect(calculateDeparture(base({ freshness: "stale" })).notes.join(" ")).toMatch(/out of date/);
    expect(calculateDeparture(base({ freshness: "unavailable" })).notes.join(" ")).toMatch(/unavailable/);
  });
});

describe("baseline basis (the user's own typical journey time)", () => {
  const at = (over: Partial<DepartureInput> = {}) => calculateDeparture(base({ plan: baseline(), arriveBy: d("2026-12-10T09:00:00Z"), bufferMinutes: 15, ...over }));

  it("matches the worked example from the brief: arrive 9:00, journey 45, buffer 15 -> leave 08:00", () => {
    const r = at();
    expect(r.basis).toBe("baseline_estimate");
    expect(r.recommendedDeparture!.toISOString()).toBe("2026-12-10T08:00:00.000Z");
    expect(r.expectedArrival!.toISOString()).toBe("2026-12-10T08:45:00.000Z");
    expect(r.status).toBe("on_track");
    expect(r.notes.join(" ")).toMatch(/Estimated from your typical journey time of 45 minutes/);
  });
  it("a longer commute moves the departure earlier; the deadline itself never moves", () => {
    expect(at({ plan: baseline(60) }).recommendedDeparture!.toISOString()).toBe("2026-12-10T07:45:00.000Z");
    expect(at({ plan: baseline(60) }).latestDeparture!.toISOString()).toBe("2026-12-10T08:00:00.000Z"); // 09:00 - 60, without the buffer
  });
  it("serious disruption on the user's own line adds the user's chosen allowance and flags at_risk", () => {
    const r = at({ plan: baseline(45, 15, [jubilee("severe")]) });
    expect(r.status).toBe("at_risk");
    expect(r.recommendedDeparture!.toISOString()).toBe("2026-12-10T07:45:00.000Z");
    expect(r.notes.join(" ")).toMatch(/plus 15 minutes you allow/);
    expect(r.messages.join(" ")).toMatch(/Jubilee is disrupted/);
  });
  it("minor delays are mentioned but do NOT change the time (we do not invent minutes)", () => {
    const r = at({ plan: baseline(45, 15, [jubilee("minor")]) });
    expect(r.status).toBe("minor_delay");
    expect(r.recommendedDeparture!.toISOString()).toBe("2026-12-10T08:00:00.000Z");
  });
  it("zero allowance means disruption never shifts the time", () => {
    expect(at({ plan: baseline(45, 0, [jubilee("suspended")]) }).recommendedDeparture!.toISOString()).toBe("2026-12-10T08:00:00.000Z");
  });
  it("without fresh transport data the status is 'unknown' (not 'on track') and the allowance is not applied", () => {
    for (const freshness of ["stale", "unavailable"] as const) {
      const r = at({ freshness, plan: baseline(45, 15, [jubilee("severe")]) });
      expect(r.status).toBe("unknown");
      expect(r.recommendedDeparture!.toISOString()).toBe("2026-12-10T08:00:00.000Z");
      expect(r.notes.length).toBeGreaterThan(1);
    }
  });
  it("running late: still on time -> minor_delay; too late -> likely_late (no blame)", () => {
    const r = at({ now: d("2026-12-10T08:10:00Z") }); // leaving now: arrive 08:55 < 09:00
    expect(r.status).toBe("minor_delay");
    expect(r.minutesUntilLeave).toBe(-10);
    const late = at({ now: d("2026-12-10T08:30:00Z") }); // arrive 09:15 > 09:00
    expect(late.status).toBe("likely_late");
    expect(late.messages[0]).toMatch(/after 09:00/);
  });
  it("uses the local time zone in messages (BST)", () => {
    const r = calculateDeparture(base({ plan: baseline(45), arriveBy: d("2026-07-10T08:00:00Z"), bufferMinutes: 15, now: d("2026-07-10T05:00:00Z") })); // 09:00 BST
    expect(r.messages[0]).toBe("Leave by about 08:00 to arrive around 08:45.");
  });
});

describe("insufficient data", () => {
  it("says what is missing instead of guessing", () => {
    const r = calculateDeparture(base({ plan: { kind: "none", reason: "No typical journey time has been entered." } }));
    expect(r).toMatchObject({ basis: "insufficient_data", status: "unknown", recommendedDeparture: null, expectedArrival: null });
    expect(r.notes.join(" ")).toMatch(/No typical journey time/);
    expect(r.messages[0]).toMatch(/Add your typical journey time/);
  });
});
