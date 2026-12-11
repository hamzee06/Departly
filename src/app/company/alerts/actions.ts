"use server";
import { runAndRedirect, str, strOrUndef } from "@/lib/actionHelpers";
import { appUrl } from "@/lib/mailer";
import { limitByKey } from "@/lib/rateLimit";
import { requireCompanyAdmin } from "@/lib/session";
import { sendAnnouncement } from "@/modules/alerts/announcements";

export async function sendAlertAction(fd: FormData): Promise<void> {
  await runAndRedirect("/company/alerts", async () => {
    const { ctx, role } = await requireCompanyAdmin("org:alerts.send");
    await limitByKey("alerts", ctx.organisationId, 20, 60 * 60_000);
    const r = await sendAnnouncement(ctx, role, { title: str(fd, "title"), body: str(fd, "body"), lineId: strOrUndef(fd, "lineId") ?? null }, new Date(), appUrl());
    return `Alert sent to ${r.audienceLabel} who opted in. Delivery status appears below.`;
  });
}
