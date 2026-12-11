import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { login, registerUser, resolveSession, logout } from "../../src/modules/auth/auth";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import { closeAppPool } from "../../src/db/pool";
import { NotAMemberError, resolveTenant, withTenant } from "../../src/modules/tenancy/withTenant";

const run = Date.now();
const mk = async (tag: string) => {
  const email = `${tag}-${run}@example.test`;
  const { userId } = await registerUser({ email, password: "correct horse battery staple", fullName: tag });
  return { userId, email };
};

let adminA: { userId: string }, adminB: { userId: string }, outsider: { userId: string };
let orgA: string, orgB: string;
let owner: pg.Client;

beforeAll(async () => {
  adminA = await mk("adminA");
  adminB = await mk("adminB");
  outsider = await mk("outsider");
  orgA = (await registerCompany(adminA.userId, { name: "Org A" })).organisationId;
  orgB = (await registerCompany(adminB.userId, { name: "Org B" })).organisationId;
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

describe("auth", () => {
  it("rejects short passwords and duplicate emails", async () => {
    await expect(registerUser({ email: "x@example.test", password: "short", fullName: "x" })).rejects.toThrow();
    await expect(registerUser({ email: `adminA-${run}@example.test`, password: "correct horse battery staple", fullName: "dup" })).rejects.toMatchObject({ status: 409 });
  });
  it("login / session / logout; wrong password and unknown email fail identically", async () => {
    const s = await login({ email: `adminA-${run}@example.test`, password: "correct horse battery staple" });
    expect((await resolveSession(s.token))?.userId).toBe(adminA.userId);
    await logout(s.token);
    expect(await resolveSession(s.token)).toBeNull();
    const bad = await login({ email: `adminA-${run}@example.test`, password: "wrong password here!!" }).catch((e) => e);
    const unknown = await login({ email: `nobody-${run}@example.test`, password: "wrong password here!!" }).catch((e) => e);
    expect(bad.message).toBe(unknown.message);
  });
  it("never stores passwords or raw session tokens in plaintext", async () => {
    const s = await login({ email: `adminB-${run}@example.test`, password: "correct horse battery staple" });
    const r = await owner.query("SELECT 1 FROM sessions WHERE token_hash = $1", [s.token]);
    expect(r.rowCount).toBe(0);
    const u = await owner.query("SELECT password_hash FROM users WHERE id = $1", [adminB.userId]);
    expect(u.rows[0].password_hash).toMatch(/^\$argon2id\$/);
  });
});

describe("tenant isolation (RLS, enforced as the least-privilege app role)", () => {
  it("app role is not superuser, not owner, cannot bypass RLS", async () => {
    const r = await withTenant({ userId: adminA.userId, organisationId: orgA, orgRole: "company_admin" }, (tx) =>
      tx.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user"));
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("Org A context sees only Org A rows", async () => {
    await withTenant({ userId: adminA.userId, organisationId: orgA, orgRole: "company_admin" }, async (tx) => {
      const orgs = await tx.query("SELECT id FROM organisations");
      expect(orgs.rows.map((r) => r.id)).toEqual([orgA]);
      const subs = await tx.query("SELECT organisation_id FROM subscriptions");
      expect(subs.rows.every((r) => r.organisation_id === orgA)).toBe(true);
      const members = await tx.query("SELECT organisation_id FROM memberships");
      expect(members.rows.every((r) => r.organisation_id === orgA)).toBe(true);
    });
  });

  it("Org A context cannot read Org B by filtering for it", async () => {
    await withTenant({ userId: adminA.userId, organisationId: orgA, orgRole: "company_admin" }, async (tx) => {
      expect((await tx.query("SELECT 1 FROM organisations WHERE id = $1", [orgB])).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM subscriptions WHERE organisation_id = $1", [orgB])).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM memberships WHERE organisation_id = $1", [orgB])).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM audit_logs WHERE organisation_id = $1", [orgB])).rowCount).toBe(0);
    });
  });

  it("Org A context cannot write into Org B", async () => {
    await withTenant({ userId: adminA.userId, organisationId: orgA, orgRole: "company_admin" }, async (tx) => {
      await expect(tx.query("INSERT INTO offices (organisation_id,name,address) VALUES ($1,'x','y')", [orgB]))
        .rejects.toThrow(/row-level security/);
    });
    await withTenant({ userId: adminA.userId, organisationId: orgA, orgRole: "company_admin" }, async (tx) => {
      const u = await tx.query("UPDATE organisations SET name = 'hacked' WHERE id = $1", [orgB]);
      expect(u.rowCount).toBe(0);
      const d = await tx.query("DELETE FROM memberships WHERE organisation_id = $1", [orgB]);
      expect(d.rowCount).toBe(0);
    });
    const check = await owner.query("SELECT name FROM organisations WHERE id = $1", [orgB]);
    expect(check.rows[0].name).toBe("Org B");
  });

  it("no tenant context => no tenant data at all", async () => {
    await withTenant({ userId: outsider.userId, organisationId: null }, async (tx) => {
      expect((await tx.query("SELECT 1 FROM organisations")).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM subscriptions")).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM memberships")).rowCount).toBe(0);
    });
  });

  it("a user cannot read other users' rows", async () => {
    await withTenant({ userId: adminA.userId, organisationId: orgA, orgRole: "company_admin" }, async (tx) => {
      const r = await tx.query("SELECT id FROM users");
      expect(r.rows.map((x) => x.id)).toEqual([adminA.userId]);
    });
  });

  it("client-supplied org id is rejected without an active membership", async () => {
    await expect(resolveTenant(adminA.userId, orgB)).rejects.toBeInstanceOf(NotAMemberError);
    await expect(resolveTenant(outsider.userId, orgA)).rejects.toBeInstanceOf(NotAMemberError);
    const ok = await resolveTenant(adminA.userId, orgA);
    expect(ok.membership.role).toBe("company_admin");
  });

  it("suspended membership cannot resolve a tenant", async () => {
    // a second admin must exist first: the DB refuses to leave an organisation without an active admin
    const second = await mk("secondadmin");
    await owner.query("INSERT INTO memberships (organisation_id,user_id,role) VALUES ($1,$2,'company_admin')", [orgA, second.userId]);
    await owner.query("UPDATE memberships SET status='suspended' WHERE organisation_id=$1 AND user_id=$2", [orgA, adminA.userId]);
    await expect(resolveTenant(adminA.userId, orgA)).rejects.toBeInstanceOf(NotAMemberError);
    await owner.query("UPDATE memberships SET status='active' WHERE organisation_id=$1 AND user_id=$2", [orgA, adminA.userId]);
  });

  it("company admin cannot write plans/prices (super admin only)", async () => {
    await withTenant({ userId: adminA.userId, organisationId: orgA, orgRole: "company_admin" }, async (tx) => {
      await expect(tx.query("INSERT INTO subscription_plans (key,name) VALUES ('evil','Evil')")).rejects.toThrow(/row-level security/);
    });
  });

  it("super admin sees all orgs but the policy depends on the DB flag, not the client", async () => {
    const sa = await mk("super");
    await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [sa.userId]);
    await withTenant({ userId: sa.userId, organisationId: null }, async (tx) => {
      const ids = (await tx.query("SELECT id FROM organisations")).rows.map((r) => r.id);
      expect(ids).toEqual(expect.arrayContaining([orgA, orgB]));
    });
    // a normal user claiming nothing special still cannot
    await withTenant({ userId: adminA.userId, organisationId: null }, async (tx) => {
      expect((await tx.query("SELECT id FROM organisations")).rows.map((r) => r.id)).toEqual([orgA]);
    });
  });

  it("audit log is append-only for the app role", async () => {
    await withTenant({ userId: adminA.userId, organisationId: orgA, orgRole: "company_admin" }, async (tx) => {
      expect((await tx.query("SELECT 1 FROM audit_logs WHERE action='organisation.created'")).rowCount).toBe(1);
      await expect(tx.query("DELETE FROM audit_logs")).rejects.toThrow(/permission denied/);
    });
    await withTenant({ userId: adminA.userId, organisationId: orgA, orgRole: "company_admin" }, async (tx) => {
      await expect(tx.query("UPDATE audit_logs SET action='x'")).rejects.toThrow(/permission denied/);
    });
  });

  it("tenant context does not leak across pooled connections", async () => {
    await withTenant({ userId: adminA.userId, organisationId: orgA, orgRole: "company_admin" }, async () => {});
    await withTenant({ userId: adminB.userId, organisationId: null }, async (tx) => {
      const r = await tx.query("SELECT current_setting('app.current_org', true) AS o");
      expect(r.rows[0].o).toBe("");
    });
  });
});
