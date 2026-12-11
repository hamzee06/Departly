"use server";
// All mutations are Server Actions: Next.js verifies Origin vs Host on every action (CSRF protection),
// and the session cookie is SameSite=Lax + HttpOnly. Authorization is re-checked here, never trusted from the UI.
import { redirect } from "next/navigation";
import { ZodError } from "zod";
import type { FormState } from "@/components/Form";
import { setFlash } from "@/lib/actionHelpers";
import { limitByIp, limitByKey, RateLimitError } from "@/lib/rateLimit";
import { appUrl, sendEmail } from "@/lib/mailer";
import {
  clearSessionCookie, getCurrentUser, getSessionToken, homeFor, requireUser, safeNext, setSessionCookie,
} from "@/lib/session";
import { AuthError, login, logout, registerUser } from "@/modules/auth/auth";
import { requestPasswordReset, resetPassword } from "@/modules/auth/passwordReset";
import { acceptInvitation, InvitationError } from "@/modules/employees/invitations";
import { ForbiddenError } from "@/modules/rbac/permissions";
import { registerCompany } from "@/modules/organisations/registerCompany";
import { NotAMemberError } from "@/modules/tenancy/withTenant";

const MIN = 60_000;
const str = (fd: FormData, k: string) => (typeof fd.get(k) === "string" ? (fd.get(k) as string) : "");

function toState(e: unknown, values?: Record<string, string>): FormState {
  const out = toStateInner(e);
  return values ? { ...out, values } : out;
}
function toStateInner(e: unknown): FormState {
  if (e instanceof ZodError) return { error: e.issues[0]?.message ?? "Please check your input." };
  if (e instanceof AuthError || e instanceof InvitationError || e instanceof RateLimitError || e instanceof ForbiddenError || e instanceof NotAMemberError)
    return { error: e.message };
  console.error(e);
  return { error: "Something went wrong. Please try again." };
}

export async function registerAction(_: FormState, fd: FormData): Promise<FormState> {
  let dest = "/app";
  try {
    await limitByIp("register", 10, 15 * MIN);
    const input = { email: str(fd, "email"), password: str(fd, "password"), fullName: str(fd, "fullName") };
    await registerUser(input);
    const s = await login({ email: input.email, password: input.password });
    await setSessionCookie(s.token, s.expiresAt);
    const user = await getCurrentUser();
    dest = safeNext(str(fd, "next")) ?? (user ? homeFor(user) : "/app");
  } catch (e) {
    return toState(e, { email: str(fd, "email"), fullName: str(fd, "fullName") });
  }
  redirect(dest);
}

export async function loginAction(_: FormState, fd: FormData): Promise<FormState> {
  let dest = "/app";
  try {
    await limitByIp("login", 30, 15 * MIN);
    const email = str(fd, "email");
    await limitByKey("login", email, 8, 15 * MIN); // slows credential stuffing against one account
    const s = await login({ email, password: str(fd, "password") });
    await setSessionCookie(s.token, s.expiresAt);
    const user = await getCurrentUser();
    dest = safeNext(str(fd, "next")) ?? (user ? homeFor(user) : "/app");
  } catch (e) {
    return toState(e, { email: str(fd, "email") });
  }
  redirect(dest);
}

export async function logoutAction() {
  const t = await getSessionToken();
  if (t) await logout(t);
  await clearSessionCookie();
  redirect("/login");
}

export async function forgotAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    await limitByIp("forgot", 10, 15 * MIN);
    const email = str(fd, "email");
    await limitByKey("forgot", email, 3, 15 * MIN);
    const r = await requestPasswordReset(email);
    if (r) {
      await sendEmail({ to: email, subject: "Reset your LeaveBy password",
        text: `Use this link within 1 hour: ${appUrl()}/reset-password/${r.token}\nIf you did not request this, ignore this email.` });
    }
  } catch (e) {
    if (e instanceof ZodError || e instanceof RateLimitError) return toState(e);
    console.error(e);
  }
  // Identical response whether or not the account exists (no enumeration).
  return { message: "If an account exists for that email, a reset link has been sent." };
}

export async function resetAction(token: string, _: FormState, fd: FormData): Promise<FormState> {
  try {
    await limitByIp("reset", 10, 15 * MIN);
    await resetPassword(token, str(fd, "password"));
  } catch (e) {
    return toState(e);
  }
  redirect("/login?reset=1");
}

export async function registerCompanyAction(_: FormState, fd: FormData): Promise<FormState> {
  try {
    const user = await requireUser();
    await limitByIp("register-company", 5, 60 * MIN);
    await registerCompany(user.userId, {
      name: str(fd, "name"),
      licenceLimit: Number(str(fd, "licences") || 10),
    });
  } catch (e) {
    return toState(e);
  }
  redirect("/company");
}

export async function acceptInviteAction(token: string): Promise<void> {
  const user = await requireUser();
  try {
    await acceptInvitation(user.userId, token);
  } catch (e) {
    const msg = e instanceof InvitationError ? e.message : "Could not accept invitation.";
    const here = `/invite/${encodeURIComponent(token)}`;
    await setFlash(here, "error", msg);
    redirect(here);
  }
  redirect("/app/onboarding");
}
