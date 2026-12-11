import type { Metadata } from "next";
import Link from "next/link";
import { EmployeeShell } from "@/components/EmployeeShell";
import { Flash } from "@/components/Flash";
import { Stat } from "@/components/Shell";
import { requireUser } from "@/lib/session";
import { coachEnabled, getWeeklyReports } from "@/modules/routine/service";
import { formatLocalTime } from "@/modules/transport/tz";
import { reportAction } from "../actions";

export const metadata: Metadata = { title: "Weekly report" };
export const dynamic = "force-dynamic";

const TREND: Record<string, string> = { improving: "Improving", steady: "Steady", needs_attention: "A little harder than last week", not_enough_data: "Not enough data yet" };
const STATUS: Record<string, string> = { planned: "Not started", active: "Not finished", ready: "Ready (did not press Leave)", completed: "Completed", abandoned: "Not finished" };
const yn = (v: boolean | null) => (v === null ? "Not recorded" : v ? "Yes" : "No");
const sel = { font: "inherit", padding: ".4rem .5rem", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)" } as const;

export default async function ReportPage() {
  const user = await requireUser();
  if (!(await coachEnabled(user.userId))) {
    return <EmployeeShell user={user}><h1>Weekly report</h1><div className="card"><p className="muted" style={{ margin: 0 }}>The morning routine coach is not part of your organisation&apos;s current plan.</p></div></EmployeeShell>;
  }
  const { reports, recent } = await getWeeklyReports(user.userId, new Date(), 4);
  const week = reports[0]!;
  const prev = reports.slice(1);
  const time = (d: Date | null) => (d ? formatLocalTime(d, "Europe/London") : "—");

  return (
    <EmployeeShell user={user}>
      <h1>Weekly report</h1>
      <Flash path="/app/routine/report" />
      <p className="muted">A calm look at your mornings. It is for you only. <Link href="/app/routine">Back to my routine</Link></p>

      <div className="card stack">
        <h2>This week (from {new Date(week.weekStart).toLocaleDateString("en-GB", { day: "numeric", month: "short" })})</h2>
        {week.summary.map((s, i) => <p key={i} style={{ margin: 0 }}>{s}</p>)}
        <div className="grid-cards">
          <Stat label="Scheduled commutes" value={week.scheduledCommutes} />
          <Stat label="Routines completed" value={week.routinesCompleted} />
          <Stat label="Left on time" value={week.leaveRecorded ? `${week.leftOnTime} of ${week.leaveRecorded}` : "—"} sub="where you recorded leaving" />
          <Stat label="Average getting-ready time" value={week.averagePrepMinutes === null ? "—" : `${week.averagePrepMinutes} min`} />
        </div>
        <div className="grid-cards">
          <Stat label="Estimated arrival" value={week.estimatedArrivals.counted ? `${week.estimatedArrivals.onTime} of ${week.estimatedArrivals.counted} on time` : "—"} sub="an ESTIMATE made when you left" />
          <Stat label="Reported by you" value={week.selfReportedArrivals.counted ? `${week.selfReportedArrivals.onTime} of ${week.selfReportedArrivals.counted} on time` : "—"} sub="your own report, not verified" />
          <Stat label="Compared with last week" value={TREND[week.trend]} />
        </div>
        {week.mostDelayedActivities.length > 0 && (
          <div><strong>Activities that often ran over</strong>
            <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>{week.mostDelayedActivities.map((a) => <li key={a.name}>{a.name}: about {a.averageOverrunMinutes} minutes over, {a.times} times</li>)}</ul>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: ".9rem" }}>If this is normal for you, adjust the time in <Link href="/app/routine">My routine</Link>.</p></div>
        )}
        <p className="muted" style={{ margin: 0, fontSize: ".85rem" }}>LeaveBy cannot see whether you actually arrived on time. Estimated figures come from the journey estimate at the moment you left; reported figures are what you told us. {week.correctedRecords > 0 ? `${week.correctedRecords} record(s) this week were corrected by you.` : ""}</p>
      </div>

      <div className="card">
        <h2>Earlier weeks</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>Week of</th><th>Scheduled</th><th>Routines done</th><th>Left on time</th><th>Avg getting ready</th></tr></thead>
          <tbody>{prev.map((r) => (
            <tr key={r.weekStart}><td>{new Date(r.weekStart).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</td><td>{r.scheduledCommutes}</td><td>{r.routinesCompleted}</td>
              <td>{r.leaveRecorded ? `${r.leftOnTime} of ${r.leaveRecorded}` : "—"}</td><td>{r.averagePrepMinutes === null ? "—" : `${r.averagePrepMinutes} min`}</td></tr>
          ))}</tbody>
        </table></div>
      </div>

      <div className="card stack">
        <h2>Your recent mornings</h2>
        <p className="muted" style={{ margin: 0 }}>Something not right? Fix it here. Your corrections are used in the report above.</p>
        {recent.length === 0 ? <p className="empty">No mornings recorded yet. Start the coach on a working day.</p> : (
          <div className="stack">
            {recent.map((s) => (
              <details key={s.id} className="card" style={{ background: "var(--bg)" }}>
                <summary><strong>{new Date(s.date).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })}</strong> · {STATUS[s.status]} · left on time: {yn(s.leftOnTime)}{s.corrected ? " · corrected by you" : ""}</summary>
                <p className="muted" style={{ margin: "8px 0" }}>Recommended departure {time(s.recommendedLeaveAt)} · left {time(s.leftAt)} · estimated arrival {time(s.estimatedArrivalAt)} (estimate) · you reported: {yn(s.reportedOnTime)}</p>
                <form action={reportAction} className="row">
                  <input type="hidden" name="intent" value="correct" /><input type="hidden" name="sessionId" value={s.id} />
                  <label className="field"><span>Left on time?</span><select name="leftOnTime" defaultValue="keep" style={sel}><option value="keep">Keep as recorded</option><option value="yes">Yes</option><option value="no">No</option></select></label>
                  <label className="field"><span>Arrived on time? (your report)</span><select name="reportedOnTime" defaultValue="keep" style={sel}><option value="keep">Keep as recorded</option><option value="yes">Yes</option><option value="no">No</option></select></label>
                  <label className="field"><span>Note</span><input name="notes" defaultValue={s.notes ?? ""} maxLength={500} /></label>
                  <button className="btn">Save correction</button>
                </form>
              </details>
            ))}
          </div>
        )}
      </div>
    </EmployeeShell>
  );
}
