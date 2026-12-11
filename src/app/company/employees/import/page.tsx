import type { Metadata } from "next";
import { CompanyShell } from "@/components/CompanyShell";
import { requireCompanyAdmin } from "@/lib/session";
import { getEntitlements } from "@/modules/entitlements/entitlements";
import { withTenant } from "@/modules/tenancy/withTenant";
import { ImportWizard } from "./ImportWizard";

export const metadata: Metadata = { title: "Bulk import" };
export const dynamic = "force-dynamic";

export default async function ImportPage() {
  const { user, ctx, organisationName } = await requireCompanyAdmin("org:invitations.bulk");
  const ent = await withTenant(ctx, (tx) => getEntitlements(tx));
  return (
    <CompanyShell organisationName={organisationName} user={user}>
      <h1>Bulk import</h1>
      {ent?.features.bulk_invites ? (
        <ImportWizard />
      ) : (
        <div className="card">
          <h2>Not included in your plan</h2>
          <p className="muted" style={{ margin: 0 }}>Bulk invitations are available on Business and Enterprise plans. You can still invite people one at a time from the Employees page.</p>
        </div>
      )}
      <p className="muted">
        Imported addresses are only ever used to send invitations. Having a company email domain never gives anyone access automatically: every person must accept their own invitation with the invited address.
      </p>
    </CompanyShell>
  );
}
