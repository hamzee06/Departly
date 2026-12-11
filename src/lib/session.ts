import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { resolveSession } from "@/modules/auth/auth";
import { assertCan, type Permission, type Role } from "@/modules/rbac/permissions";
import { resolveTenant, withTenant, type TenantContext } from "@/modules/tenancy/withTenant";

const PROD = process.env.NODE_ENV === "production";
// __Host- prefix (Secure, Path=/, no Domain) in production; plain name on http://localhost in dev.
export const SESSION_COOKIE = PROD ? "__Host-lb_session" : "lb_session";

export async function setSessionCookie(token: string, expires: Date) {
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: PROD,
    sameSite: "lax",
    path: "/",
    expires,
  });
}
export async function clearSessionCookie() {
  (await cookies()).delete(SESSION_COOKIE);
}
export async function getSessionToken() {
  return (await cookies()).get(SESSION_COOKIE)?.value;
}

export interface Membership {
  organisationId: string;
  organisationName: string;
  role: "company_admin" | "employee";
}
export interface CurrentUser {
  userId: string;
  email: string;
  fullName: string;
  platformRole: "super_admin" | null;
  memberships: Membership[];
}

/** Cached per request. Reads only the caller's own rows (RLS-enforced). */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  const token = await getSessionToken();
  if (!token) return null;
  const s = await resolveSession(token);
  if (!s) return null;
  return withTenant({ userId: s.userId, organisationId: null }, async (tx) => {
    const u = await tx.query("SELECT id, email, full_name, platform_role FROM users WHERE id = $1", [s.userId]);
    if (!u.rows[0]) return null;
    const m = await tx.query(
      `SELECT m.organisation_id, o.name, m.role FROM memberships m
       JOIN organisations o ON o.id = m.organisation_id
       WHERE m.user_id = $1 AND m.status = 'active' AND o.status = 'active' ORDER BY o.name`,
      [s.userId],
    );
    return {
      userId: u.rows[0].id,
      email: u.rows[0].email,
      fullName: u.rows[0].full_name,
      platformRole: u.rows[0].platform_role,
      memberships: m.rows.map((r) => ({ organisationId: r.organisation_id, organisationName: r.name, role: r.role })),
    };
  });
});

export async function requireUser(): Promise<CurrentUser> {
  const u = await getCurrentUser();
  if (!u) redirect("/login");
  return u;
}

/** 404 (not 403) for non-super-admins so the admin area's existence is not advertised. */
export async function requireSuperAdmin(): Promise<CurrentUser> {
  const u = await requireUser();
  if (u.platformRole !== "super_admin") notFound();
  return u;
}

/**
 * Company-admin gate. The organisation comes from the user's own verified memberships, then is
 * re-verified in the database via resolveTenant — it is never trusted from the client.
 */
export async function requireCompanyAdmin(permission: Permission = "org:dashboard") {
  const u = await requireUser();
  const adminMembership = u.memberships.find((m) => m.role === "company_admin");
  if (!adminMembership) notFound();
  const { ctx, membership } = await resolveTenant(u.userId, adminMembership.organisationId);
  assertCan(membership.role as Role, permission);
  return { user: u, ctx: ctx as TenantContext & { organisationId: string }, organisationName: adminMembership.organisationName, role: membership.role as Role };
}

/** Where a signed-in user should land. */
export function homeFor(u: CurrentUser): string {
  if (u.platformRole === "super_admin") return "/admin";
  if (u.memberships.some((m) => m.role === "company_admin")) return "/company";
  return "/app";
}

/** Only same-site relative paths are allowed as post-login redirects (prevents open redirects). */
export function safeNext(next: unknown): string | null {
  return typeof next === "string" && /^\/(?![/\\])/.test(next) ? next : null;
}
