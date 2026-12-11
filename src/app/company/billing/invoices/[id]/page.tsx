import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CompanyShell } from "@/components/CompanyShell";
import { requireCompanyAdmin } from "@/lib/session";
import { getInvoice } from "@/modules/billing/billing";
import { formatMoney } from "@/modules/billing/pricing";
import { AppError } from "@/modules/errors";

export const metadata: Metadata = { title: "Invoice", robots: { index: false } };
export const dynamic = "force-dynamic";

const fmt = (d: Date | null) => (d ? new Date(d).toLocaleDateString("en-GB") : "—");

export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { user, ctx, role, organisationName } = await requireCompanyAdmin("org:billing.manage");
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const inv = await getInvoice(ctx, role, id).catch((e) => { if (e instanceof AppError && e.status === 404) notFound(); throw e; });
  const instructions = process.env.BILLING_PAYMENT_INSTRUCTIONS?.trim();
  const money = (n: number) => formatMoney(n, inv.currency);

  return (
    <CompanyShell organisationName={organisationName} user={user}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>Invoice {inv.number}</h1>
        <Link href="/company/billing">Back to billing</Link>
      </div>
      <div className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div><strong>LeaveBy</strong><br /><span className="muted">Billed to {inv.organisationName}</span></div>
          <div style={{ textAlign: "right" }}>
            <span className="badge">{inv.status === "paid" ? "Paid" : inv.status === "open" ? "Awaiting payment" : inv.status}</span><br />
            <span className="muted">Issued {fmt(inv.issuedAt)} · Due {fmt(inv.dueAt)}{inv.paidAt ? ` · Paid ${fmt(inv.paidAt)}` : ""}</span>
          </div>
        </div>
        <div className="table-wrap"><table>
          <thead><tr><th>Description</th><th>Qty</th><th>Unit</th><th>Amount</th></tr></thead>
          <tbody>{inv.lines.map((l, i) => (
            <tr key={i}><td>{l.description}</td><td>{l.quantity}</td><td>{money(l.unitAmountMinor)}</td><td>{money(l.amountMinor)}</td></tr>
          ))}</tbody>
          <tfoot>
            <tr><td colSpan={3} style={{ textAlign: "right" }}>Subtotal</td><td>{money(inv.subtotalMinor)}</td></tr>
            <tr><td colSpan={3} style={{ textAlign: "right" }}>Tax</td><td>{inv.taxMinor === 0 ? "Not calculated" : money(inv.taxMinor)}</td></tr>
            <tr><td colSpan={3} style={{ textAlign: "right" }}><strong>Total</strong></td><td><strong>{money(inv.totalMinor)}</strong></td></tr>
          </tfoot>
        </table></div>
        <p className="muted" style={{ margin: 0 }}>Service period {fmt(inv.periodStart)} – {fmt(inv.periodEnd)}</p>
        {inv.status === "open" && (
          <div className="alert alert-warn">
            <strong>How to pay</strong><br />
            {instructions ? <span style={{ whiteSpace: "pre-line" }}>{instructions}</span> : "Payment instructions have not been configured. Please contact LeaveBy to arrange payment."}
            <br />Use <strong>{inv.number}</strong> as your payment reference. Your plan updates once the payment is recorded.
          </div>
        )}
      </div>
    </CompanyShell>
  );
}
