/**
 * Structured (JSON-per-line) logging with redaction, plus an optional error sink.
 * No third-party monitoring service is connected: set ERROR_WEBHOOK_URL (https) to POST a small JSON document for each
 * new error (deduplicated for 60 s) to whatever you run (Slack-compatible relay, Sentry-style collector, your own endpoint).
 * Never log request bodies, cookies, tokens, passwords, addresses or commute data.
 */
const REDACT = /pass(word)?|token|secret|authorization|cookie|api[-_]?key|hash|address|postcode|session/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[depth]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 40).map(([k, v]) => [k, REDACT.test(k) ? "[redacted]" : redact(v, depth + 1)]));
  }
  if (typeof value === "string") return value.length > 300 ? value.slice(0, 300) + "…" : value;
  return value;
}

export function log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...(redact(fields) as object) });
  (level === "error" ? console.error : console.log)(line);
}

const seen = new Map<string, number>();

export interface ErrorContext { where: string; path?: string }

/** Logs an error and (optionally) forwards it. Never throws. Strips query strings from paths. */
export async function reportError(err: unknown, ctx: ErrorContext, now = Date.now()): Promise<void> {
  try {
    const e = err instanceof Error ? err : new Error(String(err));
    const path = ctx.path?.split("?")[0];
    log("error", e.message.slice(0, 300), { where: ctx.where, path, name: e.name, stack: e.stack?.split("\n").slice(0, 6).join(" | ") });
    const url = process.env.ERROR_WEBHOOK_URL;
    if (!url || !url.startsWith("https://")) return;
    const key = `${ctx.where}:${e.message}`;
    if ((seen.get(key) ?? 0) > now - 60_000) return;
    seen.set(key, now);
    if (seen.size > 500) for (const [k, t] of seen) if (t < now - 60_000) seen.delete(k);
    await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(4000), redirect: "error",
      body: JSON.stringify({ app: "leaveby", env: process.env.NODE_ENV, where: ctx.where, path, message: e.message.slice(0, 300), stack: e.stack?.split("\n").slice(0, 8).join("\n"), at: new Date(now).toISOString() }),
    });
  } catch { /* monitoring must never break the app */ }
}
