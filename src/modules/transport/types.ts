// Provider-neutral transport model. Adapters translate a provider's API into these types and NEVER invent data:
// if the provider cannot answer, they throw TransportError and callers show "unavailable" — not a guess.

export type SeverityCategory =
  | "good"        // no issues
  | "minor"       // minor delays
  | "severe"      // severe delays
  | "reduced"     // reduced service
  | "part_suspended"
  | "suspended"
  | "part_closed"
  | "closed"
  | "diverted"
  | "planned"     // planned engineering / closures
  | "info"        // information only (e.g. step-free access, exit only)
  | "unknown";

export interface LineStatusEntry {
  /** Provider severity code (kept for audit/debug). */
  rawSeverity: number;
  category: SeverityCategory;
  description: string;
  reason: string | null;
  validFrom: Date | null;
  validTo: Date | null;
}

export interface LineStatus {
  provider: string;
  lineId: string;
  name: string;
  mode: string;
  statuses: LineStatusEntry[];
}

export interface StatusSnapshot {
  provider: string;
  fetchedAt: Date;
  lines: LineStatus[];
}

export interface JourneyLeg {
  mode: string;
  minutes: number;
  summary: string;
  lineIds: string[];
  lineNames: string[];
  disrupted: boolean;
}

export interface Journey {
  departure: Date;
  arrival: Date;
  minutes: number;
  legs: JourneyLeg[];
  disrupted: boolean;
  /** Distinct line ids used, in order. */
  lineIds: string[];
  walkingMinutes: number;
  /** Number of vehicle legs minus one (changes between services). */
  transfers: number;
}

export interface PlanRequest {
  fromPostcode: string;
  toPostcode: string;
  /** The instant the user must ARRIVE by (absolute time). */
  arriveBy: Date;
  /** IANA time zone the provider interprets times in (TfL: Europe/London). */
  timeZone: string;
}

export interface TransportAdapter {
  readonly id: string;
  readonly displayName: string;
  /** Text that must be shown wherever this provider's data is displayed. */
  readonly attribution: string;
  fetchLineStatuses(): Promise<StatusSnapshot>;
  listLines(): Promise<{ lineId: string; name: string; mode: string }[]>;
  planJourney?(req: PlanRequest): Promise<Journey[]>;
}

export type TransportErrorCode =
  | "unavailable"        // network error / timeout / 5xx
  | "rate_limited"
  | "invalid_response"   // provider answered but not in the documented shape
  | "ambiguous_location"
  | "not_found"
  | "bad_request";

export class TransportError extends Error {
  constructor(readonly code: TransportErrorCode, message: string, readonly status?: number) {
    super(message);
  }
}
