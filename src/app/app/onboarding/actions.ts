"use server";
import { redirect } from "next/navigation";
import type { FormState } from "@/components/Form";
import { bool, nums, str, strOrUndef, toState } from "@/lib/actionHelpers";
import { requireUser } from "@/lib/session";
import { saveStep, STEPS, type StepName } from "@/modules/onboarding/profile";

function input(step: StepName, fd: FormData): unknown {
  switch (step) {
    case "home": return { homeAddress: str(fd, "homeAddress") };
    case "workplace": return { officeId: strOrUndef(fd, "officeId"), workAddress: strOrUndef(fd, "workAddress") };
    case "transport": return { modes: fd.getAll("modes").filter((v): v is string => typeof v === "string") };
    case "schedule": return {
      workingDays: nums(fd, "workingDays"), arrivalTime: str(fd, "arrivalTime"),
      maxWalkMinutes: Number(str(fd, "maxWalkMinutes")), bufferMinutes: Number(str(fd, "bufferMinutes")),
    };
    case "notifications": return {
      inapp: bool(fd, "inapp"), email: bool(fd, "email"), whatsapp: bool(fd, "whatsapp"),
      whatsappNumber: strOrUndef(fd, "whatsappNumber"), whatsappConsent: bool(fd, "whatsappConsent"),
      workplaceAlerts: bool(fd, "workplaceAlerts"),
    };
    default: return {};
  }
}

/** Saves one wizard step for the signed-in user (and only that user), then moves on. */
export async function onboardingStepAction(step: StepName, _: FormState, fd: FormData): Promise<FormState> {
  if (!STEPS.includes(step)) return { error: "Unknown step" };
  const idx = STEPS.indexOf(step);
  try {
    const user = await requireUser();
    await saveStep(user.userId, step, input(step, fd));
  } catch (e) {
    // NEXT_REDIRECT from requireUser must propagate
    if ((e as { digest?: string }).digest?.startsWith("NEXT_REDIRECT")) throw e;
    return toState(e);
  }
  redirect(step === "finish" ? "/app?welcome=1" : `/app/onboarding?step=${idx + 2}`);
}
