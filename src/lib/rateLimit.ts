import "server-only";
import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { getAppPool } from "../db/pool";

/**
 * Fixed-window limiter shared by every app instance: the counter lives in Postgres (`rate_limit_hit`, atomic upsert), keys
 * are SHA-256 hashed so no email/IP is stored. If the database cannot be reached the limiter falls back to a per-process
 * counter (stricter than nothing, never fail-open) and says so in the log.
 */
const fallback = new Map<string, { count: number; resetAt: number }>();

export class RateLimitError extends Error {
  readonly status = 429;
  constructor() {
    super("Too many attempts. Please wait a few minutes and try again.");
  }
}

function memoryHit(key: string, windowMs: number): number {
  const now = Date.now();
  const e = fallback.get(key);
  if (!e || e.resetAt <= now) {
    fallback.set(key, { count: 1, resetAt: now + windowMs });
    if (fallback.size > 10_000) for (const [k, v] of fallback) if (v.resetAt <= now) fallback.delete(k);
    return 1;
  }
  return ++e.count;
}

let warnedAt = 0;
export async function checkLimit(key: string, max: number, windowMs: number): Promise<void> {
  let count: number;
  try {
    const r = await getAppPool().query("SELECT rate_limit_hit($1,$2,$3) AS c", [createHash("sha256").update(key).digest("hex"), windowMs, new Date()]);
    count = r.rows[0].c as number;
  } catch (e) {
    if (Date.now() - warnedAt > 60_000) { warnedAt = Date.now(); console.error(JSON.stringify({ level: "warn", msg: "rate limiter database unavailable; using per-process fallback", err: (e as Error).message })); }
    count = memoryHit(key, windowMs);
  }
  if (count > max) throw new RateLimitError();
}

/** Client IP. Only trust x-forwarded-for when running behind a proxy you control (TRUST_PROXY=1). */
export async function clientIp(): Promise<string> {
  const h = await headers();
  if (process.env.TRUST_PROXY === "1") return h.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  return "direct";
}

/** IP-based limits can be scaled up (1-100) for test environments where many users share one IP. Per-account limits never scale. */
const ipScale = () => Math.min(Math.max(Number(process.env.RATE_LIMIT_IP_SCALE ?? 1) || 1, 1), 100);

export async function limitByIp(action: string, max: number, windowMs: number) {
  await checkLimit(`${action}:ip:${await clientIp()}`, max * ipScale(), windowMs);
}
export async function limitByKey(action: string, key: string, max: number, windowMs: number) {
  await checkLimit(`${action}:key:${key.toLowerCase()}`, max, windowMs);
}
