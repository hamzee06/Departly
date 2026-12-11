// QA suite: concurrency, abuse and edge cases found by exploratory review of Phases 1-2.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerUser } from "../../src/modules/auth/auth";
import { closeAppPool } from "../../src/db/pool";
import { acceptInvitation, createInvitation } from "../../src/modules/employees/invitations";
import { listMembers, reactivateMember, suspendMember } from "../../src/modules/employees/members";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import { resolveTenant } from "../../src/modules/tenancy/withTenant";

const run = Date.now();
const PW = "correct horse battery staple";
const em = (t: string) => `${t}-${run}@example.test`;
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

async function org(tag: string, licences: number) {
  const admin = (await registerUser({ email: em(`${tag}-admin`), password: PW, fullName: "Admin" })).userId;
  const { organisationId } = await registerCompany(admin, { name: `${tag} Co`, planKey: "business", licenceLimit: licences });
  return { admin, orgId: organisationId, ctx: (await resolveTenant(admin, organisationId)).ctx };
}
const activeCount = async (orgId: string) =>
  (await owner.query("SELECT count(*)::int n FROM memberships WHERE organisation_id=$1 AND status='active'", [orgId])).rows[0].n as number;

describe("QA: licence limit under concurrency", () => {
  it("N simultaneous invitation acceptances never exceed the licence limit", async () => {
    const o = await org("race1", 3); // admin + 2 free seats
    const people = await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        const userId = (await registerUser({ email: em(`race1-u${i}`), password: PW, fullName: `U${i}` })).userId;
        const inv = await createInvitation(o.ctx, "company_admin", { email: em(`race1-u${i}`) });
        return { userId, token: inv.token };
      }),
    );
    const results = await Promise.allSettled(people.map((p) => acceptInvitation(p.userId, p.token)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(await activeCount(o.orgId)).toBe(3);
  });

  it("concurrent reactivations cannot exceed the licence limit", async () => {
    const o = await org("race2", 3);
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const userId = (await registerUser({ email: em(`race2-u${i}`), password: PW, fullName: `R${i}` })).userId;
      await acceptInvitation(userId, (await createInvitation(o.ctx, "company_admin", { email: em(`race2-u${i}`) })).token);
    }
    const members = (await listMembers(o.ctx, "company_admin")).filter((m) => m.role === "employee");
    for (const m of members) { await suspendMember(o.ctx, "company_admin", m.membershipId); ids.push(m.membershipId); }
    // fill one seat with a new person, leaving exactly 1 free seat for 2 suspended members
    const filler = (await registerUser({ email: em("race2-filler"), password: PW, fullName: "F" })).userId;
    await acceptInvitation(filler, (await createInvitation(o.ctx, "company_admin", { email: em("race2-filler") })).token);
    const res = await Promise.allSettled(ids.map((id) => reactivateMember(o.ctx, "company_admin", id)));
    expect(res.filter((r) => r.status === "fulfilled").length).toBeLessThanOrEqual(1);
    expect(await activeCount(o.orgId)).toBeLessThanOrEqual(3);
  });
});

describe("QA: abuse and edge cases", () => {
  it("registering the same email concurrently yields exactly one account", async () => {
    const email = em("dupe");
    const r = await Promise.allSettled(Array.from({ length: 5 }, () => registerUser({ email, password: PW, fullName: "D" })));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await owner.query("SELECT count(*)::int n FROM users WHERE lower(email)=$1", [email])).rows[0].n).toBe(1);
  });

  it("email uniqueness is case-insensitive", async () => {
    await registerUser({ email: em("Case"), password: PW, fullName: "C" });
    await expect(registerUser({ email: em("case").toUpperCase(), password: PW, fullName: "C" })).rejects.toMatchObject({ status: 409 });
  });

  it("rejects absurd input sizes and malformed emails", async () => {
    await expect(registerUser({ email: "a".repeat(300) + "@x.test", password: PW, fullName: "x" })).rejects.toThrow();
    await expect(registerUser({ email: em("big"), password: "x".repeat(500), fullName: "x" })).rejects.toThrow();
    await expect(registerUser({ email: em("big2"), password: PW, fullName: "x".repeat(500) })).rejects.toThrow();
    await expect(registerUser({ email: "no-at-sign", password: PW, fullName: "x" })).rejects.toThrow();
  });

  it("SQL-injection style input is treated as data", async () => {
    const evil = `x'); DROP TABLE users; --`;
    const { userId } = await registerUser({ email: em("sqli"), password: PW, fullName: evil });
    expect((await owner.query("SELECT full_name FROM users WHERE id=$1", [userId])).rows[0].full_name).toBe(evil);
    expect((await owner.query("SELECT to_regclass('public.users') AS t")).rows[0].t).toBe("users");
    const o = await org("sqli", 3);
    await expect(createInvitation(o.ctx, "company_admin", { email: `a'; DROP TABLE invitations;--@x.test` })).rejects.toThrow();
  });

  it("a suspended organisation cannot be entered even with a valid membership", async () => {
    const o = await org("susp", 3);
    await owner.query("UPDATE organisations SET status='suspended' WHERE id=$1", [o.orgId]);
    await expect(resolveTenant(o.admin, o.orgId)).rejects.toThrow(/Not an active member/);
    await owner.query("UPDATE organisations SET status='active' WHERE id=$1", [o.orgId]);
  });

  it("a deleted/suspended user cannot log in or resolve a session", async () => {
    const { login, resolveSession } = await import("../../src/modules/auth/auth");
    const { userId } = await registerUser({ email: em("gone"), password: PW, fullName: "G" });
    const s = await login({ email: em("gone"), password: PW });
    await owner.query("UPDATE users SET status='suspended' WHERE id=$1", [userId]);
    expect(await resolveSession(s.token)).toBeNull();
    await expect(login({ email: em("gone"), password: PW })).rejects.toMatchObject({ status: 401 });
  });

  it("expired sessions are rejected", async () => {
    const { login, resolveSession } = await import("../../src/modules/auth/auth");
    await registerUser({ email: em("exp"), password: PW, fullName: "E" });
    const s = await login({ email: em("exp"), password: PW });
    await owner.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = (SELECT id FROM users WHERE lower(email)=$1)", [em("exp")]);
    expect(await resolveSession(s.token)).toBeNull();
  });
});
