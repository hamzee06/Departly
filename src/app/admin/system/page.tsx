import type { Metadata } from "next";
import { AdminShell } from "@/components/AdminShell";
import { Stat } from "@/components/Shell";
import { requireSuperAdmin } from "@/lib/session";
import { PROVIDER } from "@/modules/commute/service";
import { getTransportStatus } from "@/modules/transport/poller";
import { getWorkerStatus, workerHealth } from "@/modules/ops/worker";
import { withTenant } from "@/modules/tenancy/withTenant";

export const metadata: Metadata = { title: "System health" };
export const dynamic = "force-dynamic";

const t = (d: Date | null) => (d ? new Date(d).toISOString().replace("T", " ").slice(0, 19) + " UTC" : "—");

export default async function SystemHealth() {
  const user = await requireSuperAdmin();
  const now = new Date();
  const status = await getTransportStatus(PROVIDER, user.userId, now);
  const { runs, notif } = await withTenant({ userId: user.userId, organisationId: null }, async (tx) => ({
    runs: (await tx.query("SELECT finished_at, ok, error_code, lines_seen, opened, resolved FROM transport_poll_runs WHERE provider=$1 ORDER BY finished_at DESC LIMIT 12", [PROVIDER])).rows,
    notif: (await tx.query("SELECT * FROM platform_notification_stats($1)", [new Date(now.getTime() - 24 * 3_600_000)])).rows as { channel: string; status: string; n: string }[],
  }));
  const workerSteps = await getWorkerStatus({ userId: user.userId, organisationId: null });
  const wHealth = workerHealth(workerSteps, now);
  const total = (st: string) => notif.filter((x) => x.status === st).reduce((a, x) => a + Number(x.n), 0);
  const failedRuns = runs.filter((r) => !r.ok).length;

  return (
    <AdminShell title="System health" user={user}>
      <h1>System health</h1>
      <p className="muted">Operational signals only: counts and timings. No personal commute data and no message content.</p>
      <div className="grid-cards">
        <Stat label="Transport data" value={status.freshness === "fresh" ? "Fresh" : status.freshness === "stale" ? "Stale" : "Unavailable"} sub={`last success ${t(status.lastSuccessAt)}`} />
        <Stat label="Open disruptions (TfL)" value={status.incidents.length} />
        <Stat label="Failed polls (last 12)" value={failedRuns} sub={status.lastError ? `latest error: ${status.lastError.code}` : undefined} />
        <Stat label="Notifications queued (24h)" value={total("queued")} sub="waiting to be delivered" />
        <Stat label="Notifications failed (24h)" value={total("failed")} sub="gave up after retries" />
        <Stat label="Skipped (24h)" value={total("skipped")} sub="e.g. WhatsApp not connected" />
      </div>
      <div className="card">
        <h2>Background worker: {wHealth === "ok" ? "healthy" : wHealth === "stale" ? "needs attention" : "has never run"}</h2>
        {wHealth !== "ok" && <p role="alert" className="alert alert-error">{wHealth === "unknown" ? "No worker heartbeat yet. Start it with npm run worker." : "At least one worker step has not succeeded in the last 10 minutes."}</p>}
        <div className="table-wrap"><table>
          <thead><tr><th>Step</th><th>Last success</th><th>Last duration</th><th>Failures in a row</th><th>Last error</th></tr></thead>
          <tbody>{workerSteps.length === 0 ? <tr><td colSpan={5} className="muted">No steps recorded.</td></tr> : workerSteps.map((w) => (
            <tr key={w.step}><td>{w.step}</td><td>{t(w.lastOkAt)}</td><td>{w.lastDurationMs ?? "—"} ms</td><td>{w.consecutiveFailures}</td><td>{w.consecutiveFailures > 0 ? (w.lastError ?? "—") : "—"}</td></tr>
          ))}</tbody>
        </table></div>
      </div>
      {status.freshness !== "fresh" && <p role="alert" className="alert alert-error">Transport status is {status.freshness}. Check that the worker is running (<code>npm run worker</code>) and that TfL is reachable.</p>}

      <div className="card">
        <h2>Recent transport polls</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>Finished</th><th>Result</th><th>Lines</th><th>Opened</th><th>Resolved</th></tr></thead>
          <tbody>{runs.length === 0 ? <tr><td colSpan={5} className="muted">No polls yet. Run the worker.</td></tr> : runs.map((r, i) => (
            <tr key={i}><td>{t(r.finished_at)}</td><td>{r.ok ? "OK" : `Failed (${r.error_code})`}</td><td>{r.lines_seen}</td><td>{r.opened}</td><td>{r.resolved}</td></tr>
          ))}</tbody>
        </table></div>
      </div>

      <div className="card">
        <h2>Notification delivery (last 24 hours)</h2>
        {notif.length === 0 ? <p className="empty">No notifications in the last 24 hours.</p> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Channel</th><th>Status</th><th>Count</th></tr></thead>
            <tbody>{notif.map((x) => <tr key={`${x.channel}${x.status}`}><td>{x.channel}</td><td>{x.status}</td><td>{x.n}</td></tr>)}</tbody>
          </table></div>
        )}
        <p className="muted" style={{ margin: "8px 0 0", fontSize: ".85rem" }}>WhatsApp is not connected: those messages are recorded as skipped, never as sent. Data: Powered by TfL Open Data.</p>
      </div>
    </AdminShell>
  );
}
