import Link from "next/link";
import { requireCompanyAdmin } from "@/lib/session";
import { getEntitlements } from "@/modules/entitlements/entitlements";
import { withTenant } from "@/modules/tenancy/withTenant";

/** Shown on every company page when the subscription needs attention (warning / read-only / blocked). */
export async function BillingBanner() {
  const { ctx } = await requireCompanyAdmin("org:dashboard");
  const ent = await withTenant({ ...ctx, orgRole: "company_admin" }, (tx) => getEntitlements(tx));
  if (!ent || ent.access.level === "full" || !ent.access.message) return null;
  const bad = ent.access.level === "read_only" || ent.access.level === "blocked";
  return (
    <p role={bad ? "alert" : "status"} className={`alert ${bad ? "alert-error" : "alert-warn"}`}>
      {ent.access.message} <Link href="/company/billing">Open billing</Link>
    </p>
  );
}
