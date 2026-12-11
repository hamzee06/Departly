"use server";
// Billing actions for company admins. Each re-verifies the caller; the organisation is never taken from the form.
import { revalidatePath } from "next/cache";
import { runAndRedirect, str } from "@/lib/actionHelpers";
import { limitByKey } from "@/lib/rateLimit";
import { requireCompanyAdmin } from "@/lib/session";
import { cancelSubscription, changeLicences, changePlan, discardPendingChange, resumeSubscription, subscribe } from "@/modules/billing/billing";

const PATH = "/company/billing";

export async function subscribeAction(fd: FormData): Promise<void> {
  await runAndRedirect(PATH, async () => {
    const { ctx, role } = await requireCompanyAdmin("org:billing.manage");
    await limitByKey("billing", ctx.organisationId, 30, 60 * 60_000);
    const r = await subscribe(ctx, role, { planKey: str(fd, "planKey"), interval: str(fd, "interval"), licences: Number(str(fd, "licences")), currency: str(fd, "currency") || "GBP" });
    revalidatePath(PATH);
    return r.status === "succeeded"
      ? `Payment received. Invoice ${r.invoiceNumber} is paid and your subscription is active.`
      : r.status === "failed"
        ? `The payment for invoice ${r.invoiceNumber} failed. Please try again or contact us.`
        : `Invoice ${r.invoiceNumber} created. Your plan activates as soon as payment is received. See the invoice for how to pay.`;
  });
}

export async function changeAction(fd: FormData): Promise<void> {
  await runAndRedirect(PATH, async () => {
    const { ctx, role } = await requireCompanyAdmin("org:billing.manage");
    await limitByKey("billing", ctx.organisationId, 30, 60 * 60_000);
    const intent = str(fd, "intent");
    if (intent === "licences") {
      const r = await changeLicences(ctx, role, Number(str(fd, "licences")));
      return r.effect === "scheduled" ? "Licence reduction scheduled for your next renewal."
        : r.effect === "applied" ? "Licences updated."
        : "A prorated invoice was created for the extra licences. They are added when it is paid.";
    }
    if (intent === "plan") {
      const r = await changePlan(ctx, role, { planKey: str(fd, "planKey"), interval: str(fd, "interval") || undefined });
      return r.effect === "scheduled" ? "Plan change scheduled for your next renewal."
        : r.effect === "applied" ? "Plan changed."
        : "A prorated upgrade invoice was created. The new plan starts when it is paid.";
    }
    if (intent === "discard") { await discardPendingChange(ctx, role); return "Pending change discarded."; }
    if (intent === "cancel") { await cancelSubscription(ctx, role); return "Subscription cancelled. You keep access until the end of the paid period."; }
    if (intent === "resume") { await resumeSubscription(ctx, role); return "Subscription resumed."; }
    throw new Error("Unknown action");
  });
}
