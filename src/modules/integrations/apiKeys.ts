import { randomBytes } from "node:crypto";
import { z } from "zod";
import { sha256 } from "../auth/auth";
import { writeAudit, SYSTEM_USER_ID } from "../audit/audit";
import { requireFeature } from "../entitlements/entitlements";
import { AppError } from "../errors";
import { assertCan, type Role } from "../rbac/permissions";
import { withTenant, type TenantContext } from "../tenancy/withTenant";

export const API_SCOPES = {
  "roster:read": "Read the employee list (name, email, role, status, department)",
  "roster:write": "Send invitations to new employees",
  "reports:read": "Read the aggregate commute report (small groups hidden)",
} as const;
export type ApiScope = keyof typeof API_SCOPES;
export const SCOPE_KEYS = Object.keys(API_SCOPES) as ApiScope[];

export const MAX_ACTIVE_KEYS = 10;
const KEY_PREFIX = "lbk_";

const createSchema = z.object({
  name: z.string().trim().min(1, "Give the key a name.").max(80),
  scopes: z.array(z.enum(SCOPE_KEYS as [ApiScope, ...ApiScope[]])).min(1, "Choose at least one permission."),
  expiresInDays: z.number().int().min(1).max(730).nullable().optional(),
});

export interface ApiKeyRow {
  id: string; name: string; prefix: string; scopes: ApiScope[];
  createdAt: Date; expiresAt: Date | null; revokedAt: Date | null; lastUsedAt: Date | null;
}

const orgOf = (ctx: TenantContext) => { if (!ctx.organisationId) throw new AppError("No organisation context", 400); return ctx.organisationId; };

/** The full key is returned ONCE here and never stored; only its SHA-256 hash is. */
export async function createApiKey(ctx: TenantContext, role: Role, input: unknown, now: Date = new Date()): Promise<{ id: string; key: string }> {
  assertCan(role, "org:integrations.manage");
  const org = orgOf(ctx);
  const p = createSchema.safeParse(input);
  if (!p.success) throw new AppError(p.error.issues[0]?.message ?? "Invalid input", 400);
  const key = KEY_PREFIX + randomBytes(32).toString("base64url");
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, "hr_integrations", "HR integrations and the API");
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 14))", [org]);
    const n = (await tx.query("SELECT count(*)::int n FROM api_keys WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $1)", [now])).rows[0].n as number;
    if (n >= MAX_ACTIVE_KEYS) throw new AppError(`You can have at most ${MAX_ACTIVE_KEYS} active API keys. Revoke one first.`, 409);
    const expires = p.data.expiresInDays ? new Date(now.getTime() + p.data.expiresInDays * 86_400_000) : null;
    const r = await tx.query(
      "INSERT INTO api_keys (organisation_id, name, key_prefix, key_hash, scopes, created_by, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
      [org, p.data.name, key.slice(0, 8), sha256(key), p.data.scopes, ctx.userId, expires],
    );
    await writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action: "api_key.created", targetType: "api_key", targetId: r.rows[0].id, metadata: { scopes: p.data.scopes } });
    return { id: r.rows[0].id as string, key };
  });
}

export async function listApiKeys(ctx: TenantContext, role: Role): Promise<ApiKeyRow[]> {
  assertCan(role, "org:integrations.manage");
  orgOf(ctx);
  return withTenant(ctx, async (tx) => (await tx.query(
    "SELECT id, name, key_prefix, scopes, created_at, expires_at, revoked_at, last_used_at FROM api_keys ORDER BY created_at DESC",
  )).rows.map((x) => ({ id: x.id, name: x.name, prefix: x.key_prefix, scopes: x.scopes, createdAt: x.created_at, expiresAt: x.expires_at, revokedAt: x.revoked_at, lastUsedAt: x.last_used_at })));
}

export async function revokeApiKey(ctx: TenantContext, role: Role, id: string): Promise<void> {
  assertCan(role, "org:integrations.manage");
  const org = orgOf(ctx);
  await withTenant(ctx, async (tx) => {
    const r = await tx.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [id]);
    if (!r.rowCount) throw new AppError("API key not found.", 404);
    await writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action: "api_key.revoked", targetType: "api_key", targetId: id });
  });
}

export interface ApiPrincipal {
  keyId: string;
  /** Acts with exactly the rights of the company administrator who created the key (and only while they remain one). */
  ctx: TenantContext & { organisationId: string };
  role: "company_admin";
  scopes: ReadonlySet<ApiScope>;
}

/** Resolves a presented key to a principal, or null. Never reveals WHY it failed. */
export async function authenticateApiKey(presented: string | null | undefined, now: Date = new Date()): Promise<ApiPrincipal | null> {
  if (!presented || !presented.startsWith(KEY_PREFIX) || presented.length < 20 || presented.length > 100) return null;
  const row = await withTenant({ userId: SYSTEM_USER_ID, organisationId: null, orgRole: "system" }, async (tx) =>
    (await tx.query("SELECT * FROM api_key_authenticate($1,$2)", [sha256(presented), now])).rows[0] as { key_id: string; organisation_id: string; created_by: string; scopes: ApiScope[] } | undefined);
  if (!row) return null;
  return { keyId: row.key_id, ctx: { userId: row.created_by, organisationId: row.organisation_id, orgRole: "company_admin" }, role: "company_admin", scopes: new Set(row.scopes) };
}

export function bearerFrom(header: string | null): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  return m ? m[1]! : null;
}
