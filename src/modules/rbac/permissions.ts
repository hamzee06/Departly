// Pure authorization matrix. This is a server-side gate; Postgres RLS is the backstop.
// NOTE: there is intentionally NO permission that lets company_admin or super_admin read an employee's
// commute profile, routes, history or routine. Such data is reachable only by its owner.

export type Role = "super_admin" | "company_admin" | "employee" | "individual";

const PERSONAL = [
  "me:commute.manage", "me:routine.manage", "me:notifications.manage",
  "me:profile.manage", "me:reports.view", "me:privacy.manage",
] as const;

const PLATFORM = [
  "platform:dashboard", "platform:companies.manage", "platform:plans.manage", "platform:billing.view",
  "platform:system.view", "platform:audit.view", "platform:company.suspend",
] as const;

const COMPANY = [
  "org:dashboard", "org:profile.manage", "org:employees.manage", "org:invitations.send", "org:invitations.bulk",
  "org:licences.manage", "org:billing.manage", "org:offices.manage", "org:departments.manage",
  "org:alerts.send", "org:reports.aggregate", "org:audit.view", "org:integrations.manage",
] as const;

export type Permission = (typeof PERSONAL)[number] | (typeof PLATFORM)[number] | (typeof COMPANY)[number];

export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  super_admin: new Set<Permission>([...PLATFORM, ...PERSONAL]),
  company_admin: new Set<Permission>([...COMPANY, ...PERSONAL]),
  employee: new Set<Permission>(PERSONAL),
  individual: new Set<Permission>(PERSONAL),
};

export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export class ForbiddenError extends Error {
  readonly status = 403;
  constructor(message = "Forbidden") {
    super(message);
  }
}

export function assertCan(role: Role, permission: Permission): void {
  if (!can(role, permission)) throw new ForbiddenError(`Role ${role} lacks ${permission}`);
}
