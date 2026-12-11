import type { Metadata } from "next";
import Link from "next/link";
import { EmployeeShell } from "@/components/EmployeeShell";
import { Field, Form } from "@/components/Form";
import { requireUser } from "@/lib/session";
import { transportAdapter } from "@/lib/transport";
import { getCommuteSettings, PROVIDER } from "@/modules/commute/service";
import { listTransportLines } from "@/modules/transport/poller";
import { saveCommuteAction } from "./actions";

export const metadata: Metadata = { title: "My commute" };
export const dynamic = "force-dynamic";

const MODE: Record<string, string> = { tube: "London Underground", dlr: "DLR", "elizabeth-line": "Elizabeth line", overground: "London Overground", tram: "Tram" };

export default async function CommutePage() {
  const user = await requireUser();
  const s = await getCommuteSettings(user.userId);
  const lines = await listTransportLines(PROVIDER, user.userId);
  const byMode = new Map<string, typeof lines>();
  for (const l of lines) byMode.set(l.mode, [...(byMode.get(l.mode) ?? []), l]);

  if (!s) {
    return (
      <EmployeeShell user={user}>
        <h1>My commute</h1>
        <div className="card stack"><p>Please finish your commute setup first.</p><div><Link className="btn btn-primary" href="/app/onboarding">Go to setup</Link></div></div>
      </EmployeeShell>
    );
  }

  return (
    <EmployeeShell user={user}>
      <h1>My commute</h1>
      <p className="muted">Everything on this page is private to you. {user.memberships[0] ? `${user.memberships[0].organisationName} cannot see it.` : ""}</p>
      <div className="card stack">
        <Form action={saveCommuteAction} submit="Save">
          <Field label="Your typical door-to-door journey (minutes)" name="typicalJourneyMinutes" type="number" min={1} max={600} defaultValue={s.typicalJourneyMinutes ?? ""} hint="Used to work out when to leave when live journey planning is off or unavailable." />
          <Field label="Extra minutes to allow when your line is seriously disrupted" name="disruptionExtraMinutes" type="number" min={0} max={120} defaultValue={s.disruptionExtraMinutes} required hint="Your own allowance. LeaveBy never invents delay times." />

          <fieldset style={{ border: "none", padding: 0, margin: 0 }}>
            <legend style={{ fontWeight: 600, fontSize: ".9rem" }}>Lines you use</legend>
            <p className="muted" style={{ margin: "4px 0 8px" }}>You are alerted about serious disruption on the lines you pick.</p>
            {lines.length === 0 && <p className="alert alert-warn">The list of lines has not been loaded yet. It appears once the transport service has run for the first time.</p>}
            {[...byMode.entries()].map(([mode, ls]) => (
              <div key={mode} style={{ marginBottom: 10 }}>
                <div className="muted" style={{ fontSize: ".85rem", marginBottom: 4 }}>{MODE[mode] ?? mode}</div>
                <div className="row">{ls.map((l) => (
                  <label key={l.lineId} className="row" style={{ gap: 6, minHeight: 36 }}>
                    <input type="checkbox" name="lineIds" value={l.lineId} defaultChecked={s.lineIds.includes(l.lineId)} style={{ width: 20, height: 20 }} />{l.name}
                  </label>
                ))}</div>
              </div>
            ))}
          </fieldset>

          <div className="card" style={{ background: "var(--bg)" }}>
            <label className="row" style={{ gap: 10, alignItems: "start" }}>
              <input type="checkbox" name="livePlanningConsent" defaultChecked={s.livePlanningConsent} style={{ width: 22, height: 22, marginTop: 3 }} />
              <span>
                <strong>Use live journey planning</strong><br />
                I agree LeaveBy may send my <strong>home and work postcodes</strong> (nothing else — not my name, email or any other detail) to Transport for London to work out live journey times. I can turn this off at any time.
              </span>
            </label>
            <p className="muted" style={{ margin: "8px 0 0", fontSize: ".9rem" }}>
              {s.hasPostcodes
                ? `Postcodes found: ${s.homePostcode} → ${s.workPostcode}. Postcodes are only read from the addresses you typed; they are never looked up.`
                : "Live planning needs a UK postcode in both your home and work addresses. Add one in your setup."}
            </p>
          </div>
        </Form>
      </div>
      <p className="muted" style={{ fontSize: ".85rem" }}>{transportAdapter.attribution}. Departure times are recommendations; they are not guarantees.</p>
    </EmployeeShell>
  );
}
