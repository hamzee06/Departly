import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { z } from "zod";
import { SYSTEM_USER_ID, writeAudit } from "../audit/audit";
import { requireFeature } from "../entitlements/entitlements";
import { AppError } from "../errors";
import { assertCan, type Role } from "../rbac/permissions";
import { withTenant, type TenantContext } from "../tenancy/withTenant";
import { decryptSecret, encryptSecret } from "./crypto";
import { signPayload } from "./signing";
import { assertSafeWebhookUrl, guardedLookup } from "./urlGuard";

export const WEBHOOK_EVENTS = {
  "member.joined": "A person joined (accepted an invitation)",
  "member.updated": "A person's role or department changed",
  "member.suspended": "A person was suspended (licence released)",
  "member.reactivated": "A suspended person was reactivated",
  "member.removed": "A person was removed (or erased their account)",
} as const;
export type WebhookEvent = keyof typeof WEBHOOK_EVENTS;
export const EVENT_KEYS = Object.keys(WEBHOOK_EVENTS) as WebhookEvent[];

export const MAX_ENDPOINTS = 5;
export const MAX_ATTEMPTS = 6;
export const DISABLE_AFTER_FAILURES = 15;
/** ...and only after the endpoint has been failing continuously for this long (a brief outage must not lose events). */
export const DISABLE_MIN_WINDOW_HOURS = 6;
export const DELIVERY_RETENTION_DAYS = 30;

const orgOf = (ctx: TenantContext) => { if (!ctx.organisationId) throw new AppError("No organisation context", 400); return ctx.organisationId; };
const newSecret = () => "whsec_" + randomBytes(24).toString("base64url");

const createSchema = z.object({
  url: z.string().trim().min(1, "Enter the URL that should receive events.").max(500),
  description: z.string().trim().max(120).optional().default(""),
  events: z.array(z.enum(EVENT_KEYS as [WebhookEvent, ...WebhookEvent[]])).min(1, "Choose at least one event."),
});

export interface EndpointRow {
  id: string; url: string; description: string; events: WebhookEvent[]; active: boolean;
  consecutiveFailures: number; disabledReason: string | null; createdAt: Date;
}

export async function createEndpoint(ctx: TenantContext, role: Role, input: unknown): Promise<{ id: string; secret: string }> {
  assertCan(role, "org:integrations.manage");
  const org = orgOf(ctx);
  const p = createSchema.safeParse(input);
  if (!p.success) throw new AppError(p.error.issues[0]?.message ?? "Invalid input", 400);
  const url = assertSafeWebhookUrl(p.data.url).toString();
  const secret = newSecret();
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, "hr_integrations", "HR integrations and webhooks");
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 15))", [org]);
    if (((await tx.query("SELECT count(*)::int n FROM webhook_endpoints")).rows[0].n as number) >= MAX_ENDPOINTS) throw new AppError(`You can have at most ${MAX_ENDPOINTS} webhook endpoints.`, 409);
    try {
      const r = await tx.query(
        "INSERT INTO webhook_endpoints (organisation_id, url, description, secret_enc, events, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
        [org, url, p.data.description, encryptSecret(secret), p.data.events, ctx.userId]);
      await writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action: "webhook.created", targetType: "webhook", targetId: r.rows[0].id, metadata: { events: p.data.events } });
      return { id: r.rows[0].id as string, secret };
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new AppError("That URL is already registered.", 409);
      throw e;
    }
  });
}

export async function listEndpoints(ctx: TenantContext, role: Role): Promise<EndpointRow[]> {
  assertCan(role, "org:integrations.manage");
  orgOf(ctx);
  return withTenant(ctx, async (tx) => (await tx.query(
    "SELECT id, url, description, events, active, consecutive_failures, disabled_reason, created_at FROM webhook_endpoints ORDER BY created_at",
  )).rows.map((x) => ({ id: x.id, url: x.url, description: x.description, events: x.events, active: x.active, consecutiveFailures: x.consecutive_failures, disabledReason: x.disabled_reason, createdAt: x.created_at })));
}

export async function setEndpointActive(ctx: TenantContext, role: Role, id: string, active: boolean): Promise<void> {
  assertCan(role, "org:integrations.manage");
  const org = orgOf(ctx);
  await withTenant(ctx, async (tx) => {
    if (active) await requireFeature(tx, "hr_integrations", "HR integrations and webhooks");
    const r = await tx.query("UPDATE webhook_endpoints SET active = $2, consecutive_failures = CASE WHEN $2 THEN 0 ELSE consecutive_failures END, failing_since = CASE WHEN $2 THEN NULL ELSE failing_since END, disabled_reason = CASE WHEN $2 THEN NULL ELSE 'disabled_by_admin' END WHERE id = $1", [id, active]);
    if (!r.rowCount) throw new AppError("Webhook not found.", 404);
    await writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action: active ? "webhook.enabled" : "webhook.disabled", targetType: "webhook", targetId: id });
  });
}

export async function rotateEndpointSecret(ctx: TenantContext, role: Role, id: string): Promise<{ secret: string }> {
  assertCan(role, "org:integrations.manage");
  const org = orgOf(ctx);
  const secret = newSecret();
  await withTenant(ctx, async (tx) => {
    const r = await tx.query("UPDATE webhook_endpoints SET secret_enc = $2 WHERE id = $1", [id, encryptSecret(secret)]);
    if (!r.rowCount) throw new AppError("Webhook not found.", 404);
    await writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action: "webhook.secret_rotated", targetType: "webhook", targetId: id });
  });
  return { secret };
}

export async function deleteEndpoint(ctx: TenantContext, role: Role, id: string): Promise<void> {
  assertCan(role, "org:integrations.manage");
  const org = orgOf(ctx);
  await withTenant(ctx, async (tx) => {
    const r = await tx.query("DELETE FROM webhook_endpoints WHERE id = $1", [id]);
    if (!r.rowCount) throw new AppError("Webhook not found.", 404);
    await writeAudit(tx, { organisationId: org, actorUserId: ctx.userId, action: "webhook.deleted", targetType: "webhook", targetId: id });
  });
}

/** Queues a `webhook.test` event so the owner can check their receiver and signature verification. Delivered by the worker. */
export async function queueTestEvent(ctx: TenantContext, role: Role, id: string, now: Date = new Date()): Promise<void> {
  assertCan(role, "org:integrations.manage");
  const org = orgOf(ctx);
  await withTenant(ctx, async (tx) => {
    const e = await tx.query("SELECT id FROM webhook_endpoints WHERE id = $1", [id]);
    if (!e.rows[0]) throw new AppError("Webhook not found.", 404);
    const ev = randomUUID();
    await tx.query(
      "INSERT INTO webhook_deliveries (organisation_id, endpoint_id, event_id, event_type, payload) VALUES ($1,$2,$3,'webhook.test',$4)",
      [org, id, ev, JSON.stringify({ id: ev, type: "webhook.test", createdAt: now.toISOString(), organisationId: org, data: { message: "This is a test event from LeaveBy." } })]);
  });
}

export interface DeliveryRow { id: string; endpointId: string; eventType: string; status: string; attempts: number; lastStatus: number | null; lastError: string | null; createdAt: Date; deliveredAt: Date | null }

export async function listRecentDeliveries(ctx: TenantContext, role: Role, limit = 30): Promise<DeliveryRow[]> {
  assertCan(role, "org:integrations.manage");
  orgOf(ctx);
  return withTenant(ctx, async (tx) => (await tx.query(
    "SELECT id, endpoint_id, event_type, status, attempts, last_status, last_error, created_at, delivered_at FROM webhook_deliveries ORDER BY created_at DESC LIMIT $1", [Math.min(limit, 100)],
  )).rows.map((x) => ({ id: x.id, endpointId: x.endpoint_id, eventType: x.event_type, status: x.status, attempts: x.attempts, lastStatus: x.last_status, lastError: x.last_error, createdAt: x.created_at, deliveredAt: x.delivered_at })));
}

// ---------------------------------------------------------------------------------------------------------------
// Delivery worker
// ---------------------------------------------------------------------------------------------------------------
export interface HttpResult { status: number }
export type PostFn = (url: string, headers: Record<string, string>, body: string) => Promise<HttpResult>;

/** Real HTTP POST: SSRF-guarded socket lookup, short timeout, NO redirects, response body discarded. */
export const postJson: PostFn = (rawUrl, headers, body) => new Promise((resolve, reject) => {
  const u = assertSafeWebhookUrl(rawUrl);
  const mod = u.protocol === "https:" ? https : http;
  const req = mod.request(u, { method: "POST", headers: { ...headers, "Content-Length": Buffer.byteLength(body).toString() }, timeout: 8000, lookup: guardedLookup as never }, (res) => {
    res.resume();
    res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
  });
  req.on("timeout", () => req.destroy(new Error("timeout")));
  req.on("error", reject);
  req.end(body);
});

const sys: TenantContext = { userId: SYSTEM_USER_ID, organisationId: null, orgRole: "system" };

export async function deliverWebhooks(now: Date = new Date(), opts: { limit?: number; post?: PostFn } = {}): Promise<{ claimed: number; sent: number; failed: number }> {
  const post = opts.post ?? postJson;
  const due = await withTenant(sys, async (tx) => (await tx.query("SELECT * FROM webhook_claim_due($1,$2)", [opts.limit ?? 50, now])).rows as {
    delivery_id: string; event_id: string; event_type: string; payload: unknown; attempts: number; url: string; secret_enc: string; organisation_id: string }[]);
  let sent = 0, failed = 0;
  for (const d of due) {
    let ok = false, status: number | null = null, error: string | null = null;
    try {
      const body = JSON.stringify(d.payload);
      const ts = Math.floor(now.getTime() / 1000);
      const res = await post(d.url, {
        "Content-Type": "application/json", "User-Agent": "LeaveBy-Webhooks/1",
        "LeaveBy-Signature": signPayload(decryptSecret(d.secret_enc), body, ts),
        "LeaveBy-Event-Id": d.event_id, "LeaveBy-Event-Type": d.event_type, "LeaveBy-Delivery-Attempt": String(d.attempts),
      }, body);
      status = res.status; ok = status >= 200 && status < 300;
      if (!ok) error = `HTTP ${status}`;
    } catch (e) {
      error = (e as Error).message === "blocked_address" ? "blocked_address" : ((e as Error).message || "error").slice(0, 100);
    }
    await withTenant(sys, (tx) => tx.query("SELECT webhook_record_result($1,$2,$3,$4,$5,$6,$7,make_interval(hours => $8::int))", [d.delivery_id, ok, status, error, now, MAX_ATTEMPTS, DISABLE_AFTER_FAILURES, DISABLE_MIN_WINDOW_HOURS]));
    ok ? sent++ : failed++;
  }
  return { claimed: due.length, sent, failed };
}

export async function purgeOldDeliveries(now: Date = new Date()): Promise<number> {
  return withTenant(sys, async (tx) => (await tx.query("SELECT webhook_purge($1) AS n", [new Date(now.getTime() - DELIVERY_RETENTION_DAYS * 86_400_000)])).rows[0].n as number);
}
