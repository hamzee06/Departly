import type { Metadata } from "next";
import { CompanyShell } from "@/components/CompanyShell";
import { Flash } from "@/components/Flash";
import { requireCompanyAdmin } from "@/lib/session";
import { listAnnouncements } from "@/modules/alerts/announcements";
import { PROVIDER } from "@/modules/commute/service";
import { getEntitlements } from "@/modules/entitlements/entitlements";
import { getTransportStatus, listTransportLines } from "@/modules/transport/poller";
import { withTenant } from "@/modules/tenancy/withTenant";
import { AlertForm } from "./AlertForm";

export const metadata: Metadata = { title: "Workplace alerts" };
export const dynamic = "force-dynamic";

const fmt = (d: Date) => new Date(d).toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" });

export default async function AlertsPage() {
  const { user, ctx, role, organisationName } = await requireCompanyAdmin("org:alerts.send");
  const ent = await withTenant(ctx, (tx) => getEntitlements(tx));
  const enabled = !!ent?.features.office_alerts;
  const [history, status, allLines] = enabled
    ? await Promise.all([listAnnouncements(ctx, role), getTransportStatus(PROVIDER, user.userId), listTransportLines(PROVIDER, user.userId)])
    : [[], null, []];
  const disrupted = new Set(status?.incidents.map((i) => i.lineId));
  const options = allLines.map((l) => ({ lineId: l.lineId, name: l.name, disrupted: disrupted.has(l.lineId) })).sort((a, b) => Number(b.disrupted) - Number(a.disrupted) || a.name.localeCompare(b.name));
  const lineName = (id: string | null) => allLines.find((l) => l.lineId === id)?.name ?? id;

  return (
    <CompanyShell organisationName={organisationName} user={user}>
      <h1>Workplace alerts</h1>
      <Flash path="/company/alerts" />
      {!enabled ? (
        <div className="card"><h2>Not included in your plan</h2><p className="muted" style={{ margin: 0 }}>Office-wide disruption alerts are part of the Business and Enterprise plans.</p></div>
      ) : (
        <>
          <p className="muted">
            Send a message to employees who chose to receive workplace alerts. They are told it comes from {organisationName}. You do not see who received it, which lines individuals use, or any commute details.
          </p>
          {status && status.freshness !== "fresh" && <p className="alert alert-warn">Live transport status is {status.freshness === "stale" ? "out of date" : "unavailable"}, so the list of disrupted lines may be incomplete.</p>}
          {status && status.incidents.length > 0 && (
            <div className="card"><h2>Disruption right now</h2>
              <ul style={{ margin: 0, paddingLeft: 18 }}>{status.incidents.slice(0, 12).map((i) => <li key={i.id}>{i.lineName}: {i.description}</li>)}</ul>
              <p className="muted" style={{ margin: "8px 0 0", fontSize: ".85rem" }}>Powered by TfL Open Data</p>
            </div>
          )}
          <div className="card stack"><h2>New alert</h2><AlertForm lines={options} /></div>

          <div className="card">
            <h2>Sent alerts</h2>
            {history.length === 0 ? <p className="empty">No alerts sent yet.</p> : (
              <div className="table-wrap"><table>
                <thead><tr><th>Sent</th><th>Title</th><th>Audience</th><th>In-app</th><th>Email</th></tr></thead>
                <tbody>{history.map((a) => (
                  <tr key={a.id}>
                    <td>{fmt(a.createdAt)}</td>
                    <td><strong>{a.title}</strong>{a.targetLineId && <><br /><span className="muted">Only {lineName(a.targetLineId)} users</span></>}</td>
                    <td>{a.audience === null ? "Fewer than 5 employees" : `${a.audience} employees`}</td>
                    <td>{a.delivery.inappDelivered === null ? "—" : `${a.delivery.inappDelivered} delivered, ${a.delivery.inappRead} read`}</td>
                    <td>{a.delivery.emailSent === null ? "—" : `${a.delivery.emailSent} sent${a.delivery.emailPending ? `, ${a.delivery.emailPending} pending` : ""}${a.delivery.emailFailed ? `, ${a.delivery.emailFailed} failed` : ""}`}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
            <p className="muted" style={{ margin: "8px 0 0", fontSize: ".85rem" }}>Counts for groups smaller than 5 are hidden to protect individuals. WhatsApp delivery is not connected yet; WhatsApp messages are not sent.</p>
          </div>
        </>
      )}
    </CompanyShell>
  );
}
