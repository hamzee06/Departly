import type { Metadata } from "next";
import Link from "next/link";
import { AdminShell } from "@/components/AdminShell";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Flash } from "@/components/Flash";
import { requireSuperAdmin } from "@/lib/session";
import { listInvoicesAdmin } from "@/modules/admin/platform";
import { formatMoney } from "@/modules/billing/pricing";
import { invoiceAction } from "../actions";

export const metadata: Metadata = { title: "Invoices" };
export const dynamic = "force-dynamic";

const FILTERS = ["open", "paid", "void"] as const;
const fmt = (d: Date | null) => (d ? new Date(d).toLocaleDateString("en-GB") : "—");

export default async function InvoicesPage({ searchParams }: { searchParams: Promise<{ status?: string; page?: string }> }) {
  const admin = await requireSuperAdmin();
  const sp = await searchParams;
  const status = FILTERS.find((f) => f === sp.status); // only known values are used; never reflected
  const result = await listInvoicesAdmin(admin.userId, status, Number(sp.page) || 1);
  const invoices = result.rows;
  const link = (p: number) => `/admin/invoices?${new URLSearchParams({ ...(status ? { status } : {}), page: String(p) })}`;
  return (
    <AdminShell title="Invoices" user={admin}>
      <h1>Invoices</h1>
      <Flash path="/admin/invoices" />
      <div className="row">
        <Link href="/admin/invoices" className="btn">All</Link>
        {FILTERS.map((f) => <Link key={f} href={`/admin/invoices?status=${f}`} className="btn" aria-current={status === f}>{f[0]!.toUpperCase() + f.slice(1)}</Link>)}
      </div>
      <div className="card">
        {invoices.length === 0 ? <p className="empty">No invoices.</p> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Number</th><th>Company</th><th>Issued</th><th>Total</th><th>Status</th><th>Record payment / void</th></tr></thead>
            <tbody>{invoices.map((i) => (
              <tr key={i.id}>
                <td>{i.number}</td><td>{i.organisationName}</td><td>{fmt(i.issuedAt)}</td><td>{formatMoney(i.totalMinor, i.currency)}</td>
                <td>{i.status}{i.paidAt ? ` ${fmt(i.paidAt)}` : ""}</td>
                <td>{i.status === "open" ? (
                  <div className="row" style={{ gap: 4 }}>
                    <form action={invoiceAction} className="row" style={{ gap: 4 }}>
                      <input type="hidden" name="intent" value="pay" /><input type="hidden" name="invoiceId" value={i.id} />
                      <input name="reference" placeholder="Bank reference" required minLength={3} maxLength={100} aria-label={`Payment reference for ${i.number}`} style={{ font: "inherit", padding: ".4rem .5rem", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)", width: 150 }} />
                      <ConfirmButton label="Mark paid" message={`Record a payment of ${formatMoney(i.totalMinor, i.currency)} for ${i.number}? This activates or renews the subscription.`} />
                    </form>
                    <form action={invoiceAction}><input type="hidden" name="intent" value="void" /><input type="hidden" name="invoiceId" value={i.id} />
                      <ConfirmButton label="Void" message={`Void invoice ${i.number}?`} /></form>
                  </div>
                ) : "—"}</td>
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
