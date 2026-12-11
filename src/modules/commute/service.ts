import { z } from "zod";
import { AppError } from "../errors";
import { primaryTenant } from "../onboarding/profile";
import { getTransportStatus, type Freshness } from "../transport/poller";
import { extractPostcode } from "../transport/postcode";
import { isDisruption } from "../transport/severity";
import { timeOnLocalDay, utcToLocal } from "../transport/tz";
import { TransportError, type Journey, type TransportAdapter } from "../transport/types";
import { withTenant, type TenantContext } from "../tenancy/withTenant";
import { calculateDeparture, type DepartureResult, type LineDisruption, type PlanInput } from "./departure";

export const PROVIDER = "tfl";
const CONSENT_KIND = "tfl_journey_planner_postcodes";
const CONSENT_VERSION = "2026-12";

export const commuteSettingsSchema = z.object({
  typicalJourneyMinutes: z.number().int("Use whole minutes").min(1, "Enter at least 1 minute").max(600, "That is more than 10 hours").nullable(),
  disruptionExtraMinutes: z.number().int().min(0).max(120),
  lineIds: z.array(z.string().trim().min(1).max(60)).max(30),
  livePlanningConsent: z.boolean(),
});

export interface CommuteSettings {
  typicalJourneyMinutes: number | null;
  disruptionExtraMinutes: number;
  lineIds: string[];
  livePlanningConsent: boolean;
  /** True when a postcode was found in BOTH the home and the work address. Addresses are never geocoded. */
  hasPostcodes: boolean;
  homePostcode: string | null;
  workPostcode: string | null;
  arrivalTime: string | null;
  bufferMinutes: number;
  workingDays: number[];
  timeZone: string;
}

async function ctxFor(userId: string): Promise<TenantContext> {
  return (await primaryTenant(userId))?.ctx ?? { userId, organisationId: null };
}

export async function getCommuteSettings(userId: string, provider: string = PROVIDER): Promise<CommuteSettings | null> {
  const ctx = await ctxFor(userId);
  return withTenant(ctx, async (tx) => {
    const p = (await tx.query("SELECT * FROM commute_profiles WHERE user_id=$1", [userId])).rows[0];
    if (!p) return null;
    const lines = (await tx.query("SELECT line_id FROM commute_lines WHERE user_id=$1 AND provider=$2 ORDER BY line_id", [userId, provider])).rows;
    const office = p.office_id ? (await tx.query("SELECT address FROM offices WHERE id=$1", [p.office_id])).rows[0] : null;
    const home = extractPostcode(p.home_address);
    const work = extractPostcode(office?.address ?? p.work_address);
    return {
      typicalJourneyMinutes: p.typical_journey_minutes ?? null,
      disruptionExtraMinutes: p.disruption_extra_minutes,
      lineIds: lines.map((l) => l.line_id as string),
      livePlanningConsent: !!p.live_planning_consent_at,
      hasPostcodes: !!home && !!work,
      homePostcode: home, workPostcode: work,
      arrivalTime: p.arrival_time ? String(p.arrival_time).slice(0, 5) : null,
      bufferMinutes: p.buffer_minutes,
      workingDays: p.working_days,
      timeZone: p.timezone,
    };
  });
}

/** Saves commute preferences. Turning live planning on/off is recorded as an append-only consent event. */
export async function saveCommuteSettings(userId: string, input: unknown, provider: string = PROVIDER): Promise<void> {
  const d = commuteSettingsSchema.parse(input);
  const lineIds = [...new Set(d.lineIds)];
  await withTenant({ userId, organisationId: null }, async (tx) => {
    const p = (await tx.query("SELECT live_planning_consent_at FROM commute_profiles WHERE user_id=$1 FOR UPDATE", [userId])).rows[0];
    if (!p) throw new AppError("Please complete your commute setup first.", 409);
    if (lineIds.length) {
      const known = (await tx.query("SELECT line_id FROM transport_lines WHERE provider=$1 AND line_id = ANY($2)", [provider, lineIds])).rows.map((r) => r.line_id);
      const unknown = lineIds.filter((l) => !known.includes(l));
      if (unknown.length) throw new AppError("One of the selected lines is not recognised. Please refresh the page and try again.", 400);
    }
    await tx.query("DELETE FROM commute_lines WHERE user_id=$1 AND provider=$2", [userId, provider]);
    for (const l of lineIds) await tx.query("INSERT INTO commute_lines (user_id, provider, line_id) VALUES ($1,$2,$3)", [userId, provider, l]);

    const had = !!p.live_planning_consent_at;
    await tx.query(
      `UPDATE commute_profiles SET typical_journey_minutes=$2, disruption_extra_minutes=$3, updated_at=now(),
         live_planning_consent_at = CASE WHEN $4 THEN COALESCE(live_planning_consent_at, now()) ELSE NULL END WHERE user_id=$1`,
      [userId, d.typicalJourneyMinutes, d.disruptionExtraMinutes, d.livePlanningConsent],
    );
    if (d.livePlanningConsent && !had) await tx.query("INSERT INTO consents (user_id, kind, version) VALUES ($1,$2,$3)", [userId, CONSENT_KIND, CONSENT_VERSION]);
    if (!d.livePlanningConsent && had) await tx.query("INSERT INTO consents (user_id, kind, version) VALUES ($1,$2,$3)", [userId, `${CONSENT_KIND}_withdrawn`, CONSENT_VERSION]);
  });
}

// ---------------------------------------------------------------------------
// Today's plan
// ---------------------------------------------------------------------------
export interface TodayPlan {
  state: "not_configured" | "not_a_working_day" | "after_arrival" | "ready";
  message: string | null;
  arrivalTime: string | null;
  arriveBy: Date | null;
  result: DepartureResult | null;
  freshness: Freshness;
  lastSuccessAt: Date | null;
  /** Active disruption on any line the user selected (shown even when live planning is off). */
  yourLines: { lineId: string; name: string; category: LineDisruption["category"]; description: string }[];
  /** True if this request sent the user's postcodes to the journey-planner provider. */
  sentPostcodesToProvider: boolean;
  plannerNote: string | null;
  attribution: string;
  /** The person's departure buffer in minutes (null until commute is configured). */
  bufferMinutes: number | null;
}

// In-process cache so page views do not hammer the provider (TfL rate limits). Keyed by user + target time.
// Per process only: acceptable for one instance; replace with a shared cache when scaling out (Phase 7).
const PLAN_TTL_MS = 5 * 60_000;
const planCache = new Map<string, { at: number; journeys: Journey[] }>();
// Short negative cache: during a provider outage we do not make every page view wait for another timeout (QA DEF-014).
const FAILURE_TTL_MS = 60_000;
const planFailures = new Map<string, { at: number; note: string }>();
export const clearPlanCache = () => { planCache.clear(); planFailures.clear(); };

const DAY_NAMES = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
/** The next working day after today (1 = tomorrow), as a human label, or null if the user has no working days. */
export function nextWorkingDay(todayWeekday: number, workingDays: number[]): { label: string; daysAhead: number } | null {
  for (let i = 1; i <= 7; i++) {
    const wd = ((todayWeekday - 1 + i) % 7) + 1;
    if (workingDays.includes(wd)) return { label: i === 1 ? "tomorrow" : DAY_NAMES[wd]!, daysAhead: i };
  }
  return null;
}

export async function getTodayPlan(userId: string, adapter: TransportAdapter | null, now: Date = new Date()): Promise<TodayPlan> {
  const provider = adapter?.id ?? PROVIDER;
  const s = await getCommuteSettings(userId, provider);
  const status = await getTransportStatus(provider, userId, now);
  const base = {
    freshness: status.freshness, lastSuccessAt: status.lastSuccessAt, sentPostcodesToProvider: false, plannerNote: null as string | null,
    attribution: adapter?.attribution ?? "Powered by TfL Open Data", yourLines: [] as TodayPlan["yourLines"], bufferMinutes: null as number | null,
  };
  if (!s || !s.arrivalTime) {
    return { ...base, state: "not_configured", message: "Finish your commute setup to see your departure time.", arrivalTime: null, arriveBy: null, result: null };
  }
  const tz = s.timeZone;
  base.bufferMinutes = s.bufferMinutes;
  const weekday = utcToLocal(now, tz).weekday;
  const mine = status.incidents.filter((i) => s.lineIds.includes(i.lineId) && isDisruption(i.category));
  const yourLines = mine.map((i) => ({ lineId: i.lineId, name: i.lineName, category: i.category, description: i.description }));
  if (!s.workingDays.includes(weekday)) {
    return { ...base, yourLines, state: "not_a_working_day", message: "Today is not one of your working days.", arrivalTime: s.arrivalTime, arriveBy: null, result: null };
  }

  const arriveBy = timeOnLocalDay(now, s.arrivalTime, tz);
  // After the required arrival time, today's commute is over. Do not tell someone they are "late" all afternoon (QA DEF-010).
  if (now.getTime() > arriveBy.getTime()) {
    const next = nextWorkingDay(weekday, s.workingDays);
    return {
      ...base, yourLines, state: "after_arrival", arrivalTime: s.arrivalTime, arriveBy, result: null,
      message: next ? `Today's commute is over. Your next commute is ${next.label}, arriving by ${s.arrivalTime}.` : "Today's commute is over.",
    };
  }
  const target = new Date(arriveBy.getTime() - s.bufferMinutes * 60_000);
  const allDisruptions: LineDisruption[] = status.incidents.map((i) => ({ lineId: i.lineId, lineName: i.lineName, category: i.category }));
  const userLines: LineDisruption[] = mine.map((i) => ({ lineId: i.lineId, lineName: i.lineName, category: i.category }));

  let plan: PlanInput | null = null;
  let plannerNote: string | null = null;
  let sent = false;
  if (s.livePlanningConsent && s.homePostcode && s.workPostcode && adapter?.planJourney) {
    // the key includes the postcodes, so changing an address never serves a journey planned for the old one (QA DEF-012)
    const key = `${userId}:${s.homePostcode}:${s.workPostcode}:${target.toISOString()}`;
    const hit = planCache.get(key);
    const failed = planFailures.get(key);
    let shortCircuited = false;
    try {
      let journeys: Journey[];
      if (failed && now.getTime() - failed.at < FAILURE_TTL_MS) { shortCircuited = true; throw new TransportError("unavailable", "recently failed"); }
      if (hit && now.getTime() - hit.at < PLAN_TTL_MS) journeys = hit.journeys;
      else {
        journeys = await adapter.planJourney({ fromPostcode: s.homePostcode, toPostcode: s.workPostcode, arriveBy: target, timeZone: tz });
        planCache.set(key, { at: now.getTime(), journeys });
        sent = true; // postcodes were transmitted to the provider on THIS request
      }
      plan = { kind: "live", journeys };
      planFailures.delete(key);
    } catch (e) {
      // The window starts at the last REAL attempt; serving the cached failure must not extend it (otherwise it never recovers).
      if (!shortCircuited) planFailures.set(key, { at: now.getTime(), note: "failed" });
      plannerNote = e instanceof TransportError && e.code === "ambiguous_location"
        ? "The journey planner could not pin down one of your postcodes, so your typical journey time was used instead."
        : "Live journey times are unavailable right now, so your typical journey time was used instead.";
    }
  } else if (s.livePlanningConsent && (!s.homePostcode || !s.workPostcode)) {
    plannerNote = "Live journey planning needs a UK postcode in both your home and work addresses.";
  }
  if (!plan) {
    plan = s.typicalJourneyMinutes
      ? { kind: "baseline", typicalMinutes: s.typicalJourneyMinutes, extraMinutesIfDisrupted: s.disruptionExtraMinutes, userLines }
      : { kind: "none", reason: "No typical journey time has been entered." };
  }

  const result = calculateDeparture({ arriveBy, bufferMinutes: s.bufferMinutes, now, plan, activeDisruptions: allDisruptions, freshness: status.freshness }, tz);
  return { ...base, yourLines, state: "ready", message: null, arrivalTime: s.arrivalTime, arriveBy, result, sentPostcodesToProvider: sent, plannerNote };
}
