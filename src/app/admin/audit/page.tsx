import type { Metadata } from "next";
import { AdminShell } from "@/components/AdminShell";
import { requireSuperAdmin } from "@/lib/session";
import { listAudit } from "@/modules/admin/platform";

export const metadata: Metadata = { title: "Audit log" };
export const dynamic = "force-dynamic";

export default async function AuditPage() {
  const admin = await requireSuperAdmin();
  const rows = await listAudit(admin.userId);
  return (
    <AdminShell title="Audit log" user={admin}>
      <h1>Audit log</h1>
      <p className="muted">The most recent {rows.length} events. Append-only; entries contain no personal commute data.</p>
      <div className="card">
        <div className="table-wrap"><table>
          <thead><tr><th>When (UTC)</th><th>Event</th><th>Company</th><th>Target</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}><td>{new Date(r.at).toISOString().replace("T", " ").slice(0, 19)}</td><td>{r.action}</td><td>{r.organisation ?? "Platform"}</td><td>{r.targetType ? `${r.targetType}` : "—"}</td></tr>
          ))}</tbody>
        </table></div>
      </div>
    </AdminShell>
  );
}
