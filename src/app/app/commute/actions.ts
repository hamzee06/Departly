"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { FormState } from "@/components/Form";
import { bool, str, toState } from "@/lib/actionHelpers";
import { requireUser } from "@/lib/session";
import { saveCommuteSettings } from "@/modules/commute/service";
import { markRead } from "@/modules/notifications/queue";

export async function saveCommuteAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const user = await requireUser();
    const typical = str(fd, "typicalJourneyMinutes").trim();
    await saveCommuteSettings(user.userId, {
      typicalJourneyMinutes: typical === "" ? null : Number(typical),
      disruptionExtraMinutes: Number(str(fd, "disruptionExtraMinutes") || 0),
      lineIds: fd.getAll("lineIds").filter((v): v is string => typeof v === "string"),
      livePlanningConsent: bool(fd, "livePlanningConsent"),
    });
    revalidatePath("/app");
    return { message: "Saved. Your departure time on the Today page now uses these settings." };
  } catch (e) {
    if ((e as { digest?: string }).digest?.startsWith("NEXT_REDIRECT")) throw e;
    return toState(e);
  }
}

export async function markAllReadAction(): Promise<void> {
  const user = await requireUser();
  await markRead(user.userId);
  revalidatePath("/app/notifications");
  redirect("/app/notifications");
}

export async function markOneReadAction(fd: FormData): Promise<void> {
  const user = await requireUser();
  const id = str(fd, "id");
  if (/^[0-9a-f-]{36}$/i.test(id)) await markRead(user.userId, id);
  revalidatePath("/app/notifications");
  redirect("/app/notifications");
}
