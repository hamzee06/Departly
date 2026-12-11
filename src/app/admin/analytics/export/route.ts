import { requireSuperAdmin } from "@/lib/session";
import { getPlatformOverview, platformOverviewCsv } from "@/modules/admin/platform";

export const dynamic = "force-dynamic";

export async function GET() {
  const admin = await requireSuperAdmin();
  const now = new Date();
  return new Response(platformOverviewCsv(await getPlatformOverview(admin.userId, now), now), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="leaveby-platform-analytics.csv"', "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}
