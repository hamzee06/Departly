"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { FormState } from "@/components/Form";
import { runAndRedirect, str, toState } from "@/lib/actionHelpers";
import { appUrl, sendEmail } from "@/lib/mailer";
import { limitByKey } from "@/lib/rateLimit";
import { clearSessionCookie, getSessionToken, requireUser } from "@/lib/session";
import { sha256 } from "@/modules/auth/auth";
import { deleteRoutineHistory } from "@/modules/routine/service";
import { changePassword, deleteMyAccount, leaveOrganisation, updateName, withdrawConsent, type ConsentKind } from "@/modules/privacy/account";

const PATH = "/app/account";
const isRedirect = (e: unknown) => (e as { digest?: string }).digest?.startsWith("NEXT_REDIRECT");

export async function updateNameAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const user = await requireUser();
    await updateName(user.userId, str(fd, "fullName"));
    revalidatePath(PATH);
    return { message: "Name updated." };
  } catch (e) {
    if (isRedirect(e)) throw e;
    return toState(e, { fullName: str(fd, "fullName") });
  }
}

export async function changePasswordAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const user = await requireUser();
    await limitByKey("pwchange", user.userId, 5, 15 * 60_000); // slows guessing of the current password
    const token = await getSessionToken();
    await changePassword(user.userId, str(fd, "current"), str(fd, "next"), token ? sha256(token) : null);
    await sendEmail({ to: user.email, subject: "Your LeaveBy password was changed", text: `Your LeaveBy password was just changed and all other sessions were signed out.

If this was not you, reset your password immediately: ${appUrl()}/forgot-password` }).catch((e) => console.error("password-change notice failed", (e as Error).message));
    return { message: "Password changed. You have been signed out everywhere else." };
  } catch (e) {
    if (isRedirect(e)) throw e;
    return toState(e);
  }
}

export async function withdrawConsentAction(fd: FormData): Promise<void> {
  await runAndRedirect(PATH, async () => {
    const user = await requireUser();
    const which = str(fd, "which");
    if (!["live_planning", "whatsapp", "workplace_alerts", "routine_learning"].includes(which)) throw new Error("Unknown consent");
    await withdrawConsent(user.userId, which as ConsentKind);
    return "Consent withdrawn. It takes effect immediately.";
  });
}

export async function deleteRoutineHistoryAction(): Promise<void> {
  await runAndRedirect(PATH, async () => {
    const user = await requireUser();
    const n = await deleteRoutineHistory(user.userId);
    return n ? `Deleted ${n} recorded morning${n === 1 ? "" : "s"}. Your routine itself is unchanged.` : "There was no routine history to delete.";
  });
}

export async function leaveOrganisationAction(fd: FormData): Promise<void> {
  await runAndRedirect(PATH, async () => {
    const user = await requireUser();
    await leaveOrganisation(user.userId, str(fd, "organisationId"));
    return "You have left the organisation. Your own commute data is unchanged.";
  });
}

export async function deleteAccountAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const user = await requireUser();
    await limitByKey("acctdelete", user.userId, 5, 15 * 60_000);
    await deleteMyAccount(user.userId, { password: str(fd, "password"), confirm: str(fd, "confirm") });
    await sendEmail({ to: user.email, subject: "Your LeaveBy account was deleted", text: "Your LeaveBy account and personal data were permanently deleted at your request. We hold no further information about you except what the law requires (for example, anonymised audit records). Nothing more is needed from you." }).catch((e) => console.error("deletion notice failed", (e as Error).message));
    await clearSessionCookie();
  } catch (e) {
    if (isRedirect(e)) throw e;
    return toState(e);
  }
  redirect("/login?deleted=1");
}
