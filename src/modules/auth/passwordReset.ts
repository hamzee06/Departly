import { hash } from "@node-rs/argon2";
import { z } from "zod";
import { getAppPool } from "../../db/pool";
import { newToken, registerSchema, sha256, AuthError } from "./auth";

const RESET_TTL_MS = 1000 * 60 * 60; // 1 hour
const ARGON = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

/**
 * Returns the raw token ONLY to the caller that must email it (or null if no such account).
 * The HTTP layer must respond identically whether or not a token was produced.
 */
export async function requestPasswordReset(emailInput: unknown): Promise<{ token: string } | null> {
  const email = z.string().trim().toLowerCase().email().parse(emailInput);
  const token = newToken();
  const r = await getAppPool().query("SELECT auth_create_reset_token($1,$2,$3) AS ok", [
    email,
    sha256(token),
    new Date(Date.now() + RESET_TTL_MS),
  ]);
  return r.rows[0].ok ? { token } : null;
}

export async function resetPassword(token: string, newPassword: unknown): Promise<void> {
  const password = registerSchema.shape.password.parse(newPassword);
  const r = await getAppPool().query("SELECT auth_consume_reset_token($1,$2) AS ok", [
    sha256(token),
    await hash(password, ARGON),
  ]);
  if (!r.rows[0].ok) throw new AuthError("Reset link is invalid or has expired", 400);
}
