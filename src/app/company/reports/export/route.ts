import { requireCompanyAdmin } from "@/lib/session";
import { getOrgReport, reportToCsv } from "@/modules/reporting/report";
import { withTenant } from "@/modules/tenancy/withTenant";
import { writeAudit } from "@/modules/audit/audit";

export const dynamic = "force-dynamic";

/** Aggregates only (suppressed cells are marked). Audit-logged. */
export async function GET() {
  const { ctx, role, user } = await requireCompanyAdmin("org:reports.aggregate");
  const csv = reportToCsv(await getOrgReport(ctx, role));
  await withTenant(ctx, (tx) => writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: user.userId, action: "report.exported", metadata: { kind: "commute_aggregate" } }));
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="leaveby-commute-report.csv"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
