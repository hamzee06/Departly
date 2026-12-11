"use client";
import { useActionState } from "react";
import { createKeyAction, createWebhookAction, rotateSecretAction, type SecretState } from "./actions";

const SCOPES: [string, string][] = [
  ["roster:read", "Read the employee list"],
  ["roster:write", "Send invitations"],
  ["reports:read", "Read aggregate reports"],
];
const EVENTS: [string, string][] = [
  ["member.joined", "Person joined"], ["member.updated", "Role or department changed"], ["member.suspended", "Person suspended"],
  ["member.reactivated", "Person reactivated"], ["member.removed", "Person removed or erased"],
];

function Reveal({ s }: { s: SecretState }) {
  if (!s.secret) return null;
  return (
    <div className="alert" role="status" style={{ border: "2px solid var(--brand)", padding: 12, borderRadius: 8 }}>
      <strong>Copy your {s.kind} now.</strong> It is shown only once and cannot be retrieved later.
      <pre style={{ margin: "8px 0", whiteSpace: "pre-wrap", wordBreak: "break-all", userSelect: "all" }} data-testid="secret">{s.secret}</pre>
      <span className="muted">Store it in your secret manager. If it is ever exposed, revoke or rotate it.</span>
    </div>
  );
}

export function NewKeyForm() {
  const [s, action, pending] = useActionState(createKeyAction, {} as SecretState);
  return (
    <form action={action} className="stack">
      <Reveal s={s} />
      {s.error && <p role="alert" className="alert alert-error">{s.error}</p>}
      <label className="field"><span>Key name</span><input name="name" maxLength={80} required placeholder="e.g. HR system sync" /></label>
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend>Permissions</legend>
        {SCOPES.map(([v, l]) => <label key={v} className="row" style={{ gap: 8 }}><input type="checkbox" name="scopes" value={v} defaultChecked={v === "roster:read"} />{l} <code>{v}</code></label>)}
      </fieldset>
      <label className="field"><span>Expires</span>
        <select name="expiresInDays" defaultValue="365"><option value="90">in 90 days</option><option value="365">in 1 year</option><option value="">never</option></select></label>
      <button className="btn" disabled={pending}>{pending ? "Creating…" : "Create API key"}</button>
    </form>
  );
}

export function NewWebhookForm() {
  const [s, action, pending] = useActionState(createWebhookAction, {} as SecretState);
  return (
    <form action={action} className="stack">
      <Reveal s={s} />
      {s.error && <p role="alert" className="alert alert-error">{s.error}</p>}
      <label className="field"><span>Endpoint URL (https)</span><input name="url" type="url" maxLength={500} required placeholder="https://hr.example.com/leaveby-webhook" /></label>
      <label className="field"><span>Description (optional)</span><input name="description" maxLength={120} /></label>
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend>Events</legend>
        {EVENTS.map(([v, l]) => <label key={v} className="row" style={{ gap: 8 }}><input type="checkbox" name="events" value={v} defaultChecked />{l} <code>{v}</code></label>)}
      </fieldset>
      <button className="btn" disabled={pending}>{pending ? "Adding…" : "Add webhook"}</button>
    </form>
  );
}

export function RotateForm({ id, label }: { id: string; label: string }) {
  const [s, action, pending] = useActionState(rotateSecretAction, {} as SecretState);
  return (
    <form action={action} className="stack">
      <input type="hidden" name="id" value={id} />
      <Reveal s={s} />
      {s.error && <p role="alert" className="alert alert-error">{s.error}</p>}
      <button className="btn" disabled={pending} aria-label={`Rotate signing secret for ${label}`}>{pending ? "Rotating…" : "Rotate secret"}</button>
    </form>
  );
}
