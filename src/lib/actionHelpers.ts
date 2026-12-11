import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ZodError } from "zod";
import type { FormState } from "@/components/Form";
import { RateLimitError } from "@/lib/rateLimit";
import { AuthError } from "@/modules/auth/auth";
import { CsvError } from "@/modules/employees/csv";
import { InvitationError } from "@/modules/employees/invitations";
import { AppError } from "@/modules/errors";
import { ForbiddenError } from "@/modules/rbac/permissions";
import { NotAMemberError } from "@/modules/tenancy/withTenant";

export const str = (fd: FormData, k: string): string => (typeof fd.get(k) === "string" ? (fd.get(k) as string) : "");
export const strOrUndef = (fd: FormData, k: string): string | undefined => str(fd, k).trim() || undefined;
export const bool = (fd: FormData, k: string): boolean => fd.get(k) === "on" || fd.get(k) === "true";
export const nums = (fd: FormData, k: string): number[] => fd.getAll(k).map((v) => Number(v)).filter((n) => Number.isInteger(n));

/** Maps expected errors to a user-safe message. Anything else is logged and hidden behind a generic message. */
export function message(e: unknown): string {
  if (e instanceof ZodError) return e.issues[0]?.message ?? "Please check your input.";
  if (
    e instanceof AppError || e instanceof CsvError || e instanceof AuthError || e instanceof InvitationError ||
    e instanceof RateLimitError || e instanceof ForbiddenError || e instanceof NotAMemberError
  ) return e.message;
  console.error(e);
  return "Something went wrong. Please try again.";
}

export function toState(e: unknown, values?: Record<string, string>): FormState {
  return values ? { error: message(e), values } : { error: message(e) };
}

const PROD = process.env.NODE_ENV === "production";
export const FLASH_COOKIE = PROD ? "__Host-lb_flash" : "lb_flash";

/**
 * Result message for plain form buttons. Stored in a short-lived, server-set cookie bound to the target path
 * (NOT in the URL), so a crafted link can never make the site display attacker-chosen text.
 */
export async function setFlash(path: string, kind: "ok" | "error", msg: string): Promise<void> {
  (await cookies()).set(FLASH_COOKIE, encodeURIComponent(JSON.stringify({ path, kind, msg: msg.slice(0, 300) })), {
    httpOnly: true, secure: PROD, sameSite: "lax", path: "/", maxAge: 10,
  });
}

/** Run an action, flash the result, redirect back to `path`. */
export async function runAndRedirect(path: string, fn: () => Promise<string | void>): Promise<never> {
  try {
    const ok = await fn();
    if (ok) await setFlash(path, "ok", ok);
  } catch (e) {
    if ((e as { digest?: string }).digest?.startsWith("NEXT_REDIRECT")) throw e;
    await setFlash(path, "error", message(e));
  }
  redirect(path);
}
