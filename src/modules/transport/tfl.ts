import { tflCategory } from "./severity";
import { parseLocalIso } from "./tz";
import {
  TransportError, type Journey, type JourneyLeg, type LineStatus, type LineStatusEntry, type PlanRequest,
  type StatusSnapshot, type TransportAdapter,
} from "./types";

// Transport for London Unified API. Data: "Powered by TfL Open Data" (attribution is required wherever it is shown).
// Production use needs a registered app key (TFL_APP_KEY); without one TfL applies a low anonymous rate limit.
export const TFL_MODES = ["tube", "dlr", "elizabeth-line", "overground", "tram"] as const;
const JOURNEY_MODES = ["tube", "dlr", "elizabeth-line", "overground", "tram", "national-rail", "bus", "walking"];
const VEHICLE_EXCLUDED = new Set(["walking", "cycle"]);

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const date = (v: unknown): Date | null => {
  const s = str(v);
  const d = s ? new Date(s) : null;
  return d && !Number.isNaN(d.getTime()) && d.getUTCFullYear() > 1900 ? d : null; // TfL uses 0001-01-01 for "none"
};

// ---------------------------------------------------------------------------
// Parsers (pure; tested against REAL recorded responses in tests/fixtures)
// ---------------------------------------------------------------------------
export function parseLineStatuses(json: unknown, fetchedAt: Date): StatusSnapshot {
  if (!Array.isArray(json)) throw new TransportError("invalid_response", "TfL line status response was not a list");
  const lines: LineStatus[] = [];
  for (const raw of json) {
    if (!isObj(raw)) continue;
    const lineId = str(raw.id);
    const name = str(raw.name);
    if (!lineId || !name) continue; // cannot identify the line: skip rather than guess
    const statuses: LineStatusEntry[] = (Array.isArray(raw.lineStatuses) ? raw.lineStatuses : []).filter(isObj).map((s) => {
      const code = num(s.statusSeverity);
      const periods = Array.isArray(s.validityPeriods) ? s.validityPeriods.filter(isObj) : [];
      const p = periods.find((x) => x.isNow === true) ?? periods[0];
      return {
        rawSeverity: code ?? -1,
        category: code === null ? "unknown" : tflCategory(code),
        description: str(s.statusSeverityDescription) ?? "Status unclear",
        reason: str(s.reason),
        validFrom: p ? date(p.fromDate) : null,
        validTo: p ? date(p.toDate) : null,
      };
    });
    lines.push({ provider: "tfl", lineId, name, mode: str(raw.modeName) ?? "unknown", statuses });
  }
  if (lines.length === 0 && json.length > 0) throw new TransportError("invalid_response", "No line in the TfL response could be understood");
  return { provider: "tfl", fetchedAt, lines };
}

export function parseJourneys(json: unknown, timeZone: string): Journey[] {
  if (!isObj(json) || !Array.isArray(json.journeys)) throw new TransportError("invalid_response", "TfL journey response had no journeys");
  const out: Journey[] = [];
  for (const j of json.journeys) {
    if (!isObj(j)) continue;
    const start = str(j.startDateTime), arr = str(j.arrivalDateTime), minutes = num(j.duration);
    if (!start || !arr || minutes === null || !Array.isArray(j.legs)) continue;
    const legs: JourneyLeg[] = j.legs.filter(isObj).map((l) => {
      const mode = isObj(l.mode) ? (str(l.mode.id) ?? "unknown") : "unknown";
      const opts = Array.isArray(l.routeOptions) ? l.routeOptions.filter(isObj) : [];
      const lineIds = opts.map((o) => (isObj(o.lineIdentifier) ? str(o.lineIdentifier.id) : null)).filter((x): x is string => !!x);
      const lineNames = opts.map((o) => str(o.name)).filter((x): x is string => !!x);
      const disruptions = Array.isArray(l.disruptions) ? l.disruptions.length : 0;
      return {
        mode, minutes: num(l.duration) ?? 0, summary: (isObj(l.instruction) ? str(l.instruction.summary) : null) ?? mode,
        lineIds, lineNames, disrupted: l.isDisrupted === true || disruptions > 0,
      };
    });
    const vehicle = legs.filter((l) => !VEHICLE_EXCLUDED.has(l.mode));
    out.push({
      departure: parseLocalIso(start, timeZone), arrival: parseLocalIso(arr, timeZone), minutes, legs,
      disrupted: legs.some((l) => l.disrupted),
      lineIds: [...new Set(vehicle.flatMap((l) => l.lineIds))],
      walkingMinutes: legs.filter((l) => l.mode === "walking").reduce((t, l) => t + l.minutes, 0),
      transfers: Math.max(vehicle.length - 1, 0),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
export interface TflOptions {
  fetchImpl?: typeof fetch;
  appKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  retries?: number;
}

export function createTflAdapter(opts: TflOptions = {}): TransportAdapter {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl ?? "https://api.tfl.gov.uk";
  const key = opts.appKey ?? process.env.TFL_APP_KEY;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const retries = opts.retries ?? 2;

  async function get(path: string, query: Record<string, string> = {}): Promise<{ status: number; json: unknown }> {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    if (key) url.searchParams.set("app_key", key);
    let last: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 300 * attempt));
      try {
        const res = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json" } });
        if (res.status === 429) throw new TransportError("rate_limited", "TfL rate limit reached", 429);
        if (res.status >= 500) { last = new TransportError("unavailable", `TfL returned ${res.status}`, res.status); continue; }
        if (res.status === 404) throw new TransportError("not_found", "TfL could not find that", 404);
        if (res.status === 400) throw new TransportError("bad_request", "TfL rejected the request", 400);
        let json: unknown;
        try { json = await res.json(); } catch { throw new TransportError("invalid_response", "TfL returned something that is not JSON", res.status); }
        return { status: res.status, json };
      } catch (e) {
        if (e instanceof TransportError && e.code !== "unavailable") throw e;
        // Never include the URL (it carries the app key) in messages.
        last = e instanceof TransportError ? e : new TransportError("unavailable", "Could not reach TfL");
      }
    }
    throw last instanceof TransportError ? last : new TransportError("unavailable", "Could not reach TfL");
  }

  return {
    id: "tfl",
    displayName: "Transport for London",
    attribution: "Powered by TfL Open Data",

    async fetchLineStatuses() {
      const { json } = await get(`/Line/Mode/${TFL_MODES.join(",")}/Status`);
      return parseLineStatuses(json, new Date());
    },

    async listLines() {
      const { json } = await get(`/Line/Mode/${TFL_MODES.join(",")}`);
      if (!Array.isArray(json)) throw new TransportError("invalid_response", "TfL line list was not a list");
      return json.filter(isObj).flatMap((l) => {
        const lineId = str(l.id), name = str(l.name), mode = str(l.modeName);
        return lineId && name && mode ? [{ lineId, name, mode }] : [];
      });
    },

    async planJourney(req: PlanRequest) {
      const l = new Intl.DateTimeFormat("en-GB", { timeZone: req.timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
        .formatToParts(req.arriveBy).reduce<Record<string, string>>((a, p) => ((a[p.type] = p.value), a), {});
      const compact = (p: string) => encodeURIComponent(p.replace(/\s+/g, ""));
      const { status, json } = await get(`/Journey/JourneyResults/${compact(req.fromPostcode)}/to/${compact(req.toPostcode)}`, {
        timeIs: "Arriving", date: `${l.year}${l.month}${l.day}`, time: `${l.hour}${l.minute}`, mode: JOURNEY_MODES.join(","),
      });
      if (status === 300) throw new TransportError("ambiguous_location", "TfL could not tell which location was meant");
      return parseJourneys(json, req.timeZone);
    },
  };
}
