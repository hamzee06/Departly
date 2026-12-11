import "server-only";
import { authenticateApiKey, bearerFrom, type ApiPrincipal, type ApiScope } from "@/modules/integrations/apiKeys";
import { getEntitlements } from "@/modules/entitlements/entitlements";
import { AppError } from "@/modules/errors";
import { withTenant } from "@/modules/tenancy/withTenant";
import { limitByIp, limitByKey, RateLimitError } from "@/lib/rateLimit";
import { ForbiddenError } from "@/modules/rbac/permissions";

const HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...extra } });
}
export const apiError = (status: number, code: string, message: string, extra: Record<string, string> = {}) => json({ error: { code, message } }, status, extra);

/**
 * Authenticates a Bearer API key, throttles per IP (bad keys) and per key, checks the scope, and re-checks on EVERY
 * request that the plan still includes integrations and the subscription is not blocked. Errors never reveal whether
 * a key exists. Cross-site browser requests carry no ambient credentials here (Bearer only, no cookies).
 */
export async function handleApi(req: Request, scope: ApiScope, fn: (p: ApiPrincipal) => Promise<Response>): Promise<Response> {
  try {
    await limitByIp("api-auth", 120, 60_000);
    const principal = await authenticateApiKey(bearerFrom(req.headers.get("authorization")));
    if (!principal) return apiError(401, "unauthorized", "Missing, invalid, expired or revoked API key.", { "WWW-Authenticate": 'Bearer realm="leaveby"' });
    await limitByKey("api-key", principal.keyId, 120, 60_000);
    if (!principal.scopes.has(scope)) return apiError(403, "forbidden", `This API key does not have the ${scope} permission.`);
    const ent = await withTenant(principal.ctx, (tx) => getEntitlements(tx));
    if (!ent || !ent.features.hr_integrations) return apiError(402, "plan_required", "The API is not included in this organisation's plan.");
    if (ent.access.level === "blocked") return apiError(402, "subscription_blocked", "The subscription is suspended.");
    return await fn(principal);
  } catch (e) {
    if (e instanceof RateLimitError) return apiError(429, "rate_limited", "Too many requests. Slow down and retry.", { "Retry-After": "30" });
    if (e instanceof ForbiddenError) return apiError(403, "forbidden", "Not permitted.");
    if (e instanceof AppError) return apiError(e.status, e.status === 402 ? "plan_required" : "bad_request", e.message);
    console.error("api error", (e as Error).message);
    return apiError(500, "internal", "Something went wrong.");
  }
}

export async function readJson(req: Request, maxBytes = 512 * 1024): Promise<unknown> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new AppError("Request body too large.", 413);   // refuse before reading it
  const text = await req.text();
  if (text.length > maxBytes) throw new AppError("Request body too large.", 413);
  try { return JSON.parse(text); } catch { throw new AppError("Body must be valid JSON.", 400); }
}
