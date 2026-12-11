import type { Metadata } from "next";
import { CompanyShell } from "@/components/CompanyShell";
import { Flash } from "@/components/Flash";
import { requireCompanyAdmin } from "@/lib/session";
import { getEntitlements } from "@/modules/entitlements/entitlements";
import { listApiKeys } from "@/modules/integrations/apiKeys";
import { listEndpoints, listRecentDeliveries, MAX_ENDPOINTS } from "@/modules/integrations/webhooks";
import { withTenant } from "@/modules/tenancy/withTenant";
import { integrationAction } from "./actions";
import { NewKeyForm, NewWebhookForm, RotateForm } from "./Manager";

export const metadata: Metadata = { title: "Integrations" };
export const dynamic = "force-dynamic";

const d = (x: Date | null) => (x ? new Date(x).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "—");

function Btn({ intent, id, children, label }: { intent: string; id: string; children: string; label: string }) {
  return (
    <form action={integrationAction} style={{ display: "inline" }}>
      <input type="hidden" name="intent" value={intent} /><input type="hidden" name="id" value={id} />
      <button className="btn" aria-label={label}>{children}</button>
    </form>
  );
}

export default async function IntegrationsPage() {
  const { user, ctx, role, organisationName } = await requireCompanyAdmin("org:integrations.manage");
  const ent = await withTenant(ctx, (tx) => getEntitlements(tx));
  if (!ent?.features.hr_integrations) {
    return (
      <CompanyShell organisationName={organisationName} user={user}>
        <h1>Integrations</h1>
        <div className="card"><h2>Not included in your plan</h2><p className="muted" style={{ margin: 0 }}>The API and webhooks are part of the Enterprise plan. CSV import and export are available on Business and above.</p></div>
      </CompanyShell>
    );
  }
  const [keys, hooks, deliveries] = await Promise.all([listApiKeys(ctx, role), listEndpoints(ctx, role), listRecentDeliveries(ctx, role, 15)]);
  const now = Date.now();
  return (
    <CompanyShell organisationName={organisationName} user={user}>
      <h1>Integrations</h1>
      <Flash path="/company/integrations" />
      <p className="muted">
        Connect your HR system through the REST API and signed webhooks. These carry account-level information only (name, email, role, status, department).
        Commute, address, route and routine data are never available here. There are no pre-built connectors to named HR products yet; see the API documentation (<code>docs/API.md</code>, <code>/api/v1/openapi.json</code>).
      </p>

      <div className="card">
        <h2>API keys</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>Name</th><th>Key</th><th>Permissions</th><th>Last used</th><th>Expires</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{keys.length === 0 ? <tr><td colSpan={7} className="muted">No API keys yet.</td></tr> : keys.map((k) => {
            const state = k.revokedAt ? "Revoked" : k.expiresAt && new Date(k.expiresAt).getTime() <= now ? "Expired" : "Active";
            return (
              <tr key={k.id}><td>{k.name}</td><td><code>{k.prefix}…</code></td><td>{k.scopes.join(", ")}</td><td>{d(k.lastUsedAt)}</td><td>{k.expiresAt ? d(k.expiresAt) : "Never"}</td><td>{state}</td>
                <td>{state === "Active" && <Btn intent="revoke_key" id={k.id} label={`Revoke API key ${k.name}`}>Revoke</Btn>}</td></tr>
            );
          })}</tbody>
        </table></div>
        <h3>Create an API key</h3>
        <NewKeyForm />
      </div>

      <div className="card">
        <h2>Webhooks</h2>
        <p className="muted">Each request is signed (<code>LeaveBy-Signature</code>). Verify the signature and timestamp before trusting an event. Failed deliveries are retried over several hours; an endpoint that fails continuously for 6 hours is disabled automatically. Events that happen while a webhook is disabled are not queued, so after re-enabling, use the roster API to resynchronise.</p>
        <div className="table-wrap"><table>
          <thead><tr><th>URL</th><th>Events</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{hooks.length === 0 ? <tr><td colSpan={4} className="muted">No webhooks yet.</td></tr> : hooks.map((h) => (
            <tr key={h.id}>
              <td>{h.url}{h.description ? <div className="muted">{h.description}</div> : null}</td>
              <td>{h.events.join(", ")}</td>
              <td>{h.active ? "Active" : `Disabled${h.disabledReason === "too_many_failures" ? " (too many failures)" : ""}`}{h.consecutiveFailures > 0 ? ` · ${h.consecutiveFailures} recent failures` : ""}</td>
              <td className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                {h.active ? <Btn intent="disable" id={h.id} label={`Disable webhook ${h.url}`}>Disable</Btn> : <Btn intent="enable" id={h.id} label={`Enable webhook ${h.url}`}>Enable</Btn>}
                <Btn intent="test" id={h.id} label={`Send test event to ${h.url}`}>Send test</Btn>
                <RotateForm id={h.id} label={h.url} />
                <Btn intent="delete" id={h.id} label={`Delete webhook ${h.url}`}>Delete</Btn>
              </td>
            </tr>
          ))}</tbody>
        </table></div>
        {hooks.length < MAX_ENDPOINTS ? (<><h3>Add a webhook</h3><NewWebhookForm /></>) : <p className="muted">You have reached the limit of {MAX_ENDPOINTS} webhooks.</p>}
      </div>

      <div className="card">
        <h2>Recent deliveries</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>When</th><th>Event</th><th>Result</th><th>Attempts</th></tr></thead>
          <tbody>{deliveries.length === 0 ? <tr><td colSpan={4} className="muted">Nothing sent yet.</td></tr> : deliveries.map((x) => (
            <tr key={x.id}><td>{d(x.createdAt)}</td><td>{x.eventType}</td><td>{x.status === "sent" ? "Delivered" : x.status === "dead" ? `Gave up (${x.lastError ?? "error"})` : x.lastError ? `Retrying (${x.lastError})` : "Queued"}</td><td>{x.attempts}</td></tr>
          ))}</tbody>
        </table></div>
        <p className="muted">Delivery history is kept for 30 days.</p>
      </div>
    </CompanyShell>
  );
}
