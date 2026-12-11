import { handleApi, json } from "@/lib/apiAuth";
import { listRosterPage } from "@/modules/integrations/hr";

export const dynamic = "force-dynamic";

/** GET /api/v1/roster?page=1&pageSize=100 — account-level directory only (no commute, address, route or routine data). */
export async function GET(req: Request) {
  return handleApi(req, "roster:read", async (p) => {
    const q = new URL(req.url).searchParams;
    return json(await listRosterPage(p.ctx, p.role, Number(q.get("page")) || 1, Number(q.get("pageSize")) || 100));
  });
}
