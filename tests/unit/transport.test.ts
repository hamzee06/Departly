import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractPostcode, outwardCode } from "../../src/modules/transport/postcode";
import { ALERT_CATEGORIES, isAlertable, isDisruption, tflCategory, worstCategory } from "../../src/modules/transport/severity";
import { createTflAdapter, parseJourneys, parseLineStatuses } from "../../src/modules/transport/tfl";
import { formatLocalTime, isValidTimeZone, localDateKey, localToUtc, parseLocalIso, timeOnLocalDay, utcToLocal } from "../../src/modules/transport/tz";
import { TransportError } from "../../src/modules/transport/types";

const fixture = (n: string) => JSON.parse(readFileSync(`tests/fixtures/${n}`, "utf8"));
const NOW = new Date("2026-12-10T08:00:00Z");

describe("TfL line status parser (REAL recorded response)", () => {
  const snap = parseLineStatuses(fixture("tfl-line-status.json"), NOW);

  it("understands every line in the recorded response", () => {
    expect(snap.provider).toBe("tfl");
    expect(snap.lines).toHaveLength(20);
    expect(new Set(snap.lines.map((l) => l.mode))).toEqual(new Set(["tube", "dlr", "elizabeth-line", "overground", "tram"]));
    expect(snap.lines.every((l) => l.lineId && l.name && l.statuses.length > 0)).toBe(true);
  });
  it("maps TfL severity codes to categories exactly as TfL defines them", () => {
    const cats = snap.lines.flatMap((l) => l.statuses.map((s) => `${s.rawSeverity}:${s.category}`));
    for (const c of new Set(cats)) {
      const [code, cat] = c.split(":");
      expect(tflCategory(Number(code))).toBe(cat);
    }
    expect(snap.lines.find((l) => l.statuses.some((s) => s.rawSeverity === 6))?.statuses.find((s) => s.rawSeverity === 6)?.category).toBe("severe");
  });
  it("keeps the provider's own wording as the description and reason", () => {
    const bad = snap.lines.flatMap((l) => l.statuses).find((s) => s.category === "severe");
    expect(bad?.description).toBe("Severe Delays");
    expect(bad?.reason).toMatch(/delays/i);
  });
  it("unknown / missing severity is 'unknown', NEVER 'good'", () => {
    const s = parseLineStatuses([{ id: "x", name: "X", modeName: "tube", lineStatuses: [{ statusSeverity: 999 }, {}] }], NOW);
    expect(s.lines[0]!.statuses.map((x) => x.category)).toEqual(["unknown", "unknown"]);
    expect(isDisruption("unknown")).toBe(false); // not a claimed disruption either: shown as "status unclear"
  });
  it("tolerates a missing status list and skips unidentifiable lines instead of guessing", () => {
    const s = parseLineStatuses([{ id: "a", name: "A", modeName: "dlr" }, { name: "no id" }, null, 7], NOW);
    expect(s.lines.map((l) => l.lineId)).toEqual(["a"]);
    expect(s.lines[0]!.statuses).toEqual([]);
  });
  it("rejects responses that are not a list, or where nothing is understandable", () => {
    expect(() => parseLineStatuses({ message: "oops" }, NOW)).toThrow(TransportError);
    expect(() => parseLineStatuses([{ foo: 1 }, { bar: 2 }], NOW)).toThrow(/understood/);
    expect(parseLineStatuses([], NOW).lines).toEqual([]);
  });
  it("ignores TfL's 0001-01-01 'no date' placeholder", () => {
    const s = parseLineStatuses([{ id: "a", name: "A", modeName: "tube", lineStatuses: [{ statusSeverity: 6, validityPeriods: [{ fromDate: "0001-01-01T00:00:00", toDate: "0001-01-01T00:00:00", isNow: true }] }] }], NOW);
    expect(s.lines[0]!.statuses[0]).toMatchObject({ validFrom: null, validTo: null });
  });
});

describe("TfL journey parser (REAL recorded Journey Planner response)", () => {
  const journeys = parseJourneys(fixture("tfl-journey.json"), "Europe/London");

  it("returns the planner's journeys with real durations, legs and lines", () => {
    expect(journeys).toHaveLength(3);
    const j = journeys[0]!;
    expect(j.minutes).toBe(32);
    expect(j.legs.map((l) => l.mode)).toEqual(["walking", "tube", "walking"]);
    expect(j.lineIds).toEqual(["jubilee"]);
    expect(j.walkingMinutes).toBe(20);
    expect(j.transfers).toBe(0);
    expect(j.disrupted).toBe(false);
  });
  it("departure + duration is consistent with arrival (we do not invent times)", () => {
    for (const j of journeys) expect((j.arrival.getTime() - j.departure.getTime()) / 60_000).toBe(j.minutes);
  });
  it("treats TfL local times as Europe/London, in winter (UTC) and summer (BST)", () => {
    expect(journeys[0]!.departure.toISOString()).toBe("2026-12-10T08:23:00.000Z");
    const summer = JSON.parse(JSON.stringify(fixture("tfl-journey.json")));
    summer.journeys[0].startDateTime = "2026-07-10T08:23:00";
    summer.journeys[0].arrivalDateTime = "2026-07-10T08:55:00";
    expect(parseJourneys(summer, "Europe/London")[0]!.departure.toISOString()).toBe("2026-07-10T07:23:00.000Z");
  });
  it("flags disrupted legs", () => {
    const d = JSON.parse(JSON.stringify(fixture("tfl-journey.json")));
    d.journeys[0].legs[1].isDisrupted = true;
    expect(parseJourneys(d, "Europe/London")[0]!.disrupted).toBe(true);
  });
  it("counts transfers between vehicle legs", () => {
    const d = JSON.parse(JSON.stringify(fixture("tfl-journey.json")));
    d.journeys[0].legs.splice(2, 0, { mode: { id: "bus" }, duration: 5, instruction: { summary: "Bus 12" }, routeOptions: [{ name: "12", lineIdentifier: { id: "12" } }] });
    const j = parseJourneys(d, "Europe/London")[0]!;
    expect(j.transfers).toBe(1);
    expect(j.lineIds).toEqual(["jubilee", "12"]);
  });
  it("skips journeys it cannot fully understand; rejects a response with no journey list", () => {
    expect(parseJourneys({ journeys: [{ startDateTime: "2026-12-10T08:00:00" }, "x"] }, "Europe/London")).toEqual([]);
    expect(() => parseJourneys({ lines: [] }, "Europe/London")).toThrow(TransportError);
    expect(() => parseJourneys(null, "Europe/London")).toThrow(TransportError);
  });
});

describe("severity helpers", () => {
  it("only serious categories are pushed as alerts", () => {
    for (const c of ["severe", "suspended", "part_suspended", "closed", "part_closed", "reduced", "diverted"] as const) expect(isAlertable(c)).toBe(true);
    for (const c of ["good", "minor", "info", "planned", "unknown"] as const) expect(isAlertable(c)).toBe(false);
    expect(ALERT_CATEGORIES.size).toBe(7);
  });
  it("worstCategory picks the most serious", () => {
    expect(worstCategory([])).toBe("good");
    expect(worstCategory(["minor", "severe", "info"])).toBe("severe");
    expect(worstCategory(["part_suspended", "severe"])).toBe("part_suspended");
    expect(worstCategory(["suspended", "closed"])).toBe("suspended");
  });
});

describe("time zones", () => {
  it("converts local wall-clock times to instants across DST", () => {
    expect(localToUtc(2026, 12, 10, 9, 0, "Europe/London").toISOString()).toBe("2026-12-10T09:00:00.000Z");
    expect(localToUtc(2026, 7, 10, 9, 0, "Europe/London").toISOString()).toBe("2026-07-10T08:00:00.000Z");
    expect(localToUtc(2026, 3, 29, 12, 0, "Europe/London").toISOString()).toBe("2026-03-29T11:00:00.000Z"); // BST starts that day
    expect(localToUtc(2026, 10, 25, 12, 0, "Europe/London").toISOString()).toBe("2026-10-25T12:00:00.000Z"); // GMT again
    expect(localToUtc(2026, 7, 10, 9, 0, "America/New_York").toISOString()).toBe("2026-07-10T13:00:00.000Z");
  });
  it("round-trips and reports weekday correctly", () => {
    const d = localToUtc(2026, 12, 10, 8, 45, "Europe/London");
    expect(utcToLocal(d, "Europe/London")).toMatchObject({ year: 2026, month: 12, day: 10, hour: 8, minute: 45, weekday: 4 }); // Thursday
    expect(utcToLocal(new Date("2026-12-13T12:00:00Z"), "Europe/London").weekday).toBe(7); // Sunday
    expect(formatLocalTime(new Date("2026-07-10T07:23:00Z"), "Europe/London")).toBe("08:23");
  });
  it("local date keys use the LOCAL day (a late-night UTC time can be 'tomorrow' in Asia)", () => {
    expect(localDateKey(new Date("2026-12-10T23:30:00Z"), "Europe/London")).toBe("2026-12-10");
    expect(localDateKey(new Date("2026-12-10T23:30:00Z"), "Asia/Karachi")).toBe("2026-12-11");
  });
  it("applies a time column to the local day of a reference instant", () => {
    expect(timeOnLocalDay(new Date("2026-07-10T23:30:00Z"), "09:00:00", "Europe/London").toISOString()).toBe("2026-07-11T08:00:00.000Z"); // 23:30Z = 00:30 BST on the 11th
    expect(timeOnLocalDay(new Date("2026-07-10T22:30:00Z"), "09:00:00", "Europe/London").toISOString()).toBe("2026-07-10T08:00:00.000Z"); // 23:30 BST is still the 10th
  });
  it("validates zone names and parses local ISO strings", () => {
    expect(isValidTimeZone("Europe/London")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(() => parseLocalIso("not a date", "Europe/London")).toThrow();
  });
});

describe("postcodes", () => {
  it("extracts and normalises UK postcodes from free text", () => {
    expect(extractPostcode("10 Downing Street, London sw1a2aa")).toBe("SW1A 2AA");
    expect(extractPostcode("flat 2, E14 5AB")).toBe("E14 5AB");
    expect(extractPostcode("M1 1AE")).toBe("M1 1AE");
    expect(outwardCode("SW1A 2AA")).toBe("SW1A");
  });
  it("returns null when there is no postcode (we never guess or geocode)", () => {
    expect(extractPostcode("221B Baker Street")).toBeNull();
    expect(extractPostcode("")).toBeNull();
    expect(extractPostcode(null)).toBeNull();
    expect(extractPostcode("PO Box 12345")).toBeNull();
  });
});

describe("TfL adapter HTTP behaviour (fake fetch; no network)", () => {
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const adapter = (impl: typeof fetch, extra = {}) => createTflAdapter({ fetchImpl: impl, retries: 2, timeoutMs: 500, ...extra });

  it("fetches and parses statuses, sending the app key but never leaking it", async () => {
    let seen = "";
    const a = adapter(async (u) => { seen = String(u); return ok(fixture("tfl-line-status.json")); }, { appKey: "SECRET-KEY-123" });
    const snap = await a.fetchLineStatuses();
    expect(snap.lines).toHaveLength(20);
    expect(seen).toContain("/Line/Mode/tube,dlr,elizabeth-line,overground,tram/Status");
    expect(seen).toContain("app_key=SECRET-KEY-123");
  });
  it("retries server errors, then reports 'unavailable' without leaking the key", async () => {
    let calls = 0;
    const a = adapter(async () => { calls++; return new Response("boom", { status: 503 }); }, { appKey: "SECRET-KEY-123" });
    const err = await a.fetchLineStatuses().catch((e) => e);
    expect(err).toBeInstanceOf(TransportError);
    expect(err.code).toBe("unavailable");
    expect(calls).toBe(3);
    expect(String(err.message)).not.toContain("SECRET-KEY-123");
  });
  it("recovers when a retry succeeds", async () => {
    let calls = 0;
    const a = adapter(async () => (++calls < 2 ? new Response("x", { status: 502 }) : ok(fixture("tfl-line-status.json"))));
    expect((await a.fetchLineStatuses()).lines).toHaveLength(20);
    expect(calls).toBe(2);
  });
  it("network failure -> 'unavailable' (message never includes the URL / key)", async () => {
    const a = adapter(async (u) => { throw new Error(`connect ECONNREFUSED ${String(u)}`); }, { appKey: "SECRET-KEY-123" });
    const err = await a.fetchLineStatuses().catch((e) => e);
    expect(err.code).toBe("unavailable");
    expect(String(err.message)).not.toContain("SECRET");
  });
  it("429 is reported immediately as rate_limited (no hammering)", async () => {
    let calls = 0;
    const err = await adapter(async () => { calls++; return new Response("slow down", { status: 429 }); }).fetchLineStatuses().catch((e) => e);
    expect(err.code).toBe("rate_limited");
    expect(calls).toBe(1);
  });
  it("non-JSON and wrong-shape bodies are invalid_response, not silently empty", async () => {
    expect((await adapter(async () => new Response("<html>", { status: 200 })).fetchLineStatuses().catch((e) => e)).code).toBe("invalid_response");
    expect((await adapter(async () => ok({ error: "x" })).fetchLineStatuses().catch((e) => e)).code).toBe("invalid_response");
  });
  it("lists lines and plans journeys with the arrive-by parameters in London local time", async () => {
    let planUrl = "";
    const a = adapter(async (u) => {
      const s = String(u);
      if (s.includes("/Journey/")) { planUrl = s; return ok(fixture("tfl-journey.json")); }
      return ok([{ id: "jubilee", name: "Jubilee", modeName: "tube" }, { id: "x" }]);
    });
    expect(await a.listLines()).toEqual([{ lineId: "jubilee", name: "Jubilee", mode: "tube" }]);
    const js = await a.planJourney!({ fromPostcode: "SW1A 2AA", toPostcode: "E14 5AB", arriveBy: new Date("2026-07-10T08:00:00Z"), timeZone: "Europe/London" });
    expect(js).toHaveLength(3);
    expect(planUrl).toContain("/Journey/JourneyResults/SW1A2AA/to/E145AB");
    expect(planUrl).toContain("timeIs=Arriving");
    expect(planUrl).toContain("date=20260710");
    expect(planUrl).toContain("time=0900"); // 08:00Z is 09:00 BST
  });
  it("an ambiguous location (HTTP 300) is surfaced, not guessed", async () => {
    const a = adapter(async () => ok({ toLocationDisambiguation: {} }, 300));
    expect((await a.planJourney!({ fromPostcode: "SW1A 2AA", toPostcode: "E14 5AB", arriveBy: NOW, timeZone: "Europe/London" }).catch((e) => e)).code).toBe("ambiguous_location");
  });
  it("400 and 404 map to bad_request / not_found without retrying", async () => {
    let calls = 0;
    expect((await adapter(async () => { calls++; return new Response("", { status: 400 }); }).fetchLineStatuses().catch((e) => e)).code).toBe("bad_request");
    expect((await adapter(async () => new Response("", { status: 404 })).fetchLineStatuses().catch((e) => e)).code).toBe("not_found");
    expect(calls).toBe(1);
  });
  it("carries the required attribution", () => {
    expect(createTflAdapter({ fetchImpl: fetch }).attribution).toBe("Powered by TfL Open Data");
  });
});

describe.skipIf(process.env.TFL_LIVE !== "1")("TfL LIVE API (opt-in: TFL_LIVE=1)", () => {
  it("the real API still returns what our parser understands", async () => {
    const a = createTflAdapter();
    const snap = await a.fetchLineStatuses();
    expect(snap.lines.length).toBeGreaterThan(10);
    const lines = await a.listLines();
    expect(lines.some((l) => l.lineId === "elizabeth")).toBe(true);
    const js = await a.planJourney!({ fromPostcode: "SW1A 2AA", toPostcode: "E14 5AB", arriveBy: new Date(Date.now() + 86_400_000), timeZone: "Europe/London" });
    expect(js.length).toBeGreaterThan(0);
  }, 60_000);
});
