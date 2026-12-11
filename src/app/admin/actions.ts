"use server";
// Platform (super admin) actions. requireSuperAdmin() 404s anyone else; the database independently re-checks the DB-held flag.
import { runAndRedirect, str, strOrUndef } from "@/lib/actionHelpers";
import { requireSuperAdmin } from "@/lib/session";
import { createPlan, extendTrial, reactivateCompany, recordManualPayment, setPriceActive, suspendCompany, updatePlan, upsertPrice, voidInvoice } from "@/modules/admin/platform";
import { FEATURE_KEYS } from "@/modules/entitlements/entitlements";

function features(fd: FormData): Record<string, boolean> {
  const on = new Set(fd.getAll("features").map(String));
  return Object.fromEntries(FEATURE_KEYS.map((k) => [k, on.has(k)]));
}

export async function planAction(fd: FormData): Promise<void> {
  await runAndRedirect("/admin/plans", async () => {
    const admin = await requireSuperAdmin();
    switch (str(fd, "intent")) {
      case "create":
        await createPlan(admin.userId, { key: str(fd, "key"), name: str(fd, "name"), description: strOrUndef(fd, "description"), features: features(fd) });
        return "Plan created. Add at least one price before customers can subscribe.";
      case "update":
        await updatePlan(admin.userId, str(fd, "id"), { name: str(fd, "name"), description: strOrUndef(fd, "description"), features: features(fd), isActive: fd.get("isActive") === "on" });
        return "Plan updated.";
      case "price":
        await upsertPrice(admin.userId, { planId: str(fd, "id"), currency: str(fd, "currency"), interval: str(fd, "interval"), unitAmount: Number(str(fd, "unitAmount")) });
        return "Price saved. It applies from each customer's next invoice.";
      case "price_off": await setPriceActive(admin.userId, str(fd, "priceId"), false); return "Price deactivated.";
      case "price_on": await setPriceActive(admin.userId, str(fd, "priceId"), true); return "Price activated.";
      default: throw new Error("Unknown action");
    }
  });
}

export async function companyAction(fd: FormData): Promise<void> {
  await runAndRedirect("/admin/companies", async () => {
    const admin = await requireSuperAdmin();
    const id = str(fd, "organisationId");
    switch (str(fd, "intent")) {
      case "suspend": await suspendCompany(admin.userId, id, str(fd, "reason")); return "Company suspended.";
      case "reactivate": await reactivateCompany(admin.userId, id); return "Company reactivated.";
      case "extend": await extendTrial(admin.userId, id, Number(str(fd, "days"))); return "Trial extended.";
      default: throw new Error("Unknown action");
    }
  });
}

export async function invoiceAction(fd: FormData): Promise<void> {
  await runAndRedirect("/admin/invoices", async () => {
    const admin = await requireSuperAdmin();
    const id = str(fd, "invoiceId");
    if (str(fd, "intent") === "void") { await voidInvoice(admin.userId, id); return "Invoice voided."; }
    const r = await recordManualPayment(admin.userId, id, str(fd, "reference"));
    return r.duplicate ? "That payment reference was already recorded. Nothing changed." : "Payment recorded and the subscription updated.";
  });
}
