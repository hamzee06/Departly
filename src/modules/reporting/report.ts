import { minGroupSize } from "../alerts/announcements";
import { PROVIDER } from "../commute/service";
import { getEntitlements } from "../entitlements/entitlements";
import { AppError } from "../errors";
import { assertCan, type Role } from "../rbac/permissions";
import { withTenant, type TenantContext } from "../tenancy/withTenant";
import { toCsv } from "../employees/csv";

type N = number | null; // null = suppressed (group smaller than k)

export interface OrgReport {
  k: number;
  weeks: number;
  generatedAt: string;
  advanced: boolean;
  configuredCommuters: N;
  workplaceAlertOptIns: N;
  linesInUse: { lineId: string; name: string; commuters: number }[];
  /** Share of commuters (rounded to the nearest 5%) whose chosen lines are seriously disrupted now. Null when the group is too small. */
  affectedNow: { percent: number } | null;
  // advanced plan sections (absent on plans without advanced_reports)
  weeklyExposure?: { weekStart: string; exposed: N }[];
  mostAffectedLines?: { lineId: string; name: string; incidents: number; hoursAffected: number }[];
  disruptionStartPeriods?: Record<string, number>;
  typicalJourneyBands?: Record<string, N>;
  arrivalTimeBands?: Record<string, N>;
  engagement?: { inAppSent: N; readRatePercent: N };
}

export const REPORT_CAVEATS = [
  "Exposure figures are ESTIMATES: they combine public service-disruption data with the lines employees chose. They do not show who was late, who travelled, or who arrived at work.",
  "No individual's address, route, journey history or routine is available to administrators. Groups smaller than the minimum size are hidden.",
  "Typical journey times are entered by employees themselves and are shown only in broad bands.",
];

/** Aggregate, privacy-safe commute report for the caller's organisation. All privacy enforcement happens inside the database function. */
export async function getOrgReport(ctx: TenantContext, role: Role, opts: { now?: Date; weeks?: number; provider?: string } = {}): Promise<OrgReport> {
  assertCan(role, "org:reports.aggregate");
  if (!ctx.organisationId) throw new AppError("No organisation context", 400);
  const now = opts.now ?? new Date();
  return withTenant(ctx, async (tx) => {
    const ent = await getEntitlements(tx, now);
    if (!ent || ent.access.level === "blocked") throw new AppError("Reports are unavailable while the subscription is suspended.", 402);
    const raw = (await tx.query("SELECT org_commute_report($1,$2,$3,$4,$5) AS r", [ctx.organisationId, minGroupSize(), opts.weeks ?? 8, opts.provider ?? PROVIDER, now])).rows[0].r as Record<string, unknown>;
    const advanced = !!ent.features.advanced_reports;
    const base: OrgReport = {
      k: raw.k as number, weeks: raw.weeks as number, generatedAt: String(raw.generatedAt), advanced,
      configuredCommuters: raw.configuredCommuters as N, workplaceAlertOptIns: raw.workplaceAlertOptIns as N,
      linesInUse: raw.linesInUse as OrgReport["linesInUse"], affectedNow: raw.affectedNow as OrgReport["affectedNow"],
    };
    if (!advanced) return base;
    return {
      ...base,
      weeklyExposure: raw.weeklyExposure as OrgReport["weeklyExposure"], mostAffectedLines: raw.mostAffectedLines as OrgReport["mostAffectedLines"],
      disruptionStartPeriods: raw.disruptionStartPeriods as OrgReport["disruptionStartPeriods"], typicalJourneyBands: raw.typicalJourneyBands as OrgReport["typicalJourneyBands"],
      arrivalTimeBands: raw.arrivalTimeBands as OrgReport["arrivalTimeBands"], engagement: raw.engagement as OrgReport["engagement"],
    };
  });
}

/** Flat CSV of the report (aggregates only). Suppressed cells say so explicitly rather than showing a misleading zero. */
export function reportToCsv(r: OrgReport): string {
  const hidden = `suppressed (fewer than ${r.k})`;
  const v = (n: N) => (n === null ? hidden : n);
  const rows: (string | number)[][] = [
    ["Overview", "Configured commuters", v(r.configuredCommuters)],
    ["Overview", "Opted in to workplace alerts", v(r.workplaceAlertOptIns)],
    ["Overview", "Commuters whose lines are seriously disrupted now (estimated)", r.affectedNow ? `about ${r.affectedNow.percent}%` : hidden],
    ...r.linesInUse.map((l) => ["Lines in use", l.name, l.commuters] as (string | number)[]),
  ];
  if (r.advanced) {
    for (const w of r.weeklyExposure ?? []) rows.push(["Weekly estimated exposure", `Week of ${w.weekStart}`, v(w.exposed)]);
    for (const l of r.mostAffectedLines ?? []) rows.push(["Most affected lines", l.name, `${l.incidents} incidents, ${l.hoursAffected} hours`]);
    for (const [b, n] of Object.entries(r.disruptionStartPeriods ?? {})) rows.push(["When disruptions start", b, n]);
    for (const [b, n] of Object.entries(r.typicalJourneyBands ?? {})) rows.push(["Typical journey (minutes)", b, v(n)]);
    for (const [b, n] of Object.entries(r.arrivalTimeBands ?? {})) rows.push(["Required arrival time", b, v(n)]);
    if (r.engagement) rows.push(["Notification engagement", "In-app read rate (%)", v(r.engagement.readRatePercent)]);
  }
  rows.push(["Notes", `Minimum group size ${r.k}; ${r.weeks} weeks; generated ${r.generatedAt}`, ""], ...REPORT_CAVEATS.map((c) => ["Notes", c, ""]));
  return toCsv(["section", "item", "value"], rows);
}
