import type { Metadata } from "next";
import Link from "next/link";
import { AdminShell } from "@/components/AdminShell";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Flash } from "@/components/Flash";
import { requireSuperAdmin } from "@/lib/session";
import { listCompaniesAdmin } from "@/modules/admin/platform";
import { companyAction } from "../actions";

export const metadata: Metadata = { title: "Companies" };
export const dynamic = "force-dynamic";

const fmt = (d: Date | null) => (d ? new Date(d).toLocaleDateString("en-GB") : "—");

export default async function CompaniesPage({ searchParams }: { searchParams: Promise<{ page?: string; q?: string }> }) {
  const admin = await requireSuperAdmin();
  const sp = await searchParams;
  const q = (sp.q ?? "").slice(0, 80);
  const result = await listCompaniesAdmin(admin.userId, { page: Number(sp.page) || 1, q });
  const companies = result.rows;
  const link = (p: number) => `/admin/companies?${new URLSearchParams({ ...(q ? { q } : {}), page: String(p) })}`;
  return (
    <AdminShell title="Companies" user={admin}>
      <h1>Companies ({result.total})</h1>
      <Flash path="/admin/companies" />
      <p className="muted">Account and subscription information only. Individual employees&apos; commute data is not available to the platform admin.</p>
      <form method="get" className="row">
        <label className="field"><span>Search by name</span><input name="q" defaultValue={q} maxLength={80} /></label>
        <button className="btn">Search</button>
      </form>
      <div className="card">
        {companies.length === 0 ? <p className="empty">No companies yet.</p> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Company</th><th>Plan</th><th>Subscription</th><th>Access</th><th>Members / licences</th><th>Ends</th><th>Actions</th></tr></thead>
            <tbody>{companies.map((c) => (
              <tr key={c.id}>
                <td>{c.name}{c.orgStatus === "suspended" && <> <span className="badge" style={{ background: "var(--err-soft)", color: "var(--err)" }}>Suspended</span></>}</td>
                <td>{c.plan ?? "—"}</td><td>{c.subStatus ?? "—"}{c.suspendedReason ? ` (${c.suspendedReason})` : ""}</td><td>{c.accessLevel ?? "—"}</td>
                <td>{c.members} / {c.licenceLimit ?? 0}</td><td>{fmt(c.subStatus === "trial" ? c.trialEndsAt : c.currentPeriodEnd)}</td>
                <td>
                  <div className="row" style={{ gap: 4 }}>
                    {c.orgStatus === "suspended" || c.subStatus === "suspended" ? (
                      <form action={companyAction}><input type="hidden" name="intent" value="reactivate" /><input type="hidden" name="organisationId" value={c.id} /><button className="btn">Reactivate</button></form>
                    ) : (
                      <form action={companyAction} className="row" style={{ gap: 4 }}><input type="hidden" name="intent" value="suspend" /><input type="hidden" name="organisationId" value={c.id} />
                        <input name="reason" placeholder="Reason" required minLength={3} maxLength={200} aria-label={`Suspension reason for ${c.name}`} style={{ font: "inherit", padding: ".4rem .5rem", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)", width: 130 }} />
                        <ConfirmButton label="Suspend" message={`Suspend ${c.name}? Their administrators and employees lose access to the company until reactivated.`} /></form>
                    )}
                    {["trial", "expired", "cancelled"].includes(c.subStatus ?? "") && (
                      <form action={companyAction} className="row" style={{ gap: 4 }}><input type="hidden" name="intent" value="extend" /><input type="hidden" name="organisationId" value={c.id} />
                        <input name="days" type="number" min={1} max={90} defaultValue={14} aria-label={`Trial days for ${c.name}`} style={{ font: "inherit", padding: ".4rem .5rem", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)", width: 70 }} />
                        <button className="btn">Extend trial</button></form>
                    )}
                  </div>
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
        {result.pages > 1 && (
          <div className="row" style={{ marginTop: 12 }}>
            {result.page > 1 && <Link href={link(result.page - 1)}>Previous</Link>}
            <span className="muted">Page {result.page} of {result.pages}</span>
            {result.page < result.pages && <Link href={link(result.page + 1)}>Next</Link>}
          </div>
        )}
      </div>
    </AdminShell>
  );
}
