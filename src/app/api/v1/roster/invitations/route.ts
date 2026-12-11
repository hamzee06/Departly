import { handleApi, json, readJson } from "@/lib/apiAuth";
import { sendEmail, appUrl } from "@/lib/mailer";
import { inviteFromApi, orgNameFor } from "@/modules/integrations/hr";

export const dynamic = "force-dynamic";

/** POST /api/v1/roster/invitations  { "people": [{ "email": "...", "department": "..." }] } — sends invitations (max 200). Never removes anyone. */
export async function POST(req: Request) {
  return handleApi(req, "roster:write", async (p) => {
    const body = (await readJson(req)) as { people?: unknown };
    const org = await orgNameFor(p.ctx);
    const { outcomes } = await inviteFromApi(p.ctx, p.role, body?.people, ({ email, token }) => sendEmail({
      to: email,
      subject: `You have been invited to join ${org} on LeaveBy`,
      text: `Accept your invitation (valid 7 days): ${appUrl()}/invite/${token}\n\nYour organisation will only see that you are a member and your licence status.`,
    }));
    return json({ outcomes }, 200);
  });
}
