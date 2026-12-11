import { checkLimit } from "@/lib/rateLimit";
import { requireUser } from "@/lib/session";
import { exportMyData } from "@/modules/privacy/account";

export const dynamic = "force-dynamic";

/** Downloads everything LeaveBy holds about the signed-in person (never anyone else's, never secrets). Audit-logged. */
export async function GET() {
  const user = await requireUser();
  await checkLimit(`export:${user.userId}`, 5, 60 * 60_000);
  const data = await exportMyData(user.userId);
  return new Response(JSON.stringify(data, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": 'attachment; filename="leaveby-my-data.json"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
