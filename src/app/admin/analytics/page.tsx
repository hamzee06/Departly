import type { Metadata } from "next";
import Link from "next/link";
import { AdminShell } from "@/components/AdminShell";
import { Stat } from "@/components/Shell";
import { requireSuperAdmin } from "@/lib/session";
import { getPlatformOverview } from "@/modules/admin/platform";

export const metadata: Metadata = { title: "Platform analytics" };
export const dynamic = "force-dynamic";

const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);

export default async function PlatformAnalytics() {
  const admin = await requireSuperAdmin();
  const o = await getPlatformOverview(admin.userId);
  const dl = o.webhookDeliveries24h;
  return (
    <AdminShell title="Platform analytics" user={admin}>
      <h1>Platform analytics</h1>
      <p className="muted">Counts only. No names, emails, addresses, routes or routines are included, and none can be reached from here.</p>
      <div className="grid-cards">
        <Stat label="Companies" value={sum(o.organisations)} sub={Object.entries(o.organisations).map(([k, v]) => `${v} ${k}`).join(" · ") || "none"} />
        <Stat label="New companies (30 days)" value={o.newOrganisations30d} />
        <Stat label="Active users" value={o.users} sub={`${o.newUsers7d} new in 7 days`} />
        <Stat label="Licences assigned" value={o.licencesAssigned} />
        <Stat label="Commutes configured" value={o.commuteProfilesConfigured} sub="people who finished setup" />
        <Stat label="Routines in use" value={o.routinesInUse} />
      </div>
      <div className="card">
        <h2>Subscriptions by plan and status</h2>
        {Object.keys(o.subscriptions).length === 0 ? <p className="empty">No subscriptions yet.</p> : (
          <div className="table-wrap"><table><thead><tr><th>Plan : status</th><th>Companies</th></tr></thead>
            <tbody>{Object.entries(o.subscriptions).sort().map(([k, v]) => <tr key={k}><td>{k.replace(":", " : ")}</td><td>{v}</td></tr>)}</tbody></table></div>
        )}
      </div>
      <div className="card">
        <h2>Integrations health</h2>
        <div className="grid-cards">
          <Stat label="API keys active" value={o.apiKeysActive} sub={`${o.apiKeysUsed7d} used in 7 days`} />
          <Stat label="Webhook endpoints" value={o.webhookEndpointsActive} sub={`${o.webhookEndpointsDisabled} disabled`} />
          <Stat label="Deliveries (24h)" value={sum(dl)} sub={`${dl.sent ?? 0} sent · ${dl.queued ?? 0} queued · ${dl.dead ?? 0} gave up`} />
          <Stat label="Webhook backlog" value={o.webhookBacklog} sub="due now, not yet sent" />
        </div>
        {o.webhookBacklog > 50 && <p role="alert" className="alert alert-error">The webhook backlog is large. Check that the worker is running.</p>}
        <p className="muted">Notification and transport health: <Link href="/admin/system">System health</Link>.</p>
      </div>
      <p><a className="btn" href="/admin/analytics/export">Download CSV</a></p>
    </AdminShell>
  );
}
