import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { AppError } from "../errors";

/**
 * SSRF protection for customer-supplied webhook URLs. Two layers:
 *  1. assertSafeWebhookUrl: syntax checks when the URL is saved (https only, no credentials, no obvious internal names).
 *  2. guardedLookup: used as the socket `lookup` at DELIVERY time, so the address that is actually connected to is the
 *     one that was validated (defeats DNS rebinding). Redirects are never followed.
 * WEBHOOK_ALLOW_PRIVATE=1 relaxes both for LOCAL TESTING ONLY and is ignored in production.
 */
export const allowPrivate = () => process.env.WEBHOOK_ALLOW_PRIVATE === "1" && process.env.NODE_ENV !== "production";

/** True for addresses that must never be contacted: loopback, private, link-local (incl. cloud metadata), CGNAT, multicast, reserved, ULA. */
export function isBlockedAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isBlockedAddress(mapped[1]!);
    return s === "::" || s === "::1" || s.startsWith("fe8") || s.startsWith("fe9") || s.startsWith("fea") || s.startsWith("feb") || s.startsWith("fc") || s.startsWith("fd") || s.startsWith("ff") || s.startsWith("64:ff9b");
  }
  return true; // not an IP at all: caller handles hostnames separately
}

export function assertSafeWebhookUrl(input: string): URL {
  let u: URL;
  try { u = new URL(input); } catch { throw new AppError("That is not a valid URL.", 400); }
  const loose = allowPrivate();
  if (u.protocol !== "https:" && !(loose && u.protocol === "http:")) throw new AppError("Webhook URLs must use https.", 400);
  if (u.username || u.password) throw new AppError("Webhook URLs must not contain a username or password.", 400);
  if (u.hash) throw new AppError("Webhook URLs must not contain a fragment.", 400);
  if (input.length > 500) throw new AppError("That URL is too long.", 400);
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!loose) {
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host === "metadata.google.internal" || !host.includes(".") && isIP(host) === 0) {
      throw new AppError("That address is not allowed for webhooks.", 400);
    }
    if (isIP(host) && isBlockedAddress(host)) throw new AppError("That address is not allowed for webhooks.", 400);
  }
  return u;
}

/** Drop-in for net's `lookup` option: resolves, then refuses to connect to any blocked address. */
export function guardedLookup(hostname: string, options: unknown, cb: (err: Error | null, address?: string | { address: string; family: number }[], family?: number) => void): void {
  const opts = (typeof options === "object" && options ? options : {}) as { all?: boolean };
  dnsLookup(hostname, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length) return cb(new Error("no address"));
    if (!allowPrivate() && addrs.some((a) => isBlockedAddress(a.address))) return cb(new Error("blocked_address"));
    if (opts.all) return cb(null, addrs);
    cb(null, addrs[0]!.address, addrs[0]!.family);
  });
}
