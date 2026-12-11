import { handleApi, json, readJson } from "@/lib/apiAuth";
import { rosterDiff } from "@/modules/integrations/hr";

export const dynamic = "force-dynamic";

/** POST /api/v1/roster/diff  { "people": [{ "email": "...", "department": "..." }] } — compares your HR list with LeaveBy. Changes nothing. */
export async function POST(req: Request) {
  return handleApi(req, "roster:read", async (p) => {
    const body = (await readJson(req)) as { people?: unknown };
    return json(await rosterDiff(p.ctx, p.role, body?.people));
  });
}
