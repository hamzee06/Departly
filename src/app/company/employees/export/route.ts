import { requireCompanyAdmin } from "@/lib/session";
import { exportMembersCsv } from "@/modules/employees/bulkInvites";

export const dynamic = "force-dynamic";

/** Account + licence information only (never commute data). Audit-logged by exportMembersCsv. */
export async function GET() {
  const { ctx, role } = await requireCompanyAdmin("org:employees.manage");
  const csv = await exportMembersCsv(ctx, role);
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="leaveby-employees.csv"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
