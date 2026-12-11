// Departure calculation. PURE: no clock, no network, no database — everything arrives as input, so it is exhaustively testable.
//
// Two bases, never blended silently:
//   live_journey      a real journey from the provider's planner (its times already reflect disruptions it knows about)
//   baseline_estimate the user's OWN typical door-to-door minutes (+ an extra-time allowance the user chose for disruption days)
// If neither is available we say so ("insufficient_data") instead of guessing.
import type { Journey } from "../transport/types";
import { isAlertable, isDisruption } from "../transport/severity";
import type { Freshness } from "../transport/poller";
import type { SeverityCategory } from "../transport/types";

export type ArrivalStatus = "on_track" | "minor_delay" | "at_risk" | "likely_late" | "unknown";

export interface LineDisruption { lineId: string; lineName: string; category: SeverityCategory }

export type PlanInput =
  | { kind: "live"; journeys: Journey[] }
  | { kind: "baseline"; typicalMinutes: number; extraMinutesIfDisrupted: number; userLines: LineDisruption[] }
  | { kind: "none"; reason: string };

export interface DepartureInput {
  /** Latest acceptable arrival at the destination (the user's required arrival time). */
  arriveBy: Date;
  /** Safety buffer in minutes: we aim to arrive this long BEFORE arriveBy. */
  bufferMinutes: number;
  now: Date;
  plan: PlanInput;
  /** Active incidents (any severity) on lines the journey uses; used for notes and status. */
  activeDisruptions: LineDisruption[];
  freshness: Freshness;
}

export interface Alternative { departure: Date; arrival: Date; minutes: number; lineIds: string[] }

export interface DepartureResult {
  basis: "live_journey" | "baseline_estimate" | "insufficient_data";
  status: ArrivalStatus;
  recommendedDeparture: Date | null;
  expectedArrival: Date | null;
  journeyMinutes: number | null;
  walkingMinutes: number | null;
  transfers: number | null;
  /** Minutes until the recommended departure; negative = the time has passed. */
  minutesUntilLeave: number | null;
  /** Latest the user could leave and still arrive by arriveBy (ignoring the buffer). Null when unknown. */
  latestDeparture: Date | null;
  alternatives: Alternative[];
  affected: LineDisruption[];
  /** Supportive, plain-language lines for the UI / notifications. */
  messages: string[];
  /** Caveats that must be shown next to the numbers (estimates, stale data...). */
  notes: string[];
}

const MIN = 60_000;
const addMin = (d: Date, m: number) => new Date(d.getTime() + m * MIN);
const diffMin = (a: Date, b: Date) => Math.round((a.getTime() - b.getTime()) / MIN);
const hhmm = (d: Date, tz = "Europe/London") =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);

export function calculateDeparture(i: DepartureInput, timeZone = "Europe/London"): DepartureResult {
  const empty: DepartureResult = {
    basis: "insufficient_data", status: "unknown", recommendedDeparture: null, expectedArrival: null, journeyMinutes: null, walkingMinutes: null,
    transfers: null, minutesUntilLeave: null, latestDeparture: null, alternatives: [], affected: [], messages: [], notes: [],
  };
  const notes: string[] = [];
  if (i.freshness === "unavailable") notes.push("Live transport status is unavailable right now, so disruptions cannot be checked.");
  else if (i.freshness === "stale") notes.push("Live transport status is out of date (more than 15 minutes old).");

  const target = addMin(i.arriveBy, -i.bufferMinutes); // arrive by this instant

  // ------------------------------------------------------------------ live journey
  if (i.plan.kind === "live") {
    const fits = i.plan.journeys.filter((j) => j.arrival.getTime() <= target.getTime()).sort((a, b) => b.departure.getTime() - a.departure.getTime());
    if (fits.length === 0) {
      return { ...empty, status: "likely_late", notes, messages: [`We could not find a journey that arrives by ${hhmm(target, timeZone)}. Please check your route or consider travelling earlier.`] };
    }
    const best = fits[0]!;
    const leaveIn = diffMin(best.departure, i.now);
    const leaveNowArrival = addMin(i.now, best.minutes);
    let status: ArrivalStatus;
    if (leaveIn >= 0) status = best.disrupted ? "minor_delay" : "on_track";
    else if (leaveNowArrival.getTime() <= i.arriveBy.getTime()) status = "minor_delay"; // started later than planned but can still arrive on time
    else status = "likely_late";
    if (best.disrupted && status !== "likely_late") notes.push("Part of this journey is affected by disruption. The times shown already account for what the provider knows.");
    const affected = i.activeDisruptions.filter((d) => best.lineIds.includes(d.lineId));
    if (status === "on_track" && affected.some((a) => isAlertable(a.category))) status = "at_risk";

    const messages: string[] = [];
    if (leaveIn >= 0) messages.push(`Leave by ${hhmm(best.departure, timeZone)} to arrive around ${hhmm(best.arrival, timeZone)}.`);
    else if (status === "likely_late") messages.push(`The best journey would have left at ${hhmm(best.departure, timeZone)}. Leaving now, you would arrive around ${hhmm(leaveNowArrival, timeZone)}, after ${hhmm(i.arriveBy, timeZone)}. It may be worth letting your team know.`);
    else messages.push(`You are ${-leaveIn} minute${-leaveIn === 1 ? "" : "s"} past your planned departure. Leaving now you would arrive around ${hhmm(leaveNowArrival, timeZone)}.`);
    if (affected.length) messages.push(`Service update: ${affected.map((a) => a.lineName).join(", ")}.`);

    const seen = new Set([best.lineIds.join(",") + "@" + best.departure.getTime()]);
    const alternatives: Alternative[] = [];
    for (const j of fits.slice(1)) {
      const key = j.lineIds.join(",") + "@" + j.departure.getTime();
      if (seen.has(key)) continue;
      seen.add(key);
      alternatives.push({ departure: j.departure, arrival: j.arrival, minutes: j.minutes, lineIds: j.lineIds });
      if (alternatives.length === 2) break;
    }
    return {
      basis: "live_journey", status, recommendedDeparture: best.departure, expectedArrival: best.arrival, journeyMinutes: best.minutes,
      walkingMinutes: best.walkingMinutes, transfers: best.transfers, minutesUntilLeave: leaveIn,
      latestDeparture: addMin(i.arriveBy, -best.minutes), alternatives, affected, messages, notes,
    };
  }

  // ------------------------------------------------------------------ baseline (user's own typical time)
  if (i.plan.kind === "baseline") {
    const affected = i.plan.userLines.filter((l) => isDisruption(l.category));
    const alertable = affected.filter((a) => isAlertable(a.category));
    const usable = i.freshness === "fresh";
    const extra = usable && alertable.length > 0 ? i.plan.extraMinutesIfDisrupted : 0;
    const minutes = i.plan.typicalMinutes + extra;
    const departure = addMin(target, -minutes);
    const arrival = addMin(departure, minutes);
    const leaveIn = diffMin(departure, i.now);
    const leaveNowArrival = addMin(i.now, minutes);

    let status: ArrivalStatus;
    if (!usable) status = "unknown";
    else if (alertable.length > 0) status = "at_risk";
    else if (affected.length > 0) status = "minor_delay";
    else status = "on_track";
    if (leaveIn < 0) status = leaveNowArrival.getTime() <= i.arriveBy.getTime() ? (status === "on_track" ? "minor_delay" : status) : "likely_late";

    notes.push(`Estimated from your typical journey time of ${i.plan.typicalMinutes} minutes${extra ? `, plus ${extra} minutes you allow when your line is disrupted` : ""}. Turn on live journey planning for exact times.`);
    const messages: string[] = [];
    if (leaveIn >= 0) messages.push(`Leave by about ${hhmm(departure, timeZone)} to arrive around ${hhmm(arrival, timeZone)}.`);
    else if (status === "likely_late") messages.push(`Leaving now you would arrive around ${hhmm(leaveNowArrival, timeZone)}, after ${hhmm(i.arriveBy, timeZone)}. It may be worth letting your team know.`);
    else messages.push(`You are ${-leaveIn} minute${-leaveIn === 1 ? "" : "s"} past your planned departure. Leaving now you would arrive around ${hhmm(leaveNowArrival, timeZone)}.`);
    if (alertable.length) messages.push(`${alertable.map((a) => a.lineName).join(", ")} ${alertable.length > 1 ? "are" : "is"} disrupted. You may need to leave earlier or take another route.`);
    else if (affected.length) messages.push(`Minor delays on ${affected.map((a) => a.lineName).join(", ")}.`);

    return {
      basis: "baseline_estimate", status, recommendedDeparture: departure, expectedArrival: arrival, journeyMinutes: minutes, walkingMinutes: null, transfers: null,
      minutesUntilLeave: leaveIn, latestDeparture: addMin(i.arriveBy, -minutes), alternatives: [], affected, messages, notes,
    };
  }

  return { ...empty, notes: [...notes, i.plan.reason], messages: ["Add your typical journey time, or turn on live journey planning, to get a departure time."] };
}
