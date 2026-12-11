import type { SeverityCategory } from "./types";

/**
 * TfL status severity codes -> our categories. Source: TfL `GET /Line/Meta/Severity` (checked 2026-12-10).
 * Unknown codes map to "unknown" (shown as "status unclear"), never to "good".
 */
const TFL: Record<number, SeverityCategory> = {
  0: "info",           // Special Service
  1: "closed",
  2: "suspended",
  3: "part_suspended",
  4: "planned",        // Planned Closure
  5: "part_closed",    // Part Closure
  6: "severe",
  7: "reduced",
  8: "diverted",       // Bus Service (replacement)
  9: "minor",
  10: "good",
  11: "part_closed",
  12: "info",          // Exit Only
  13: "info",          // No Step Free Access
  14: "info",          // Change of frequency
  15: "diverted",
  16: "closed",        // Not Running
  17: "info",          // Issues Reported
  18: "good",          // No Issues
  19: "info",          // Information
  20: "closed",        // Service Closed
};

export function tflCategory(code: number): SeverityCategory {
  return TFL[code] ?? "unknown";
}

/** Categories that justify PUSHING a notification. Minor delays / info / planned are shown but not pushed (alert fatigue). */
export const ALERT_CATEGORIES: ReadonlySet<SeverityCategory> = new Set([
  "severe", "suspended", "part_suspended", "closed", "part_closed", "reduced", "diverted",
]);
export const isAlertable = (c: SeverityCategory): boolean => ALERT_CATEGORIES.has(c);

/** Anything that is not clearly good counts as a disruption for dashboards (info excluded: it is not a delay). */
export const isDisruption = (c: SeverityCategory): boolean => !["good", "info", "unknown"].includes(c);

const RANK: Record<SeverityCategory, number> = {
  good: 0, info: 1, unknown: 2, planned: 3, minor: 4, reduced: 5, diverted: 6, part_closed: 7, severe: 8, part_suspended: 9, closed: 10, suspended: 11,
};
export const worstCategory = (cats: SeverityCategory[]): SeverityCategory =>
  cats.reduce<SeverityCategory>((w, c) => (RANK[c] > RANK[w] ? c : w), "good");

export const CATEGORY_LABEL: Record<SeverityCategory, string> = {
  good: "Good service", minor: "Minor delays", severe: "Severe delays", reduced: "Reduced service",
  part_suspended: "Part suspended", suspended: "Suspended", part_closed: "Part closed", closed: "Closed",
  diverted: "Diverted", planned: "Planned works", info: "Information", unknown: "Status unclear",
};
