import type { Metadata } from "next";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Field, Form } from "@/components/Form";
import { Flash } from "@/components/Flash";
import { Shell } from "@/components/Shell";
import { requireUser } from "@/lib/session";
import { getConsents } from "@/modules/privacy/account";
import { changePasswordAction, deleteAccountAction, deleteRoutineHistoryAction, leaveOrganisationAction, updateNameAction, withdrawConsentAction } from "./actions";

export const metadata: Metadata = { title: "Account and privacy" };
export const dynamic = "force-dynamic";

export default async function AccountPage() {
  const user = await requireUser();
  const { state, history } = await getConsents(user.userId);
  const back = user.platformRole === "super_admin" ? "/admin" : user.memberships.some((m) => m.role === "company_admin") ? "/company" : "/app";
  const nav = [{ href: back, label: "Back to dashboard" }, { href: "/app/account", label: "Account and privacy" }];
  const consents: { which: string; on: boolean; label: string; detail: string }[] = [
    { which: "live_planning", on: state.livePlanning, label: "Live journey planning", detail: "Your home and work postcodes are sent to Transport for London to plan journeys." },
    { which: "whatsapp", on: state.whatsapp, label: "WhatsApp messages", detail: "LeaveBy may message you on WhatsApp. (WhatsApp sending is not connected yet.)" },
    { which: "routine_learning", on: state.routineLearning, label: "Learning from my routine", detail: "LeaveBy suggests more realistic activity times based on how long they really take. It never changes your routine without your approval." },
    { which: "workplace_alerts", on: state.workplaceAlerts, label: "Workplace alerts", detail: "Your organisation may send you disruption alerts. It never sees your route." },
  ];

  return (
    <Shell area={user.platformRole === "super_admin" ? "Platform admin" : "Account"} title="Account and privacy" nav={nav} user={user}>
      <h1>Account and privacy</h1>
      <Flash path="/app/account" />
      <p className="muted">You are in control of your data. Your organisation can see only that you are a member and your licence status.</p>

      <div className="card stack">
        <h2>Your details</h2>
        <p style={{ margin: 0 }}>Email: <strong>{user.email}</strong> <span className="muted">(changing your email is not available yet)</span></p>
        <Form action={updateNameAction} submit="Save name">
          <Field label="Full name" name="fullName" defaultValue={user.fullName} autoComplete="name" required maxLength={120} />
        </Form>
      </div>

      <div className="card stack">
        <h2>Change password</h2>
        <Form action={changePasswordAction} submit="Change password">
          <Field label="Current password" name="current" type="password" autoComplete="current-password" required />
          <Field label="New password" name="next" type="password" autoComplete="new-password" minLength={12} required hint="At least 12 characters. You will be signed out everywhere else." />
        </Form>
      </div>

      <div className="card stack">
        <h2>Your consents</h2>
        <div className="stack" style={{ gap: 10 }}>
          {consents.map((c) => (
            <div key={c.which} className="row" style={{ justifyContent: "space-between", alignItems: "start" }}>
              <div><strong>{c.label}</strong> <span className="badge">{c.on ? "On" : "Off"}</span><br /><span className="muted">{c.detail}</span></div>
              {c.on && (
                <form action={withdrawConsentAction}><input type="hidden" name="which" value={c.which} />
                  <ConfirmButton label={`Turn off ${c.label.toLowerCase()}`} message={`Turn off ${c.label.toLowerCase()}? This takes effect immediately.`} /></form>
              )}
            </div>
          ))}
        </div>
        <details>
          <summary>History of your consent choices ({history.length})</summary>
          {history.length === 0 ? <p className="muted">Nothing recorded yet.</p> : (
            <div className="table-wrap"><table>
              <thead><tr><th>When</th><th>What</th><th>Organisation</th></tr></thead>
              <tbody>{history.map((h, i) => (
                <tr key={i}><td>{new Date(h.at).toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" })}</td><td>{h.label}</td><td>{h.organisation ?? "—"}</td></tr>
              ))}</tbody>
            </table></div>
          )}
        </details>
      </div>

      <div className="card stack">
        <h2>Download your data</h2>
        <p className="muted" style={{ margin: 0 }}>A complete copy of what LeaveBy holds about you (profile, commute settings, preferences, consents, notifications, activity and sign-ins) as a JSON file. Passwords and session tokens are never included.</p>
        <div className="row"><a className="btn" href="/app/account/export">Download my data</a>
          <form action={deleteRoutineHistoryAction}><ConfirmButton label="Delete my routine history" message="Delete all recorded mornings (times, completions, reports)? Your routine itself is kept. This cannot be undone." /></form></div>
      </div>

      {user.memberships.length > 0 && (
        <div className="card stack">
          <h2>Your organisations</h2>
          {user.memberships.map((m) => (
            <div key={m.organisationId} className="row" style={{ justifyContent: "space-between" }}>
              <span>{m.organisationName} <span className="badge">{m.role === "company_admin" ? "Admin" : "Employee"}</span></span>
              <form action={leaveOrganisationAction}><input type="hidden" name="organisationId" value={m.organisationId} />
                <ConfirmButton label={`Leave ${m.organisationName}`} message={`Leave ${m.organisationName}? Your licence is freed and the organisation will no longer see you. Your own commute settings are kept.`} /></form>
            </div>
          ))}
          <p className="muted" style={{ margin: 0 }}>Leaving does not delete your account or your personal data. The only administrator of an organisation must make someone else an administrator before leaving.</p>
        </div>
      )}

      <div className="card stack" style={{ borderColor: "var(--err)" }}>
        <h2>Delete my account</h2>
        {user.platformRole === "super_admin" ? (
          <p className="muted" style={{ margin: 0 }}>Platform administrator accounts cannot be deleted here.</p>
        ) : (
          <>
            <p style={{ margin: 0 }}>This <strong>permanently erases</strong> your account and all personal data: commute settings, addresses, preferences, consents, notifications and sign-ins. It cannot be undone. Your organisation keeps its own records but not your identity. You may want to download your data first.</p>
            <Form action={deleteAccountAction} submit="Permanently delete my account">
              <Field label="Your password" name="password" type="password" autoComplete="current-password" required />
              <Field label="Type DELETE to confirm" name="confirm" autoComplete="off" required />
            </Form>
          </>
        )}
      </div>
    </Shell>
  );
}
