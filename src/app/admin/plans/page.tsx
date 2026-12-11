import type { Metadata } from "next";
import { AdminShell } from "@/components/AdminShell";
import { Flash } from "@/components/Flash";
import { requireSuperAdmin } from "@/lib/session";
import { listPlansAdmin } from "@/modules/admin/platform";
import { formatMoney } from "@/modules/billing/pricing";
import { FEATURES } from "@/modules/entitlements/entitlements";
import { planAction } from "../actions";

export const metadata: Metadata = { title: "Plans & pricing" };
export const dynamic = "force-dynamic";

function FeatureBoxes({ on }: { on?: Record<string, boolean> }) {
  return (
    <fieldset style={{ border: "none", padding: 0, margin: 0 }}>
      <legend className="muted">Included features</legend>
      <div className="row" style={{ marginTop: 6 }}>
        {Object.entries(FEATURES).map(([k, label]) => (
          <label key={k} className="row" style={{ gap: 4 }}><input type="checkbox" name="features" value={k} defaultChecked={!!on?.[k]} />{label}</label>
        ))}
      </div>
    </fieldset>
  );
}

export default async function PlansPage() {
  const admin = await requireSuperAdmin();
  const plans = await listPlansAdmin(admin.userId);
  return (
    <AdminShell title="Plans & pricing" user={admin}>
      <h1>Plans &amp; pricing</h1>
      <Flash path="/admin/plans" />
      <p className="muted">Prices are per licence, in the currency and billing period you set. Nothing is hardcoded: changes apply from each customer&apos;s next invoice. Existing invoices never change.</p>

      {plans.map((p) => (
        <div className="card stack" key={p.id}>
          <h2>{p.name} <span className="muted">({p.key})</span> {!p.isActive && <span className="badge">Inactive</span>} <span className="muted">· {p.subscribers} subscriber{p.subscribers === 1 ? "" : "s"}</span></h2>
          <form action={planAction} className="stack">
            <input type="hidden" name="intent" value="update" /><input type="hidden" name="id" value={p.id} />
            <div className="row">
              <label className="field"><span>Name</span><input name="name" defaultValue={p.name} required maxLength={80} /></label>
              <label className="field"><span>Description</span><input name="description" defaultValue={p.description ?? ""} maxLength={300} /></label>
              <label className="row" style={{ gap: 4 }}><input type="checkbox" name="isActive" defaultChecked={p.isActive} />Available to customers</label>
            </div>
            <FeatureBoxes on={p.features} />
            <div><button className="btn btn-primary">Save plan</button></div>
          </form>

          <div className="table-wrap"><table>
            <thead><tr><th>Currency</th><th>Billing</th><th>Per licence</th><th>Status</th><th>Action</th></tr></thead>
            <tbody>
              {p.prices.length === 0 && <tr><td colSpan={5} className="muted">No prices yet. Customers cannot subscribe to this plan.</td></tr>}
              {p.prices.map((x) => (
                <tr key={x.id}>
                  <td>{x.currency}</td><td>{x.interval === "month" ? "Monthly" : "Annual"}</td><td>{formatMoney(x.unitAmountMinor, x.currency)}</td>
                  <td>{x.isActive ? "Active" : "Inactive"}</td>
                  <td><form action={planAction}><input type="hidden" name="intent" value={x.isActive ? "price_off" : "price_on"} /><input type="hidden" name="priceId" value={x.id} />
                    <button className="btn">{x.isActive ? "Deactivate" : "Activate"}</button></form></td>
                </tr>
              ))}
            </tbody>
          </table></div>

          <form action={planAction} className="row">
            <input type="hidden" name="intent" value="price" /><input type="hidden" name="id" value={p.id} />
            <label className="field"><span>Currency</span><input name="currency" defaultValue="GBP" maxLength={3} minLength={3} required style={{ width: 90 }} /></label>
            <label className="field"><span>Billing</span><select name="interval"><option value="month">Monthly</option><option value="year">Annual</option></select></label>
            <label className="field"><span>Price per licence</span><input name="unitAmount" type="number" step="0.01" min="0" required style={{ width: 130 }} /></label>
            <button className="btn">Set price</button>
          </form>
        </div>
      ))}

      <div className="card stack">
        <h2>Create a plan</h2>
        <form action={planAction} className="stack">
          <input type="hidden" name="intent" value="create" />
          <div className="row">
            <label className="field"><span>Key (lowercase, no spaces)</span><input name="key" required pattern="[a-z][a-z0-9_\-]{1,39}" /></label>
            <label className="field"><span>Name</span><input name="name" required maxLength={80} /></label>
            <label className="field"><span>Description</span><input name="description" maxLength={300} /></label>
          </div>
          <FeatureBoxes />
          <div><button className="btn btn-primary">Create plan</button></div>
        </form>
      </div>
    </AdminShell>
  );
}
