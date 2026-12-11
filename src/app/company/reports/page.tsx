import type { Metadata } from "next";
import { PrintButton } from "@/components/PrintButton";
import { CompanyShell } from "@/components/CompanyShell";
import { Stat } from "@/components/Shell";
import { requireCompanyAdmin } from "@/lib/session";
import { getOrgReport, REPORT_CAVEATS } from "@/modules/reporting/report";

export const metadata: Metadata = { title: "Commute reports" };
export const dynamic = "force-dynamic";

const BAND: Record<string, string> = {
  under_30: "Under 30 min", "30_44": "30–44 min", "45_59": "45–59 min", "60_89": "60–89 min", "90_plus": "90+ min",
  before_8: "Before 08:00", "8_to_9": "08:00–08:59", "9_to_10": "09:00–09:59", "10_or_later": "10:00 or later",
  morning_6_10: "Morning (06–10)", midday_10_16: "Midday (10–16)", evening_16_20: "Evening (16–20)", other: "Other times",
};

export default async function ReportsPage() {
  const { user, ctx, role, organisationName } = await requireCompanyAdmin("org:reports.aggregate");
  const r = await getOrgReport(ctx, role).catch((e: { message?: string }) => ({ error: e.message ?? "Unavailable" }));
  const hidden = <span className="muted" title="Hidden to protect individuals">Hidden (fewer than 5)</span>;

  return (
    <CompanyShell organisationName={organisationName} user={user}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>Commute reports</h1>
        {!("error" in r) && <span className="row no-print"><a className="btn" href="/company/reports/export">Export CSV</a><PrintButton /></span>}
      </div>
      {"error" in r ? <p role="alert" className="alert alert-error">{r.error}</p> : (
        <>
          <p className="alert alert-warn" style={{ margin: 0 }}>
            These are group statistics only. Groups smaller than {r.k} are hidden. Figures about disruption are <strong>estimates</strong> and do not show who was late or who arrived at work.
          </p>
          <div className="grid-cards">
            <Stat label="Employees with commute set up" value={r.configuredCommuters ?? hidden} />
            <Stat label="Opted in to workplace alerts" value={r.workplaceAlertOptIns ?? hidden} />
            <Stat label="Lines seriously disrupted now" value={r.affectedNow ? `about ${r.affectedNow.percent}%` : hidden} sub="of commuters (estimated)" />
          </div>

          <div className="card">
            <h2>Lines your employees use</h2>
            {r.linesInUse.length === 0 ? <p className="empty">No line is used by {r.k} or more employees yet.</p> : (
              <div className="table-wrap"><table><thead><tr><th>Line</th><th>Employees</th></tr></thead>
                <tbody>{r.linesInUse.map((l) => <tr key={l.lineId}><td>{l.name}</td><td>{l.commuters}</td></tr>)}</tbody></table></div>
            )}
            <p className="muted" style={{ margin: "8px 0 0", fontSize: ".85rem" }}>Lines used by fewer than {r.k} employees are not listed.</p>
          </div>

          {r.advanced ? (
            <>
              <div className="card">
                <h2>Weekly estimated exposure to serious disruption</h2>
                <p className="muted" style={{ marginTop: 0 }}>Number of employees whose chosen lines had a serious disruption during each week.</p>
                <div role="img" aria-label="Weekly exposure bars" className="stack" style={{ gap: 6 }}>
                  {(r.weeklyExposure ?? []).map((w) => {
                    const max = Math.max(...(r.weeklyExposure ?? []).map((x) => x.exposed ?? 0), 1);
                    return (
                      <div key={w.weekStart} className="row" style={{ gap: 8 }}>
                        <span style={{ width: 96 }} className="muted">{new Date(w.weekStart).toLocaleDateString("en-GB", { day: "2-digit", month: "short" })}</span>
                        <div style={{ flex: 1, background: "var(--brand-soft)", borderRadius: 6, height: 14 }}>
                          <div style={{ width: `${w.exposed === null ? 0 : (w.exposed / max) * 100}%`, background: "var(--brand)", height: 14, borderRadius: 6 }} />
                        </div>
                        <span style={{ width: 90, textAlign: "right" }}>{w.exposed === null ? "Hidden" : w.exposed}</span>
                      </div>
                    );
                  })}
                  {(r.weeklyExposure ?? []).length === 0 && <p className="empty">Not enough employees to show this yet.</p>}
                </div>
              </div>

              <div className="card">
                <h2>Most affected lines (last {r.weeks} weeks)</h2>
                {(r.mostAffectedLines ?? []).length === 0 ? <p className="empty">No serious disruption recorded on lines used by {r.k}+ employees.</p> : (
                  <div className="table-wrap"><table><thead><tr><th>Line</th><th>Disruptions</th><th>Hours affected</th></tr></thead>
                    <tbody>{r.mostAffectedLines!.map((l) => <tr key={l.lineId}><td>{l.name}</td><td>{l.incidents}</td><td>{l.hoursAffected}</td></tr>)}</tbody></table></div>
                )}
              </div>

              <div className="grid-cards" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))" }}>
                {([["Typical journey length", r.typicalJourneyBands], ["Required arrival time", r.arrivalTimeBands], ["When disruptions start", r.disruptionStartPeriods]] as const).map(([title, data]) => (
                  <div className="card" key={title}>
                    <h2>{title}</h2>
                    <table><tbody>{Object.entries(data ?? {}).map(([k, v]) => <tr key={k}><td>{BAND[k] ?? k}</td><td>{v === null ? hidden : v}</td></tr>)}
                      {Object.keys(data ?? {}).length === 0 && <tr><td className="muted">No data yet</td><td /></tr>}</tbody></table>
                  </div>
                ))}
              </div>

              <div className="card">
                <h2>Notification engagement</h2>
                {r.engagement?.readRatePercent === null || !r.engagement ? <p className="muted" style={{ margin: 0 }}>Hidden until at least {r.k} employees have received notifications.</p>
                  : <p style={{ margin: 0 }}>About <strong>{r.engagement.readRatePercent}%</strong> of in-app notifications sent in the last {r.weeks} weeks have been read.</p>}
              </div>
            </>
          ) : (
            <div className="card"><h2>Advanced reports</h2><p className="muted" style={{ margin: 0 }}>Weekly trends, most affected lines, journey and arrival-time patterns and engagement are included in the Business and Enterprise plans.</p></div>
          )}

          <div className="card"><h2>How to read these numbers</h2>
            <ul style={{ margin: 0, paddingLeft: 18 }}>{REPORT_CAVEATS.map((c) => <li key={c}>{c}</li>)}</ul>
            <p className="muted" style={{ margin: "8px 0 0", fontSize: ".85rem" }}>Disruption data: Powered by TfL Open Data. To get a PDF, use "Print or save as PDF" and choose "Save as PDF" (no server-side PDF generator is built).</p>
          </div>
        </>
      )}
    </CompanyShell>
  );
}
