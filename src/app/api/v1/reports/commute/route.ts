import { handleApi, json } from "@/lib/apiAuth";
import { getOrgReport } from "@/modules/reporting/report";

export const dynamic = "force-dynamic";

/** GET /api/v1/reports/commute?weeks=8 — the same privacy-protected aggregates as the company report (small groups are null). */
export async function GET(req: Request) {
  return handleApi(req, "reports:read", async (p) => {
    const weeks = Math.min(Math.max(Number(new URL(req.url).searchParams.get("weeks")) || 8, 1), 26);
    return json(await getOrgReport(p.ctx, p.role, { weeks }));
  });
}
