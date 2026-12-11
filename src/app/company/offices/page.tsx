import type { Metadata } from "next";
import { CompanyShell } from "@/components/CompanyShell";
import { Flash } from "@/components/Flash";
import { ConfirmButton } from "@/components/ConfirmButton";
import { requireCompanyAdmin } from "@/lib/session";
import { listOffices, type OfficeRow } from "@/modules/organisations/offices";
import { officeAction } from "../actions";

export const metadata: Metadata = { title: "Offices" };
export const dynamic = "force-dynamic";

const DAYS = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [7, "Sun"]] as const;

function OfficeFields({ o }: { o?: OfficeRow }) {
  const days = o?.workingDays ?? [1, 2, 3, 4, 5];
  return (
    <>
      <label className="field"><span>Office name</span><input name="name" defaultValue={o?.name} required maxLength={120} /></label>
      <label className="field"><span>Address</span><input name="address" defaultValue={o?.address} required maxLength={300} /></label>
      <label className="field"><span>Default arrival time</span><input name="defaultArrivalTime" type="time" defaultValue={o?.defaultArrivalTime ?? ""} /><small>Employees can change their own time where policy allows.</small></label>
      <fieldset style={{ border: "none", padding: 0, margin: 0 }}>
        <legend style={{ fontWeight: 600, fontSize: ".9rem" }}>Working days</legend>
        <div className="row">{DAYS.map(([n, label]) => (
          <label key={n} className="row" style={{ gap: 4 }}><input type="checkbox" name="workingDays" value={n} defaultChecked={days.includes(n)} />{label}</label>
        ))}</div>
      </fieldset>
    </>
  );
}

export default async function OfficesPage() {
  const { user, ctx, organisationName } = await requireCompanyAdmin("org:offices.manage");
  const offices = await listOffices(ctx);
  return (
    <CompanyShell organisationName={organisationName} user={user}>
      <h1>Offices</h1>
      <Flash path="/company/offices" />
      {offices.length === 0 && <p className="empty card">No offices yet. Add your first one below.</p>}
      {offices.map((o) => (
        <div className="card stack" key={o.id}>
          <details>
            <summary><strong>{o.name}</strong> <span className="muted">· {o.address} · arrive {o.defaultArrivalTime ?? "not set"} · {o.workingDays.length} day(s)/week</span></summary>
            <form action={officeAction} className="stack" style={{ marginTop: 12 }}>
              <input type="hidden" name="intent" value="update" /><input type="hidden" name="id" value={o.id} />
              <OfficeFields o={o} />
              <div className="row"><button className="btn btn-primary">Save changes</button></div>
            </form>
            <form action={officeAction} style={{ marginTop: 8 }}>
              <input type="hidden" name="intent" value="delete" /><input type="hidden" name="id" value={o.id} />
              <ConfirmButton label="Delete office" message="Delete this office? Employees who selected it will need to choose another." />
            </form>
          </details>
        </div>
      ))}
      <div className="card stack">
        <h2>Add an office</h2>
        <form action={officeAction} className="stack">
          <input type="hidden" name="intent" value="create" />
          <OfficeFields />
          <div><button className="btn btn-primary">Add office</button></div>
        </form>
        <p className="muted" style={{ margin: 0 }}>Additional offices require a plan with multiple offices.</p>
      </div>
    </CompanyShell>
  );
}
