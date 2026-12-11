import type { Metadata } from "next";
import { CompanyShell } from "@/components/CompanyShell";
import { Flash } from "@/components/Flash";
import { ConfirmButton } from "@/components/ConfirmButton";
import { requireCompanyAdmin } from "@/lib/session";
import { listDepartments } from "@/modules/organisations/departments";
import { departmentAction } from "../actions";

export const metadata: Metadata = { title: "Departments" };
export const dynamic = "force-dynamic";

export default async function DepartmentsPage() {
  const { user, ctx, organisationName } = await requireCompanyAdmin("org:departments.manage");
  const departments = await listDepartments(ctx);
  return (
    <CompanyShell organisationName={organisationName} user={user}>
      <h1>Departments</h1>
      <Flash path="/company/departments" />
      <div className="card">
        {departments.length === 0 ? <p className="empty">No departments yet.</p> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Name</th><th>Members</th><th>Actions</th></tr></thead>
            <tbody>{departments.map((d) => (
              <tr key={d.id}>
                <td>
                  <form action={departmentAction} className="row" style={{ gap: 4 }}>
                    <input type="hidden" name="intent" value="rename" /><input type="hidden" name="id" value={d.id} />
                    <input name="name" defaultValue={d.name} required maxLength={80} aria-label={`Name of ${d.name}`}
                      style={{ font: "inherit", padding: ".4rem .6rem", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)" }} />
                    <button className="btn">Rename</button>
                  </form>
                </td>
                <td>{d.members}</td>
                <td>
                  <form action={departmentAction}>
                    <input type="hidden" name="intent" value="delete" /><input type="hidden" name="id" value={d.id} />
                    <ConfirmButton label="Delete" message="Delete this department? Its members are kept, just without a department." />
                  </form>
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
      <div className="card stack">
        <h2>Add a department</h2>
        <form action={departmentAction} className="row">
          <input type="hidden" name="intent" value="create" />
          <label className="field"><span>Name</span><input name="name" required maxLength={80} /></label>
          <button className="btn btn-primary">Add</button>
        </form>
      </div>
    </CompanyShell>
  );
}
