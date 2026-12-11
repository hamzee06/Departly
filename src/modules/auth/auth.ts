import { createHash, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { z } from "zod";
import { getAppPool } from "../../db/pool";

// Argon2id (library default variant) with explicit OWASP-aligned cost parameters.
const ARGON = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;
export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14;

export const registerSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(12, "Password must be at least 12 characters").max(128),
  fullName: z.string().trim().min(1).max(120),
});
export const loginSchema = z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(1).max(128) });

export class AuthError extends Error {
  readonly status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.status = status;
  }
}

/** Password hashing helpers shared with account management (same Argon2id parameters everywhere). */
export const hashPassword = (password: string): Promise<string> => hash(password, ARGON);
export const verifyPassword = (hashed: string, password: string): Promise<boolean> => verify(hashed, password).catch(() => false);

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const newToken = () => randomBytes(32).toString("base64url");

let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= hash("not-a-real-password", ARGON));

export async function registerUser(input: unknown): Promise<{ userId: string }> {
  const { email, password, fullName } = registerSchema.parse(input);
  const passwordHash = await hash(password, ARGON);
  try {
    const r = await getAppPool().query("SELECT auth_create_user($1,$2,$3) AS id", [email, passwordHash, fullName]);
    return { userId: r.rows[0].id as string };
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw new AuthError("An account with this email already exists", 409);
    throw e;
  }
}

/** Returns a session token (raw, to be set in an HttpOnly cookie) — only its hash is stored. */
export async function login(input: unknown): Promise<{ userId: string; token: string; expiresAt: Date }> {
  const { email, password } = loginSchema.parse(input);
  const pool = getAppPool();
  const row = (await pool.query("SELECT * FROM auth_find_user_by_email($1)", [email])).rows[0] as
    | { id: string; password_hash: string; status: string }
    | undefined;
  // Always run one verification so unknown emails and wrong passwords take comparable time.
  const ok = await verify(row?.password_hash ?? (await getDummyHash()), password);
  if (!row || !ok || row.status !== "active") throw new AuthError("Invalid email or password");
  const token = newToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await pool.query("SELECT auth_create_session($1,$2,$3)", [row.id, sha256(token), expiresAt]);
  return { userId: row.id, token, expiresAt };
}

export async function resolveSession(token: string): Promise<{ userId: string } | null> {
  const r = await getAppPool().query("SELECT * FROM auth_resolve_session($1)", [sha256(token)]);
  return r.rows[0] ? { userId: r.rows[0].user_id as string } : null;
}

export async function logout(token: string): Promise<void> {
  await getAppPool().query("SELECT auth_delete_session($1)", [sha256(token)]);
}
