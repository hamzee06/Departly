import http from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformOverview, platformOverviewCsv } from "../../src/modules/admin/platform";
import { registerUser } from "../../src/modules/auth/auth";
import { closeAppPool, getAppPool } from "../../src/db/pool";
import { acceptInvitation, createInvitation } from "../../src/modules/employees/invitations";
import { reactivateMember, removeMember, setMemberRole, suspendMember } from "../../src/modules/employees/members";
import { authenticateApiKey, createApiKey, listApiKeys, MAX_ACTIVE_KEYS, revokeApiKey } from "../../src/modules/integrations/apiKeys";
import { inviteFromApi, listRosterPage, rosterDiff } from "../../src/modules/integrations/hr";
import { verifySignature } from "../../src/modules/integrations/signing";
import { guardedLookup } from "../../src/modules/integrations/urlGuard";
import {
  createEndpoint, deleteEndpoint, deliverWebhooks, DISABLE_AFTER_FAILURES, listEndpoints, listRecentDeliveries, MAX_ATTEMPTS, MAX_ENDPOINTS,
  postJson, purgeOldDeliveries, queueTestEvent, rotateEndpointSecret, setEndpointActive, type PostFn,
} from "../../src/modules/integrations/webhooks";
import { decryptSecret } from "../../src/modules/integrations/crypto";
import { deleteMyAccount } from "../../src/modules/privacy/account";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import { resolveTenant, withTenant, type TenantContext } from "../../src/modules/tenancy/withTenant";

const run = Date.now();
const PW = "correct horse battery staple";
let owner: pg.Client;
let SA: string;

interface Org { id: string; admin: string; ctx: TenantContext }
async function makeOrg(tag: string, planKey: string): Promise<Org> {
  const admin = (await registerUser({ email: `in-${tag}-admin-${run}@example.test`, password: PW, fullName: `Admin ${tag}` })).userId;
  const { organisationId } = await registerCompany(admin, { name: `${tag} Co ${run}`, planKey, licenceLimit: 50 });
  return { id: organisationId, admin, ctx: (await resolveTenant(admin, organisationId)).ctx };
}
async function join(o: Org, tag: string) {
  const email = `in-${tag}-${run}@example.test`;
  const userId = (await registerUser({ email, password: PW, fullName: `Person ${tag}` })).userId;
  await acceptInvitation(userId, (await createInvitation(o.ctx, "company_admin", { email })).token);
  const membershipId = (await owner.query("SELECT id FROM memberships WHERE user_id=$1 AND organisation_id=$2", [userId, o.id])).rows[0].id as string;
  return { userId, email, membershipId };
}
const deliveries = async (org: string, type?: string) =>
  (await owner.query("SELECT * FROM webhook_deliveries WHERE organisation_id=$1 AND ($2::text IS NULL OR event_type=$2) ORDER BY created_at", [org, type ?? null])).rows;

let A: Org, B: Org, S: Org;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  SA = (await registerUser({ email: `in-sa-${run}@example.test`, password: PW, fullName: "SA" })).userId;
  await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [SA]);
  A = await makeOrg("a", "enterprise");
  B = await makeOrg("b", "enterprise");
  S = await makeOrg("s", "starter");
});
afterAll(async () => { await owner.end(); await closeAppPool(); });

describe("API keys", () => {
  it("shows the key once, stores only a hash, and the app role cannot read the hash", async () => {
    const { id, key } = await createApiKey(A.ctx, "company_admin", { name: "HR sync", scopes: ["roster:read"] });
    expect(key).toMatch(/^lbk_[A-Za-z0-9_-]{40,}$/);
    const row = (await owner.query("SELECT key_hash, key_prefix FROM api_keys WHERE id=$1", [id])).rows[0];
    expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(key.startsWith(row.key_prefix)).toBe(true);
    await expect(withTenant(A.ctx, (tx) => tx.query("SELECT key_hash FROM api_keys"))).rejects.toThrow(/permission denied/);
    expect(JSON.stringify(await listApiKeys(A.ctx, "company_admin"))).not.toContain(key);
    const p = await authenticateApiKey(key);
    expect(p).toMatchObject({ keyId: id, role: "company_admin" });
    expect(p!.ctx.organisationId).toBe(A.id);
    expect([...p!.scopes]).toEqual(["roster:read"]);
  });

  it("rejects unknown, malformed, revoked and expired keys", async () => {
    expect(await authenticateApiKey("lbk_" + "x".repeat(43))).toBeNull();
    for (const bad of [null, undefined, "", "lbk_", "nope", "lbk_" + "x".repeat(200)]) expect(await authenticateApiKey(bad)).toBeNull();
    const r = await createApiKey(A.ctx, "company_admin", { name: "to revoke", scopes: ["roster:read"] });
    expect(await authenticateApiKey(r.key)).not.toBeNull();
    await revokeApiKey(A.ctx, "company_admin", r.id);
    expect(await authenticateApiKey(r.key)).toBeNull();
    const e = await createApiKey(A.ctx, "company_admin", { name: "short life", scopes: ["roster:read"], expiresInDays: 1 });
    expect(await authenticateApiKey(e.key, new Date())).not.toBeNull();
    expect(await authenticateApiKey(e.key, new Date(Date.now() + 2 * 86_400_000))).toBeNull();
  });

  it("stops working when the organisation is suspended or its creator is no longer an active administrator", async () => {
    const o = await makeOrg("life", "enterprise");
    const second = await join(o, "life2");
    await setMemberRole(o.ctx, "company_admin", second.membershipId, "company_admin");
    const k = await createApiKey((await resolveTenant(second.userId, o.id)).ctx, "company_admin", { name: "k", scopes: ["roster:read"] });
    expect(await authenticateApiKey(k.key)).not.toBeNull();
    await owner.query("UPDATE organisations SET status='suspended' WHERE id=$1", [o.id]);
    expect(await authenticateApiKey(k.key)).toBeNull();
    await owner.query("UPDATE organisations SET status='active' WHERE id=$1", [o.id]);
    expect(await authenticateApiKey(k.key)).not.toBeNull();
    await owner.query("UPDATE memberships SET role='employee' WHERE id=$1", [second.membershipId]);
    expect(await authenticateApiKey(k.key)).toBeNull();
  });

  it("is limited to administrators of plans that include integrations, with input validation and a cap", async () => {
    await expect(createApiKey(A.ctx, "employee", { name: "x", scopes: ["roster:read"] })).rejects.toMatchObject({ status: 403 });
    await expect(createApiKey(S.ctx, "company_admin", { name: "x", scopes: ["roster:read"] })).rejects.toMatchObject({ status: 402 });
    await expect(createApiKey(A.ctx, "company_admin", { name: "", scopes: ["roster:read"] })).rejects.toMatchObject({ status: 400 });
    await expect(createApiKey(A.ctx, "company_admin", { name: "x", scopes: [] })).rejects.toMatchObject({ status: 400 });
    await expect(createApiKey(A.ctx, "company_admin", { name: "x", scopes: ["admin:everything"] })).rejects.toMatchObject({ status: 400 });
    const c = await makeOrg("cap", "enterprise");
    for (let i = 0; i < MAX_ACTIVE_KEYS; i++) await createApiKey(c.ctx, "company_admin", { name: `k${i}`, scopes: ["roster:read"] });
    await expect(createApiKey(c.ctx, "company_admin", { name: "one too many", scopes: ["roster:read"] })).rejects.toMatchObject({ status: 409 });
    const d = await makeOrg("race", "enterprise");
    const results = await Promise.allSettled(Array.from({ length: MAX_ACTIVE_KEYS + 5 }, (_, i) => createApiKey(d.ctx, "company_admin", { name: `r${i}`, scopes: ["roster:read"] })));
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(MAX_ACTIVE_KEYS);
  });

  it("never lets one organisation see or revoke another's keys; employees see none", async () => {
    const k = await createApiKey(A.ctx, "company_admin", { name: "A only", scopes: ["roster:read"] });
    expect((await listApiKeys(B.ctx, "company_admin")).map((x) => x.id)).not.toContain(k.id);
    await expect(revokeApiKey(B.ctx, "company_admin", k.id)).rejects.toMatchObject({ status: 404 });
    expect(await authenticateApiKey(k.key)).not.toBeNull();
    const emp = await join(A, "empk");
    const empCtx = (await resolveTenant(emp.userId, A.id)).ctx;
    for (const t of ["api_keys", "webhook_endpoints", "webhook_deliveries"]) {
      expect((await withTenant(empCtx, (tx) => tx.query(`SELECT 1 FROM ${t}`))).rowCount, `employee sees ${t}`).toBe(0);
    }
  });

  it("authentication and claiming are system-only", async () => {
    await expect(withTenant(A.ctx, (tx) => tx.query("SELECT * FROM api_key_authenticate('x', now())"))).rejects.toThrow(/forbidden/);
    await expect(withTenant(A.ctx, (tx) => tx.query("SELECT * FROM webhook_claim_due(10, now())"))).rejects.toThrow(/forbidden/);
  });
});

describe("webhook endpoints", () => {
  it("validates the URL, encrypts the secret, and hides it from the app role", async () => {
    for (const url of ["http://example.com/h", "https://127.0.0.1/h", "https://localhost/x", "https://169.254.169.254/", "nonsense"]) {
      await expect(createEndpoint(A.ctx, "company_admin", { url, events: ["member.joined"] }), url).rejects.toMatchObject({ status: 400 });
    }
    await expect(createEndpoint(A.ctx, "company_admin", { url: "https://hooks.example.com/x", events: [] })).rejects.toMatchObject({ status: 400 });
    await expect(createEndpoint(A.ctx, "company_admin", { url: "https://hooks.example.com/x", events: ["member.exploded"] })).rejects.toMatchObject({ status: 400 });
    await expect(createEndpoint(S.ctx, "company_admin", { url: "https://hooks.example.com/x", events: ["member.joined"] })).rejects.toMatchObject({ status: 402 });
    await expect(createEndpoint(A.ctx, "employee", { url: "https://hooks.example.com/x", events: ["member.joined"] })).rejects.toMatchObject({ status: 403 });
    const o = await makeOrg("enc", "enterprise");
    const { id, secret } = await createEndpoint(o.ctx, "company_admin", { url: "https://hooks.example.com/x", events: ["member.joined"] });
    expect(secret).toMatch(/^whsec_/);
    const enc = (await owner.query("SELECT secret_enc FROM webhook_endpoints WHERE id=$1", [id])).rows[0].secret_enc as string;
    expect(enc).not.toContain(secret);
    expect(decryptSecret(enc)).toBe(secret);
    await expect(withTenant(o.ctx, (tx) => tx.query("SELECT secret_enc FROM webhook_endpoints"))).rejects.toThrow(/permission denied/);
    expect(JSON.stringify(await listEndpoints(o.ctx, "company_admin"))).not.toContain(secret);
    await expect(createEndpoint(o.ctx, "company_admin", { url: "https://hooks.example.com/x", events: ["member.joined"] })).rejects.toMatchObject({ status: 409 });
    const rot = await rotateEndpointSecret(o.ctx, "company_admin", id);
    expect(rot.secret).not.toBe(secret);
    expect(decryptSecret((await owner.query("SELECT secret_enc FROM webhook_endpoints WHERE id=$1", [id])).rows[0].secret_enc)).toBe(rot.secret);
    for (let i = 1; i < MAX_ENDPOINTS; i++) await createEndpoint(o.ctx, "company_admin", { url: `https://hooks.example.com/${i}`, events: ["member.joined"] });
    await expect(createEndpoint(o.ctx, "company_admin", { url: "https://hooks.example.com/too-many", events: ["member.joined"] })).rejects.toMatchObject({ status: 409 });
  });

  it("is isolated between organisations", async () => {
    const mine = await createEndpoint(A.ctx, "company_admin", { url: "https://a.example.com/iso", events: ["member.joined"] });
    expect((await listEndpoints(B.ctx, "company_admin")).map((e) => e.id)).not.toContain(mine.id);
    await expect(setEndpointActive(B.ctx, "company_admin", mine.id, false)).rejects.toMatchObject({ status: 404 });
    await expect(deleteEndpoint(B.ctx, "company_admin", mine.id)).rejects.toMatchObject({ status: 404 });
    await expect(rotateEndpointSecret(B.ctx, "company_admin", mine.id)).rejects.toMatchObject({ status: 404 });
    await expect(queueTestEvent(B.ctx, "company_admin", mine.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe("membership events", () => {
  let O: Org, all: string, joinedOnly: string, other: string;
  beforeAll(async () => {
    O = await makeOrg("ev", "enterprise");
    all = (await createEndpoint(O.ctx, "company_admin", { url: "https://all.example.com/h", events: ["member.joined", "member.updated", "member.suspended", "member.reactivated", "member.removed"] })).id;
    joinedOnly = (await createEndpoint(O.ctx, "company_admin", { url: "https://joined.example.com/h", events: ["member.joined"] })).id;
    other = (await createEndpoint(B.ctx, "company_admin", { url: "https://other-org.example.com/h", events: ["member.joined", "member.removed"] })).id;
  });

  it("queues one event per subscribed endpoint with account-level data only, never into another organisation", async () => {
    const p = await join(O, "ev1");
    const joined = (await deliveries(O.id, "member.joined")).filter((d) => d.payload.data.email === p.email);
    expect(joined).toHaveLength(2);
    expect(new Set(joined.map((d) => d.endpoint_id))).toEqual(new Set([all, joinedOnly]));
    const payload = joined[0]!.payload;
    expect(payload).toMatchObject({ type: "member.joined", organisationId: O.id, data: { email: p.email, fullName: "Person ev1", role: "employee", status: "active", department: null } });
    expect(Object.keys(payload.data).sort()).toEqual(["department", "email", "fullName", "membershipId", "role", "status"]);
    expect((await deliveries(B.id)).filter((d) => d.endpoint_id === other && d.payload.data?.email === p.email)).toHaveLength(0);
  });

  it("covers suspend, reactivate, role change and removal; unsubscribed or disabled endpoints get nothing", async () => {
    const p = await join(O, "ev2");
    const count = async (type: string, ep: string) => (await deliveries(O.id, type)).filter((d) => d.payload.data.membershipId === p.membershipId && d.endpoint_id === ep).length;
    await suspendMember(O.ctx, "company_admin", p.membershipId);
    await reactivateMember(O.ctx, "company_admin", p.membershipId);
    await setMemberRole(O.ctx, "company_admin", p.membershipId, "company_admin");
    await setMemberRole(O.ctx, "company_admin", p.membershipId, "employee");
    await removeMember(O.ctx, "company_admin", p.membershipId);
    expect(await count("member.suspended", all)).toBe(1);
    expect(await count("member.reactivated", all)).toBe(1);
    expect(await count("member.updated", all)).toBe(2);
    expect(await count("member.removed", all)).toBe(1);
    for (const t of ["member.suspended", "member.reactivated", "member.updated", "member.removed"]) expect(await count(t, joinedOnly)).toBe(0);
    await setEndpointActive(O.ctx, "company_admin", joinedOnly, false);
    const before = (await deliveries(O.id)).length;
    await join(O, "ev3");
    expect((await deliveries(O.id)).length - before).toBe(1); // only the "all" endpoint
    await setEndpointActive(O.ctx, "company_admin", joinedOnly, true);
  });

  it("an erased account produces a removal event that carries no personal data", async () => {
    const p = await join(O, "ev4");
    await deleteMyAccount(p.userId, { password: PW, confirm: "DELETE" });
    const ev = (await deliveries(O.id, "member.removed")).filter((d) => d.payload.data.membershipId === p.membershipId);
    expect(ev.length).toBeGreaterThan(0);
    for (const d of ev) {
      expect(d.payload.data).toEqual({ membershipId: p.membershipId, status: "removed", erased: true });
      expect(JSON.stringify(d.payload)).not.toContain(p.email);
    }
  });
});

describe("delivery", () => {
  let O: Org;
  beforeAll(async () => { O = await makeOrg("dl", "enterprise"); });

  it("signs each request with the endpoint secret, marks it sent, and never resends it", async () => {
    const ep = await createEndpoint(O.ctx, "company_admin", { url: "https://sig.example.com/h", events: ["member.joined"] });
    const p = await join(O, "dl1");
    const seen: { headers: Record<string, string>; body: string }[] = [];
    const now = new Date();
    await deliverWebhooks(now, { limit: 500, post: async (url, headers, body) => { if (url.startsWith("https://sig.example.com")) seen.push({ headers, body }); return { status: 200 }; } });
    const mine = seen.filter((s) => JSON.parse(s.body).data.email === p.email);
    expect(mine).toHaveLength(1);
    const m = mine[0]!;
    const ts = Math.floor(now.getTime() / 1000);
    expect(verifySignature(ep.secret, m.body, m.headers["LeaveBy-Signature"], ts)).toBe(true);
    expect(verifySignature("wrong", m.body, m.headers["LeaveBy-Signature"], ts)).toBe(false);
    expect(m.headers["LeaveBy-Event-Type"]).toBe("member.joined");
    expect(m.headers["LeaveBy-Event-Id"]).toBe(JSON.parse(m.body).id);
    const evId = JSON.parse(m.body).id as string;
    const row = (await owner.query("SELECT status, attempts, delivered_at FROM webhook_deliveries WHERE event_id=$1", [evId])).rows[0];
    expect(row).toMatchObject({ status: "sent", attempts: 1 });
    expect(row.delivered_at).not.toBeNull();
    const resent: string[] = [];
    await deliverWebhooks(new Date(Date.now() + 3_600_000), { limit: 500, post: async (_u, _h, b) => { resent.push(JSON.parse(b).id); return { status: 200 }; } });
    expect(resent).not.toContain(evId);
    await setEndpointActive(O.ctx, "company_admin", ep.id, false);
  });

  it("retries with growing back-off, then gives up (dead) after the maximum attempts", async () => {
    const o = await makeOrg("rt", "enterprise");
    await createEndpoint(o.ctx, "company_admin", { url: "https://down.example.com/h", events: ["member.joined"] });
    const p = await join(o, "rt1");
    const evId = (await deliveries(o.id, "member.joined")).find((d) => d.payload.data.email === p.email)!.event_id as string;
    const calls = (): { n: number; post: PostFn } => { const c = { n: 0, post: (async (_u, _h, b) => { if (JSON.parse(b).id === evId) c.n++; return { status: 503 }; }) as PostFn }; return c; };
    let t = new Date();
    const gaps: number[] = [];
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const c = calls();
      await deliverWebhooks(t, { post: c.post, limit: 500 });
      expect(c.n).toBe(1);
      const row = (await owner.query("SELECT status, attempts, next_attempt_at, last_error, locked_until FROM webhook_deliveries WHERE event_id=$1", [evId])).rows[0];
      expect(row.attempts).toBe(i);
      expect(row.last_error).toBe("HTTP 503");
      expect(row.locked_until).toBeNull();
      if (i < MAX_ATTEMPTS) {
        expect(row.status).toBe("queued");
        gaps.push(new Date(row.next_attempt_at).getTime() - t.getTime());
        const early = calls();
        await deliverWebhooks(t, { post: early.post, limit: 500 });
        expect(early.n, "not due yet").toBe(0);
        t = new Date(new Date(row.next_attempt_at).getTime() + 1000);
      } else expect(row.status).toBe("dead");
    }
    expect(gaps[0]).toBeGreaterThanOrEqual(59_000);
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]!).toBeGreaterThan(gaps[i - 1]!);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(21_600_000 + 1000);
    const c = calls();
    await deliverWebhooks(new Date(t.getTime() + 86_400_000), { post: c.post, limit: 500 });
    expect(c.n, "dead stays dead").toBe(0);
  });

  it("disables an endpoint only after sustained failure (not a brief outage), and re-enabling resets it", async () => {
    const o = await makeOrg("dis", "enterprise");
    const ep = await createEndpoint(o.ctx, "company_admin", { url: "https://flaky.example.com/h", events: ["member.joined"] });
    for (let i = 0; i < DISABLE_AFTER_FAILURES + 2; i++) await join(o, `dis${i}`);
    const t0 = new Date();
    await deliverWebhooks(t0, { post: async () => ({ status: 500 }), limit: 500 });
    let e = (await listEndpoints(o.ctx, "company_admin")).find((x) => x.id === ep.id)!;
    expect(e.consecutiveFailures).toBeGreaterThanOrEqual(DISABLE_AFTER_FAILURES);
    expect(e.active, "a burst of failures within minutes must NOT disable the endpoint").toBe(true);
    // a success in between resets the clock
    await queueTestEvent(o.ctx, "company_admin", ep.id);
    await deliverWebhooks(new Date(t0.getTime() + 10 * 60_000), { post: async (_u, _h, b) => ({ status: JSON.parse(b).type === "webhook.test" ? 200 : 500 }), limit: 500 });
    e = (await listEndpoints(o.ctx, "company_admin")).find((x) => x.id === ep.id)!;
    expect(e.active).toBe(true);
    // sustained failure over many hours disables it
    for (const h of [1, 3, 8]) await deliverWebhooks(new Date(t0.getTime() + (10 + h * 60) * 60_000), { post: async () => ({ status: 500 }), limit: 500 });
    await deliverWebhooks(new Date(t0.getTime() + 20 * 3_600_000), { post: async () => ({ status: 500 }), limit: 500 });
    e = (await listEndpoints(o.ctx, "company_admin")).find((x) => x.id === ep.id)!;
    expect(e.active).toBe(false);
    expect(e.disabledReason).toBe("too_many_failures");
    await setEndpointActive(o.ctx, "company_admin", ep.id, true);
    expect((await listEndpoints(o.ctx, "company_admin")).find((x) => x.id === ep.id)).toMatchObject({ active: true, consecutiveFailures: 0, disabledReason: null });
  });

  it("two workers never send the same delivery twice", async () => {
    const o = await makeOrg("cc", "enterprise");
    await createEndpoint(o.ctx, "company_admin", { url: "https://once.example.com/h", events: ["member.joined"] });
    for (let i = 0; i < 6; i++) await join(o, `cc${i}`);
    const sent: string[] = [];
    const post: PostFn = async (url, _h, body) => { if (url.includes("once.example.com")) sent.push(JSON.parse(body).id); await new Promise((r) => setTimeout(r, 15)); return { status: 200 }; };
    await Promise.all([1, 2, 3].map(() => deliverWebhooks(new Date(), { post, limit: 500 })));
    expect(sent).toHaveLength(6);
    expect(new Set(sent).size).toBe(6);
  });

  it("delivers a test event on request; history is private; admins cannot forge other event types", async () => {
    const o = await makeOrg("ts", "enterprise");
    const ep = await createEndpoint(o.ctx, "company_admin", { url: "https://test.example.com/h", events: ["member.joined"] });
    await queueTestEvent(o.ctx, "company_admin", ep.id);
    const bodies: string[] = [];
    await deliverWebhooks(new Date(), { limit: 500, post: async (u, _h, b) => { if (u.includes("test.example.com")) bodies.push(b); return { status: 200 }; } });
    expect(bodies.map((b) => JSON.parse(b).type)).toEqual(["webhook.test"]);
    const hist = await listRecentDeliveries(o.ctx, "company_admin");
    expect(hist[0]).toMatchObject({ eventType: "webhook.test", status: "sent" });
    expect((await listRecentDeliveries(A.ctx, "company_admin")).map((x) => x.id)).not.toContain(hist[0]!.id);
    await expect(withTenant(o.ctx, (tx) => tx.query("INSERT INTO webhook_deliveries (organisation_id, endpoint_id, event_id, event_type, payload) VALUES ($1,$2,gen_random_uuid(),'member.joined','{}')", [o.id, ep.id]))).rejects.toThrow(/row-level security/);
  });

  it("over real HTTP: a local receiver gets a verifiable signed request (local testing mode)", async () => {
    process.env.WEBHOOK_ALLOW_PRIVATE = "1";
    const got: { headers: http.IncomingHttpHeaders; body: string }[] = [];
    const srv = http.createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { got.push({ headers: req.headers, body: b }); res.statusCode = 200; res.end("ok"); }); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/hook`;
      const o = await makeOrg("http", "enterprise");
      const ep = await createEndpoint(o.ctx, "company_admin", { url, events: ["member.joined"] });
      await join(o, "http1");
      const now = new Date();
      const r = await deliverWebhooks(now, { post: postJson, limit: 500 });
      expect(r.sent).toBeGreaterThanOrEqual(1);
      const mine = got.find((g) => JSON.parse(g.body).organisationId === o.id)!;
      expect(mine.headers["content-type"]).toBe("application/json");
      expect(verifySignature(ep.secret, mine.body, mine.headers["leaveby-signature"] as string, Math.floor(now.getTime() / 1000))).toBe(true);
    } finally {
      srv.close();
      delete process.env.WEBHOOK_ALLOW_PRIVATE;
    }
  });

  it("refuses to connect to internal addresses at delivery time (DNS-rebinding defence)", async () => {
    delete process.env.WEBHOOK_ALLOW_PRIVATE;
    const err = await new Promise<Error | null>((res) => guardedLookup("localhost", {}, (e) => res(e)));
    expect(err?.message).toBe("blocked_address");
    await expect(postJson("https://127.0.0.1/x", {}, "{}")).rejects.toThrow();
  });

  it("purges old finished deliveries only", async () => {
    const o = await makeOrg("pg", "enterprise");
    const ep = await createEndpoint(o.ctx, "company_admin", { url: "https://purge.example.com/h", events: ["member.joined"] });
    await owner.query(`INSERT INTO webhook_deliveries (organisation_id, endpoint_id, event_id, event_type, payload, status, created_at) VALUES
      ($1,$2,gen_random_uuid(),'x','{}','sent', now() - interval '40 days'), ($1,$2,gen_random_uuid(),'x','{}','dead', now() - interval '40 days'),
      ($1,$2,gen_random_uuid(),'x','{}','queued', now() - interval '40 days'), ($1,$2,gen_random_uuid(),'x','{}','sent', now() - interval '1 day')`, [o.id, ep.id]);
    expect(await purgeOldDeliveries()).toBeGreaterThanOrEqual(2);
    const left = (await owner.query("SELECT status, created_at < now() - interval '30 days' AS old FROM webhook_deliveries WHERE organisation_id=$1 ORDER BY status", [o.id])).rows;
    expect(left).toEqual([{ status: "queued", old: true }, { status: "sent", old: false }]);
  });
});

describe("roster API functions", () => {
  it("lists account-level fields only, paginated, scoped to the organisation", async () => {
    const o = await makeOrg("ro", "enterprise");
    for (let i = 0; i < 3; i++) await join(o, `ro${i}`);
    const p1 = await listRosterPage(o.ctx, "company_admin", 1, 2);
    expect(p1).toMatchObject({ total: 4, page: 1, pageSize: 2 });
    expect(p1.people).toHaveLength(2);
    expect(Object.keys(p1.people[0]!).sort()).toEqual(["department", "email", "fullName", "membershipId", "role", "status"]);
    expect((await listRosterPage(o.ctx, "company_admin", 2, 2)).people).toHaveLength(2);
    expect((await listRosterPage(o.ctx, "company_admin", 1, 99999)).pageSize).toBe(500);
    await expect(listRosterPage(o.ctx, "employee")).rejects.toMatchObject({ status: 403 });
  });

  it("diffs against HR data without changing anything, and invites only new people through the validated import path", async () => {
    const o = await makeOrg("sy", "enterprise");
    const m = await join(o, "sy1");
    const before = (await owner.query("SELECT count(*)::int n FROM memberships WHERE organisation_id=$1", [o.id])).rows[0].n;
    const n1 = `new1-${run}@example.test`, n2 = `new2-${run}@example.test`;
    const hr = [{ email: m.email }, { email: n1, department: "Ops" }, { email: n2 }];
    const d = await rosterDiff(o.ctx, "company_admin", hr);
    expect(d.alreadyMembers).toEqual([m.email]);
    expect(d.toInvite).toEqual([n1, n2]);
    expect(d.inLeaveByNotInHr).toEqual([`in-sy-admin-${run}@example.test`]); // reported, never acted on
    expect((await owner.query("SELECT count(*)::int n FROM memberships WHERE organisation_id=$1", [o.id])).rows[0].n).toBe(before);

    const sentTo: string[] = [];
    const r = await inviteFromApi(o.ctx, "company_admin", hr, async ({ email }) => { sentTo.push(email); });
    expect(sentTo.sort()).toEqual([n1, n2]);
    expect(r.outcomes.filter((x) => x.outcome === "sent")).toHaveLength(2);
    expect(r.outcomes.find((x) => x.email === m.email)).toMatchObject({ outcome: "skipped", reason: "already_member" });
    const again = await inviteFromApi(o.ctx, "company_admin", hr, async () => { throw new Error("no duplicate invitations"); });
    expect(again.outcomes.every((x) => x.outcome === "skipped")).toBe(true);
    expect((await rosterDiff(o.ctx, "company_admin", hr)).alreadyInvited).toHaveLength(2);
    await expect(inviteFromApi(o.ctx, "company_admin", [{ email: "bad" }], async () => {})).rejects.toMatchObject({ status: 400 });
    await expect(inviteFromApi(S.ctx, "company_admin", [{ email: "x@y.com" }], async () => {})).rejects.toMatchObject({ status: 402 });
    await expect(inviteFromApi(o.ctx, "company_admin", Array.from({ length: 201 }, (_, i) => ({ email: `b${i}@x.com` })), async () => {})).rejects.toMatchObject({ status: 400 });
  });
});

describe("platform analytics", () => {
  it("returns counts only, and only to the super admin", async () => {
    const o = await getPlatformOverview(SA);
    expect(o.organisations.active).toBeGreaterThan(0);
    expect(o.users).toBeGreaterThan(0);
    expect(o.apiKeysActive).toBeGreaterThan(0);
    expect(typeof o.webhookBacklog).toBe("number");
    const text = JSON.stringify(o) + platformOverviewCsv(o, new Date());
    expect(text).not.toContain("@");
    expect(text).not.toContain(`Co ${run}`);
    await expect(getPlatformOverview(A.admin)).rejects.toThrow(/forbidden/);
    const emp = await join(A, "plat");
    await expect(getPlatformOverview(emp.userId)).rejects.toThrow(/forbidden/);
  });

  it("the app role is neither superuser nor BYPASSRLS (so the isolation above is real)", async () => {
    const r = await getAppPool().query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });
});
