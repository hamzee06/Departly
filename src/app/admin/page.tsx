import type { Metadata } from "next";
import { AdminShell } from "@/components/AdminShell";
import { NotAvailable, Stat } from "@/components/Shell";
import { requireSuperAdmin } from "@/lib/session";
import { companyCounts } from "@/modules/admin/platform";
import { formatMoney } from "@/modules/billing/pricing";
import { withTenant } from "@/modules/tenancy/withTenant";

export const metadata: Metadata = { title: "Platform admin" };
export const dynamic = "force-dynamic";

export default async function AdminDashboard() {
  const user = await requireSuperAdmin();
  const counts = await companyCounts(user.userId);
  // Recorded money only: sums of PAID invoices and OPEN invoices per currency. No estimates, no projections.
  const money = await withTenant({ userId: user.userId, organisationId: null }, async (tx) =>
    (await tx.query(
      `SELECT currency, status, sum(total_minor)::bigint AS total, count(*)::int AS n
       FROM invoices WHERE status IN ('paid','open') GROUP BY currency, status ORDER BY currency, status`)).rows,
  );
  const by = (s: string) => counts.byStatus[s] ?? 0;
  return (
    <AdminShell title="Platform overview" user={user}>
      <h1>Platform overview</h1>
      <div className="grid-cards">
        <Stat label="Companies" value={counts.total} />
        <Stat label="On trial" value={by("trial")} />
        <Stat label="Active (paid)" value={by("active")} />
        <Stat label="Past due" value={by("past_due")} />
        <Stat label="Suspended" value={Math.max(by("suspended"), counts.suspendedOrgs)} />
        <Stat label="Expired / cancelled" value={by("expired") + by("cancelled")} />
      </div>
      <div className="card">
        <h2>Recorded invoices</h2>
        {money.length === 0 ? <p className="empty">No invoices yet.</p> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Currency</th><th>Status</th><th>Invoices</th><th>Total</th></tr></thead>
            <tbody>{money.map((m) => (
              <tr key={`${m.currency}${m.status}`}><td>{m.currency.trim()}</td><td>{m.status === "paid" ? "Paid" : "Awaiting payment"}</td><td>{m.n}</td><td>{formatMoney(Number(m.total), m.currency.trim())}</td></tr>
            ))}</tbody>
          </table></div>
        )}
        <p className="muted" style={{ margin: "8px 0 0" }}>Totals exclude tax (not calculated yet) and are not forecasts.</p>
      </div>
      <NotAvailable title="Usage analytics, system health, notification delivery">
        These need the notification pipeline (Phase 4) and monitoring (Phase 6). Nothing is estimated or faked in the meantime.
      </NotAvailable>
    </AdminShell>
  );
}
