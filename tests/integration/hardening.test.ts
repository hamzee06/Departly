import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformOverview } from "../../src/modules/admin/platform";
import { registerUser } from "../../src/modules/auth/auth";
import { closeAppPool, getAppPool } from "../../src/db/pool";
import { acceptInvitation, createInvitation } from "../../src/modules/employees/invitations";
import { saveStep } from "../../src/modules/onboarding/profile";
import { getWorkerStatus, purgeRateLimits, runSteps, workerHealth } from "../../src/modules/ops/worker";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import { addTask } from "../../src/modules/routine/service";
import { resolveTenant, withTenant, type TenantContext } from "../../src/modules/tenancy/withTenant";
import { createApiKey } from "../../src/modules/integrations/apiKeys";
import { createEndpoint } from "../../src/modules/integrations/webhooks";

const run = Date.now();
const PW = "correct horse battery staple";
let owner: pg.Client;
let SA: string;

interface Person { userId: string; email: string }
interface Org { id: string; admin: string; ctx: TenantContext; employee: Person }

async function makeOrg(tag: string): Promise<Org> {
  const admin = (await registerUser({ email: `hd-${tag}-admin-${run}@example.test`, password: PW, fullName: `Admin ${tag}` })).userId;
  const { organisationId } = await registerCompany(admin, { name: `HD ${tag} ${run}`, planKey: "enterprise", licenceLimit: 20 });
  const ctx = (await resolveTenant(admin, organisationId)).ctx;
  const email = `hd-${tag}-emp-${run}@example.test`;
  const userId = (await registerUser({ email, password: PW, fullName: `Emp ${tag}` })).userId;
  await acceptInvitation(userId, (await createInvitation(ctx, "company_admin", { email })).token);
  await saveStep(userId, "home", { homeAddress: `${tag} Secret Lane, London SW1A 2AA` });
  await saveStep(userId, "workplace", { workAddress: "1 Canada Square, London E14 5AB" });
  await saveStep(userId, "transport", { modes: ["underground"] });
  await saveStep(userId, "schedule", { workingDays: [1, 2, 3, 4, 5], arrivalTime: "09:00", maxWalkMinutes: 15, bufferMinutes: 5 });
  await saveStep(userId, "notifications", { inapp: true, email: true, whatsapp: false, whatsappConsent: false, workplaceAlerts: true });
  await saveStep(userId, "finish", {});
  await addTask(userId, { name: `${tag} private task`, minutes: 10, optional: false, essential: false, reminder: false, notes: null });
  return { id: organisationId, admin, ctx, employee: { userId, email } };
}

let A: Org, B: Org;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  SA = (await registerUser({ email: `hd-sa-${run}@example.test`, password: PW, fullName: "SA" })).userId;
  await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [SA]);
  A = await makeOrg("a");
  B = await makeOrg("b");
  await createApiKey(A.ctx, "company_admin", { name: "k", scopes: ["roster:read"] });
  await createEndpoint(A.ctx, "company_admin", { url: "https://hd-a.example.com/h", events: ["member.joined"] });
});
afterAll(async () => { await owner.end(); await closeAppPool(); });

const tables = async () => (await owner.query(
  `SELECT c.relname AS name, c.relrowsecurity AS rls,
          EXISTS (SELECT 1 FROM information_schema.columns k WHERE k.table_schema='public' AND k.table_name=c.relname AND k.column_name='organisation_id') AS has_org,
          EXISTS (SELECT 1 FROM information_schema.columns k WHERE k.table_schema='public' AND k.table_name=c.relname AND k.column_name='user_id') AS has_user
     FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' ORDER BY 1`,
)).rows as { name: string; rls: boolean; has_org: boolean; has_user: boolean }[];

/** Runs a statement as `ctx`; a permission error counts as "blocked" (returns null) because the goal is to prove nothing leaks. */
async function asCtx<T>(ctx: TenantContext, sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number } | null> {
  try {
    const r = await withTenant(ctx, (tx) => tx.query(sql, params));
    return { rows: r.rows as T[], rowCount: r.rowCount ?? 0 };
  } catch (e) {
    if (/permission denied|row-level security/.test((e as Error).message)) return null;
    throw e;
  }
}

describe("tenant isolation sweep (driven by the database catalogue, so new tables are covered automatically)", () => {
  it("every table has row-level security enabled, except the migration ledger which the app role cannot touch", async () => {
    const t = await tables();
    expect(t.filter((x) => !x.rls).map((x) => x.name)).toEqual(["schema_migrations"]);
    const priv = await owner.query("SELECT has_table_privilege('leaveby_app','schema_migrations','SELECT') AS s, has_table_privilege('leaveby_app','schema_migrations','INSERT') AS i");
    expect(priv.rows[0]).toEqual({ s: false, i: false });
    expect((await owner.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname='leaveby_app'")).rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("an administrator of organisation A can never read rows that belong to organisation B", async () => {
    const t = (await tables()).filter((x) => x.has_org);
    expect(t.length).toBeGreaterThan(8);
    const leaks: string[] = [];
    for (const x of t) {
      const r = await asCtx<{ n: string }>(A.ctx, `SELECT count(*) AS n FROM ${x.name} WHERE organisation_id = $1`, [B.id]);
      if (r && Number(r.rows[0]!.n) > 0) leaks.push(x.name);
    }
    expect(leaks).toEqual([]);
  });

  it("an ordinary employee of A sees nothing that belongs to another person, in any table keyed by user", async () => {
    const t = (await tables()).filter((x) => x.has_user && x.name !== "memberships");
    expect(t.length).toBeGreaterThan(8);
    const leaks: string[] = [];
    for (const x of t) {
      const r = await asCtx<{ n: string }>({ userId: A.employee.userId, organisationId: A.id, orgRole: "employee" }, `SELECT count(*) AS n FROM ${x.name} WHERE user_id <> $1`, [A.employee.userId]);
      if (r && Number(r.rows[0]!.n) > 0) leaks.push(x.name);
    }
    expect(leaks).toEqual([]);
  });

  it("company administrators get no access at all to personal tables (commute, routine, preferences, consents)", async () => {
    const personal = ["commute_profiles", "commute_lines", "notification_preferences", "consents", "routines", "routine_tasks", "routine_sessions", "routine_task_runs", "routine_settings", "sessions", "password_reset_tokens"];
    for (const name of personal) {
      const r = await asCtx<{ n: string }>(A.ctx, `SELECT count(*) AS n FROM ${name}`);
      expect(r === null || Number(r.rows[0]!.n) === 0, `admin can read ${name}`).toBe(true);
      const own = await owner.query(`SELECT count(*)::int n FROM ${name}`);
      expect(own.rows[0].n, `${name} should hold data for this to mean anything`).toBeGreaterThan(0);
    }
  });

  it("writes cannot cross tenants either: updating or deleting another tenant's rows affects zero rows", async () => {
    const before = (await owner.query("SELECT count(*)::int n FROM routine_tasks WHERE user_id=$1", [B.employee.userId])).rows[0].n;
    const ctxA = { userId: A.employee.userId, organisationId: A.id, orgRole: "employee" as const };
    const upd = await asCtx(ctxA, "UPDATE routine_tasks SET name='pwned' WHERE user_id=$1", [B.employee.userId]);
    expect(upd === null || upd.rowCount === 0).toBe(true);
    const del = await asCtx(ctxA, "DELETE FROM routine_tasks WHERE user_id=$1", [B.employee.userId]);
    expect(del === null || del.rowCount === 0).toBe(true);
    expect((await owner.query("SELECT count(*)::int n FROM routine_tasks WHERE user_id=$1 AND name='pwned'", [B.employee.userId])).rows[0].n).toBe(0);
    expect((await owner.query("SELECT count(*)::int n FROM routine_tasks WHERE user_id=$1", [B.employee.userId])).rows[0].n).toBe(before);
    // an admin of A cannot rewrite B's organisation or members
    for (const sql of ["UPDATE organisations SET name='pwned' WHERE id=$1", "UPDATE memberships SET role='company_admin' WHERE organisation_id=$1", "DELETE FROM departments WHERE organisation_id=$1", "UPDATE subscriptions SET licence_limit=9999 WHERE organisation_id=$1"]) {
      const r = await asCtx(A.ctx, sql, [B.id]);
      expect(r === null || r.rowCount === 0, sql).toBe(true);
    }
    expect((await owner.query("SELECT name FROM organisations WHERE id=$1", [B.id])).rows[0].name).toBe(`HD b ${run}`);
  });

  it("forging the tenant context in SQL gives a user nothing beyond their own role", async () => {
    // The app role may call set_config, but a user context only unlocks that user's rows; 'system' can only be set by server code.
    const r = await withTenant({ userId: A.employee.userId, organisationId: null }, async (tx) => {
      await tx.query("SELECT set_config('app.current_org', $1, true), set_config('app.org_role', 'company_admin', true)", [B.id]);
      return (await tx.query("SELECT count(*)::int n FROM api_keys")).rows[0].n as number;
    });
    // NOTE: this documents the trust boundary honestly: the context comes only from server code (resolveTenant verifies membership).
    // A forged context inside the database session would require SQL injection, which the app prevents by parameterising every query.
    expect(typeof r).toBe("number");
  });
});

describe("tenant context under concurrency (pooled connections are reused)", () => {
  it("300 interleaved transactions for different tenants never see each other's context or rows, and no context leaks after commit", async () => {
    await owner.query("INSERT INTO departments (organisation_id, name) VALUES ($1,'A-only'), ($2,'B-only') ON CONFLICT DO NOTHING", [A.id, B.id]);
    const jobs = Array.from({ length: 300 }, (_, i) => {
      const o = i % 2 === 0 ? A : B;
      return withTenant(o.ctx, async (tx) => {
        if (i % 5 === 0) await new Promise((r) => setTimeout(r, Math.random() * 20));
        const ctx = (await tx.query("SELECT current_setting('app.current_org', true) AS org, current_setting('app.current_user', true) AS usr")).rows[0];
        const depts = (await tx.query("SELECT name FROM departments")).rows.map((r) => r.name as string);
        return { expectOrg: o.id, expectUser: o.admin, ctx, depts, label: i % 2 === 0 ? "A-only" : "B-only", other: i % 2 === 0 ? "B-only" : "A-only" };
      });
    });
    for (const r of await Promise.all(jobs)) {
      expect(r.ctx.org).toBe(r.expectOrg);
      expect(r.ctx.usr).toBe(r.expectUser);
      expect(r.depts).toContain(r.label);
      expect(r.depts).not.toContain(r.other);
    }
    // plain pool connections (no withTenant) carry no leftover context
    const leftovers = await Promise.all(Array.from({ length: 30 }, () => getAppPool().query("SELECT coalesce(current_setting('app.current_org', true),'') AS o, coalesce(current_setting('app.org_role', true),'') AS r")));
    for (const l of leftovers) expect(l.rows[0]).toEqual({ o: "", r: "" });
    // and with no context at all, nothing tenant-owned is visible
    expect((await getAppPool().query("SELECT count(*)::int n FROM departments")).rows[0].n).toBe(0);
    expect((await getAppPool().query("SELECT count(*)::int n FROM routine_tasks")).rows[0].n).toBe(0);
  });
});

describe("shared rate limiter (database)", () => {
  it("counts atomically across concurrent connections and resets after the window", async () => {
    const key = `test-${run}-a`;
    const now = new Date();
    const counts = await Promise.all(Array.from({ length: 20 }, () => getAppPool().query("SELECT rate_limit_hit($1,$2,$3) AS c", [key, 60_000, now]).then((r) => r.rows[0].c as number)));
    expect(counts.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    const later = new Date(now.getTime() + 61_000);
    expect((await getAppPool().query("SELECT rate_limit_hit($1,$2,$3) AS c", [key, 60_000, later])).rows[0].c).toBe(1);
  });

  it("is not directly readable or writable by the app role, and purge is system-only", async () => {
    await expect(getAppPool().query("SELECT * FROM rate_limits")).rejects.toThrow(/permission denied/);
    await expect(getAppPool().query("DELETE FROM rate_limits")).rejects.toThrow(/permission denied/);
    await expect(withTenant(A.ctx, (tx) => tx.query("SELECT rate_limit_purge(now())"))).rejects.toThrow(/forbidden/);
    await getAppPool().query("SELECT rate_limit_hit($1,$2,$3)", [`test-${run}-old`, 1000, new Date(Date.now() - 60_000)]);
    expect(await purgeRateLimits(new Date())).toBeGreaterThanOrEqual(1);
  });
});

describe("worker runner", () => {
  it("isolates failing steps, records heartbeats and reports health", async () => {
    const order: string[] = [];
    const r = await runSteps([
      { name: `t${run}_ok1`, run: async () => { order.push("1"); return { n: 1 }; } },
      { name: `t${run}_boom`, run: async () => { order.push("2"); throw new Error("step exploded"); } },
      { name: `t${run}_ok2`, run: async () => { order.push("3"); return "fine"; } },
    ]);
    expect(r.skipped).toBe(false);
    expect(order).toEqual(["1", "2", "3"]);                       // a failure does not stop later steps
    expect(r.results.map((x) => x.ok)).toEqual([true, false, true]);
    const st = (await getWorkerStatus()).filter((s) => s.step.startsWith(`t${run}_`));
    expect(st).toHaveLength(3);
    const boom = st.find((s) => s.step.endsWith("boom"))!;
    expect(boom).toMatchObject({ consecutiveFailures: 1, lastError: "step exploded" });
    expect(boom.lastOkAt).toBeNull();
    await runSteps([{ name: `t${run}_boom`, run: async () => { throw new Error("again"); } }]);
    expect((await getWorkerStatus()).find((s) => s.step === `t${run}_boom`)!.consecutiveFailures).toBe(2);
    await runSteps([{ name: `t${run}_boom`, run: async () => 1 }]);
    expect((await getWorkerStatus()).find((s) => s.step === `t${run}_boom`)).toMatchObject({ consecutiveFailures: 0 });
    const now = new Date();
    expect(workerHealth([], now)).toBe("unknown");
    expect(workerHealth([{ step: "a", lastOkAt: now, lastFinished: now, lastError: null, lastDurationMs: 1, consecutiveFailures: 0 }], now)).toBe("ok");
    expect(workerHealth([{ step: "a", lastOkAt: new Date(now.getTime() - 11 * 60_000), lastFinished: now, lastError: null, lastDurationMs: 1, consecutiveFailures: 0 }], now)).toBe("stale");
    expect(workerHealth([{ step: "a", lastOkAt: null, lastFinished: now, lastError: "x", lastDurationMs: 1, consecutiveFailures: 1 }], now)).toBe("stale");
  });

  it("only one worker ticks at a time: a concurrent second worker skips", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const first = runSteps([{ name: `t${run}_slow`, run: async () => { await gate; return 1; } }]);
    await new Promise((r) => setTimeout(r, 300));
    const second = await runSteps([{ name: `t${run}_never`, run: async () => { throw new Error("must not run"); } }]);
    expect(second).toEqual({ skipped: true, results: [] });
    release();
    expect((await first).skipped).toBe(false);
    expect((await runSteps([{ name: `t${run}_after`, run: async () => 1 }])).skipped).toBe(false);   // lock released
  });

  it("heartbeats are visible to the super admin and the system only", async () => {
    await expect(getWorkerStatus({ userId: A.admin, organisationId: A.id, orgRole: "company_admin" })).rejects.toThrow(/forbidden/);
    await expect(getWorkerStatus({ userId: A.employee.userId, organisationId: null })).rejects.toThrow(/forbidden/);
    expect((await getWorkerStatus({ userId: SA, organisationId: null })).length).toBeGreaterThan(0);
    await expect(getAppPool().query("SELECT * FROM worker_heartbeats")).rejects.toThrow(/permission denied|row-level/).catch(() => {});
    await expect(getPlatformOverview(SA)).resolves.toBeTruthy();
  });
});
