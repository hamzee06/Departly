import type { Metadata } from "next";
import { CompanyShell } from "@/components/CompanyShell";
import { Flash } from "@/components/Flash";
import { Field, Form } from "@/components/Form";
import { ConfirmButton } from "@/components/ConfirmButton";
import { Stat } from "@/components/Shell";
import { requireCompanyAdmin } from "@/lib/session";
import { listInvitations } from "@/modules/employees/invitations";
import { licenceSummary, listMembers } from "@/modules/employees/members";
import { listDepartments } from "@/modules/organisations/departments";
import { invitationAction, inviteAction, memberAction } from "../actions";

export const metadata: Metadata = { title: "Employees" };
export const dynamic = "force-dynamic";

const fmt = (d: Date | null) => (d ? new Date(d).toLocaleDateString("en-GB") : "—");

export default async function EmployeesPage() {
  const { user, ctx, role, organisationName } = await requireCompanyAdmin("org:employees.manage");
  const [members, invitations, departments, licences] = await Promise.all([
    listMembers(ctx, role), listInvitations(ctx, role), listDepartments(ctx), licenceSummary(ctx, role),
  ]);
  const open = invitations.filter((i) => i.status === "pending" || i.status === "expired");

  return (
    <CompanyShell organisationName={organisationName} user={user}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>Employees</h1>
        <a className="btn" href="/company/employees/export">Export CSV</a>
      </div>
      <Flash path="/company/employees" />

      <div className="grid-cards">
        <Stat label="Licences used" value={`${licences.used} / ${licences.limit}`} />
        <Stat label="Available" value={licences.available} />
      </div>

      <div className="card stack">
        <h2>Invite an employee</h2>
        <Form action={inviteAction} submit="Send invitation" className="row">
          <Field label="Work email" name="email" type="email" required />
          {departments.length > 0 && (
            <label className="field"><span>Department</span>
              <select name="departmentId" defaultValue=""><option value="">None</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
          )}
        </Form>
        <p className="muted" style={{ margin: 0 }}>Employees set up their own commute. You only see account and licence status, never addresses, routes or routines.</p>
      </div>

      <div className="card">
        <h2>Members ({members.length})</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Department</th><th>Joined</th><th>Actions</th></tr></thead>
          <tbody>{members.map((m) => {
            const self = m.email === user.email;
            return (
              <tr key={m.membershipId}>
                <td>{m.fullName}</td><td>{m.email}</td>
                <td><span className="badge">{m.role === "company_admin" ? "Admin" : "Employee"}</span></td>
                <td>{m.status === "active" ? "Active" : <span className="badge" style={{ background: "var(--warn-soft)", color: "var(--warn)" }}>Suspended</span>}</td>
                <td>
                  <form action={memberAction} className="row" style={{ gap: 4 }}>
                    <input type="hidden" name="intent" value="department" />
                    <input type="hidden" name="membershipId" value={m.membershipId} />
                    <select name="departmentId" defaultValue={m.departmentId ?? ""} aria-label={`Department for ${m.fullName}`}>
                      <option value="">None</option>
                      {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                    </select>
                    <button className="btn">Save</button>
                  </form>
                </td>
                <td>{fmt(m.joinedAt)}</td>
                <td>
                  {self ? <span className="muted">You</span> : (
                    <div className="row" style={{ gap: 4 }}>
                      {m.status === "active"
                        ? <ActionBtn id={m.membershipId} intent="suspend" label="Suspend" />
                        : <ActionBtn id={m.membershipId} intent="reactivate" label="Reactivate" />}
                      {m.role === "employee"
                        ? <ActionBtn id={m.membershipId} intent="promote" label="Make admin" />
                        : <ActionBtn id={m.membershipId} intent="demote" label="Make employee" />}
                      <ActionBtn id={m.membershipId} intent="remove" label="Remove" />
                    </div>
                  )}
                </td>
              </tr>
            );
          })}</tbody>
        </table></div>
      </div>

      <div className="card">
        <h2>Invitations ({open.length})</h2>
        {open.length === 0 ? <p className="empty">No pending invitations.</p> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Email</th><th>Department</th><th>Delivery</th><th>Status</th><th>Expires</th><th>Actions</th></tr></thead>
            <tbody>{open.map((i) => (
              <tr key={i.id}>
                <td>{i.email}</td><td>{i.department ?? "—"}</td>
                <td>{i.sendStatus === "sent" ? `Sent ${fmt(i.lastSentAt)}` : i.sendStatus === "failed" ? <strong style={{ color: "var(--err)" }}>Failed to send</strong> : "Not sent"}
                  {i.resendCount > 0 && <span className="muted"> · resent {i.resendCount}×</span>}</td>
                <td>{i.status === "expired" ? "Expired" : "Awaiting acceptance"}</td>
                <td>{fmt(i.expiresAt)}</td>
                <td><div className="row" style={{ gap: 4 }}>
                  <InviteBtn id={i.id} intent="resend" label="Resend" />
                  <InviteBtn id={i.id} intent="revoke" label="Revoke" />
                </div></td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
    </CompanyShell>
  );
}

function ActionBtn({ id, intent, label }: { id: string; intent: string; label: string }) {
  const confirm = intent === "remove" ? "Remove this person from your organisation? Their licence is freed. Their own LeaveBy account is not deleted." : intent === "suspend" ? "Suspend this person? They lose access to the organisation until reactivated." : null;
  return (
    <form action={memberAction}>
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="membershipId" value={id} />
      {confirm ? <ConfirmButton label={label} message={confirm} /> : <button className="btn">{label}</button>}
    </form>
  );
}
function InviteBtn({ id, intent, label }: { id: string; intent: string; label: string }) {
  return (
    <form action={invitationAction}>
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="invitationId" value={id} />
      {intent === "revoke" ? <ConfirmButton label={label} message="Revoke this invitation? The link will stop working." /> : <button className="btn">{label}</button>}
    </form>
  );
}
