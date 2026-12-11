import type { Metadata } from "next";
import Link from "next/link";
import { CompanyShell } from "@/components/CompanyShell";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Flash } from "@/components/Flash";
import { Stat } from "@/components/Shell";
import { requireCompanyAdmin } from "@/lib/session";
import { getBillingOverview } from "@/modules/billing/billing";
import { formatMoney } from "@/modules/billing/pricing";
import { FEATURES } from "@/modules/entitlements/entitlements";
import { changeAction, subscribeAction } from "./actions";

export const metadata: Metadata = { title: "Billing" };
export const dynamic = "force-dynamic";

const fmt = (d: Date | null) => (d ? new Date(d).toLocaleDateString("en-GB") : "—");
const STATUS_LABEL: Record<string, string> = {
  trial: "Trial", active: "Active", past_due: "Payment overdue", cancelled: "Cancelled (access until period ends)", suspended: "Suspended", expired: "Expired",
};

export default async function BillingPage() {
  const { user, ctx, role, organisationName } = await requireCompanyAdmin("org:billing.manage");
  const b = await getBillingOverview(ctx, role);
  const s = b.subscription;
  const paid = s.status === "active" || s.status === "past_due";
  const cur = s.currency.trim();
  const price = (n: number) => formatMoney(n, cur);
  const perPeriod = b.unitPriceMinor === null ? null : b.unitPriceMinor * s.licence_limit;
  const canSubscribe = !paid && s.status !== "suspended";
  const sellable = b.plans.filter((p) => p.prices.some((x) => x.currency === cur));

  return (
    <CompanyShell organisationName={organisationName} user={user}>
      <h1>Billing</h1>
      <Flash path="/company/billing" />

      <div className="grid-cards">
        <Stat label="Plan" value={s.planName} sub={STATUS_LABEL[s.status]} />
        <Stat label="Licences" value={`${b.activeMembers} / ${s.licence_limit}`} sub="active members / licences" />
        <Stat label={s.status === "trial" ? "Trial ends" : "Current period ends"} value={fmt(s.status === "trial" ? s.trial_ends_at : s.current_period_end)} />
        <Stat label="Price" value={perPeriod === null ? "—" : price(perPeriod)} sub={b.unitPriceMinor === null ? "No price set for this plan" : `${price(b.unitPriceMinor)} per licence / ${s.billing_interval}`} />
      </div>

      {(s.scheduled_plan_id || s.scheduled_licence_limit) && (
        <p className="alert alert-warn">
          Scheduled for your next renewal: {s.scheduledPlanName ? `switch to ${s.scheduledPlanName}` : ""}
          {s.scheduledPlanName && s.scheduled_licence_limit ? " and " : ""}{s.scheduled_licence_limit ? `${s.scheduled_licence_limit} licences` : ""}.
          <form action={changeAction} style={{ display: "inline", marginLeft: 8 }}><input type="hidden" name="intent" value="discard" /><button className="btn-link">Undo</button></form>
        </p>
      )}

      {b.pendingInvoice && (
        <div className="card stack">
          <h2>Invoice awaiting payment</h2>
          <p style={{ margin: 0 }}>
            <strong>{b.pendingInvoice.number}</strong> · {price(b.pendingInvoice.totalMinor)} · due {fmt(b.pendingInvoice.dueAt)}{" "}
            <Link href={`/company/billing/invoices/${b.pendingInvoice.id}`}>View invoice and payment instructions</Link>
          </p>
          {b.pendingInvoice.kind !== "renewal" && (
            <form action={changeAction}><input type="hidden" name="intent" value="discard" />
              <ConfirmButton label="Discard this change" message="Discard this unpaid change and void its invoice?" /></form>
          )}
        </div>
      )}

      {canSubscribe && (
        <div className="card stack">
          <h2>{s.status === "trial" ? "Subscribe" : "Subscribe again"}</h2>
          {sellable.length === 0 ? (
            <p className="alert alert-warn">No plans are available to buy yet. Please contact us to set up your subscription.</p>
          ) : (
            <form action={subscribeAction} className="stack">
              <input type="hidden" name="currency" value={cur} />
              <label className="field"><span>Plan</span>
                <select name="planKey" defaultValue={s.planKey}>{sellable.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}</select></label>
              <label className="field"><span>Billing</span>
                <select name="interval" defaultValue="month"><option value="month">Monthly</option><option value="year">Annual</option></select></label>
              <label className="field"><span>Licences (one per employee)</span>
                <input name="licences" type="number" min={Math.max(b.activeMembers, 1)} max={100000} defaultValue={Math.max(s.licence_limit, b.activeMembers)} required />
                <small>You currently have {b.activeMembers} active member{b.activeMembers === 1 ? "" : "s"}.</small></label>
              <div><button className="btn btn-primary">Create invoice</button></div>
            </form>
          )}
        </div>
      )}

      {s.status === "active" && (
        <div className="card stack">
          <h2>Change your subscription</h2>
          <form action={changeAction} className="row">
            <input type="hidden" name="intent" value="licences" />
            <label className="field"><span>Number of licences</span>
              <input name="licences" type="number" min={Math.max(b.activeMembers, 1)} max={100000} defaultValue={s.licence_limit} required /></label>
            <button className="btn">Update licences</button>
          </form>
          <p className="muted" style={{ margin: 0 }}>Adding licences is charged pro rata for the rest of this period. Removing licences takes effect at your next renewal. You cannot go below your {b.activeMembers} active members.</p>
          <form action={changeAction} className="row">
            <input type="hidden" name="intent" value="plan" />
            <label className="field"><span>Plan</span>
              <select name="planKey" defaultValue={s.planKey}>{sellable.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}</select></label>
            <label className="field"><span>Billing</span>
              <select name="interval" defaultValue={s.billing_interval}><option value="month">Monthly</option><option value="year">Annual</option></select></label>
            <button className="btn">Change plan</button>
          </form>
          <p className="muted" style={{ margin: 0 }}>Upgrades start now with a pro-rata charge. Downgrades and billing-period changes start at your next renewal.</p>
        </div>
      )}

      <div className="card">
        <h2>Plans</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>Plan</th><th>Price per licence</th><th>Includes</th></tr></thead>
          <tbody>{b.plans.map((p) => (
            <tr key={p.key}>
              <td><strong>{p.name}</strong>{p.key === s.planKey && <> <span className="badge">Current</span></>}<br /><span className="muted">{p.description}</span></td>
              <td>{p.prices.filter((x) => x.currency === cur).map((x) => <div key={x.interval}>{price(x.unitAmountMinor)} / {x.interval}</div>)}
                {!p.prices.some((x) => x.currency === cur) && <span className="muted">Not available</span>}</td>
              <td>{Object.entries(p.features).filter(([, on]) => on).map(([k]) => FEATURES[k as keyof typeof FEATURES] ?? k).join(", ") || "Core commute features"}</td>
            </tr>
          ))}</tbody>
        </table></div>
        <p className="muted" style={{ margin: "8px 0 0" }}>Prices exclude VAT/sales tax. Tax is not calculated by this system yet.</p>
      </div>

      <div className="card">
        <h2>Invoices</h2>
        {b.invoices.length === 0 ? <p className="empty">No invoices yet.</p> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Number</th><th>Date</th><th>Description</th><th>Total</th><th>Status</th></tr></thead>
            <tbody>{b.invoices.map((i) => (
              <tr key={i.id}>
                <td><Link href={`/company/billing/invoices/${i.id}`}>{i.number}</Link></td><td>{fmt(i.issuedAt)}</td>
                <td>{{ subscription: "Subscription", renewal: "Renewal", licence_addition: "Extra licences", plan_change: "Plan upgrade" }[i.kind] ?? i.kind}</td>
                <td>{formatMoney(i.totalMinor, i.currency)}</td><td>{i.status === "paid" ? `Paid ${fmt(i.paidAt)}` : i.status === "open" ? `Due ${fmt(i.dueAt)}` : i.status}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>

      {(s.status === "trial" || s.status === "active" || s.status === "past_due") && (
        <div className="card stack">
          <h2>Cancel subscription</h2>
          <p className="muted" style={{ margin: 0 }}>You keep full access until {fmt(s.status === "trial" ? s.trial_ends_at : s.current_period_end)}. Afterwards your data is kept read-only for 30 days and is never deleted automatically.</p>
          <form action={changeAction}><input type="hidden" name="intent" value="cancel" />
            <ConfirmButton label="Cancel subscription" message="Cancel your subscription? You keep access until the end of the current period." /></form>
        </div>
      )}
      {s.status === "cancelled" && (
        <div className="card stack">
          <h2>Subscription cancelled</h2>
          <form action={changeAction}><input type="hidden" name="intent" value="resume" /><button className="btn btn-primary">Resume subscription</button></form>
        </div>
      )}
    </CompanyShell>
  );
}
