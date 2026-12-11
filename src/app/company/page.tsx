import type { Metadata } from "next";
import Link from "next/link";
import { CompanyShell } from "@/components/CompanyShell";
import { Stat } from "@/components/Shell";
import { requireCompanyAdmin } from "@/lib/session";
import { getEntitlements } from "@/modules/entitlements/entitlements";
import { getOrgReport } from "@/modules/reporting/report";
import { withTenant } from "@/modules/tenancy/withTenant";

export const metadata: Metadata = { title: "Company dashboard" };
export const dynamic = "force-dynamic";

export default async function CompanyDashboard() {
  const { user, ctx, role, organisationName } = await requireCompanyAdmin("org:dashboard");
  const report = await getOrgReport(ctx, role).catch(() => null);

  // Everything below is read under the verified tenant context (RLS-scoped) and contains NO commute data.
  const data = await withTenant(ctx, async (tx) => {
    const sub = await tx.query(
      `SELECT s.status, s.licence_limit, s.trial_ends_at, p.name AS plan
       FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id ORDER BY s.created_at DESC LIMIT 1`,
    );
    const counts = await tx.query(
      `SELECT (SELECT count(*)::int FROM memberships WHERE status = 'active') AS active,
              (SELECT count(*)::int FROM memberships WHERE status = 'suspended') AS suspended,
              (SELECT count(*)::int FROM invitations WHERE status = 'pending' AND expires_at > now()) AS pending,
              (SELECT count(*)::int FROM invitations WHERE status = 'pending' AND expires_at > now() AND send_status = 'failed') AS failed,
              (SELECT count(*)::int FROM offices) AS offices,
              (SELECT count(*)::int FROM departments) AS departments`,
    );
    return { sub: sub.rows[0], c: counts.rows[0], ent: await getEntitlements(tx) };
  });
  const limit: number = data.sub?.licence_limit ?? 0;
  const fmt = (d: Date | null) => (d ? new Date(d).toLocaleDateString("en-GB") : "—");

  return (
    <CompanyShell organisationName={organisationName} user={user}>
      <h1>Overview</h1>
      <div className="grid-cards">
        <Stat label="Active employees" value={data.c.active} />
        <Stat label="Pending invitations" value={data.c.pending} sub={data.c.failed ? `${data.c.failed} failed to send` : undefined} />
        <Stat label="Licences available" value={Math.max(limit - data.c.active, 0)} sub={`${data.c.active} of ${limit} used`} />
        <Stat label="Plan" value={data.sub?.plan ?? "—"} sub={data.sub ? `${data.sub.status}${data.sub.status === "trial" ? ` · ends ${fmt(data.sub.trial_ends_at)}` : ""}` : "No subscription"} />
        <Stat label="Offices" value={data.c.offices} />
        <Stat label="Departments" value={data.c.departments} />
      </div>

      {data.c.failed > 0 && (
        <p className="alert alert-warn">{data.c.failed} invitation email(s) could not be sent. <Link href="/company/employees">Review and resend</Link>.</p>
      )}
      {data.c.active === 1 && data.c.pending === 0 && (
        <div className="card">
          <h2>Get your team started</h2>
          <p className="muted">Add your office, then invite employees one by one or in bulk. Each person sets up their own commute; you never need to enter it.</p>
          <div className="row">
            <Link className="btn btn-primary" href="/company/employees">Invite employees</Link>
            <Link className="btn" href="/company/offices">Add an office</Link>
          </div>
        </div>
      )}

      <div className="card">
        <p className="muted" style={{ margin: 0 }}>
          Privacy: this dashboard shows account and licence status only. Home addresses, routes, journey history and routines are private to each employee and are not accessible to administrators.
        </p>
      </div>

      <div className="card stack">
        <h2>Commute snapshot</h2>
        {report ? (
          <>
            <div className="grid-cards">
              <Stat label="Employees with commute set up" value={report.configuredCommuters ?? "Hidden"} sub={report.configuredCommuters === null ? `fewer than ${report.k}` : undefined} />
              <Stat label="Lines seriously disrupted now" value={report.affectedNow ? `about ${report.affectedNow.percent}%` : "Hidden"} sub={report.affectedNow ? "of commuters (estimated)" : `groups under ${report.k} are hidden`} />
            </div>
            <div className="row"><Link className="btn" href="/company/reports">Open reports</Link><Link className="btn" href="/company/alerts">Send a workplace alert</Link></div>
          </>
        ) : <p className="muted" style={{ margin: 0 }}>Commute statistics are unavailable for the current subscription state.</p>}
        <p className="muted" style={{ margin: 0, fontSize: ".85rem" }}>Group statistics only. Disruption figures are estimates, not attendance.</p>
      </div>
    </CompanyShell>
  );
}
