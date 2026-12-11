import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { login, registerUser } from "../../src/modules/auth/auth";
import { requestPasswordReset, resetPassword } from "../../src/modules/auth/passwordReset";
import { acceptInvitation, createInvitation, revokeInvitation } from "../../src/modules/employees/invitations";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import { closeAppPool } from "../../src/db/pool";
import { ForbiddenError } from "../../src/modules/rbac/permissions";
import { resolveTenant, withTenant } from "../../src/modules/tenancy/withTenant";

const run = Date.now();
const PW = "correct horse battery staple";
const email = (t: string) => `${t}-${run}@example.test`;
let owner: pg.Client;
let admin: string, orgId: string, otherAdmin: string, otherOrg: string;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  admin = (await registerUser({ email: email("iadmin"), password: PW, fullName: "Admin" })).userId;
  otherAdmin = (await registerUser({ email: email("oadmin"), password: PW, fullName: "Other" })).userId;
  orgId = (await registerCompany(admin, { name: "Inv Org", licenceLimit: 2 })).organisationId;
  otherOrg = (await registerCompany(otherAdmin, { name: "Other Org" })).organisationId;
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

describe("password reset", () => {
  it("resets once, revokes sessions, invalidates the old password", async () => {
    const s = await login({ email: email("iadmin"), password: PW });
    const r = await requestPasswordReset(email("iadmin"));
    expect(r).not.toBeNull();
    await resetPassword(r!.token, "a brand new passphrase 123");
    await expect(login({ email: email("iadmin"), password: PW })).rejects.toThrow();
    await expect(login({ email: email("iadmin"), password: "a brand new passphrase 123" })).resolves.toBeTruthy();
    const left = await owner.query("SELECT 1 FROM sessions WHERE user_id=$1 AND token_hash IS NOT NULL AND id IS NOT NULL", [admin]);
    expect(left.rowCount).toBe(1); // only the session from the fresh login above; the pre-reset session is gone
    expect(s.token).toBeTruthy();
    await expect(resetPassword(r!.token, "yet another passphrase 456")).rejects.toMatchObject({ status: 400 });
  });
  it("gives nothing away for unknown emails and rejects weak/garbage tokens", async () => {
    expect(await requestPasswordReset(email("ghost"))).toBeNull();
    await expect(resetPassword("garbage", "a brand new passphrase 123")).rejects.toMatchObject({ status: 400 });
    const t = await requestPasswordReset(email("iadmin"));
    await expect(resetPassword(t!.token, "short")).rejects.toThrow();
  });
});

describe("invitations", () => {
  const ctx = () => ({ userId: admin, organisationId: orgId, orgRole: "company_admin" as const });

  it("employees cannot invite", async () => {
    await expect(createInvitation(ctx(), "employee", { email: email("x") })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("links an existing individual account without creating a duplicate; role stays employee", async () => {
    const emp = (await registerUser({ email: email("emp1"), password: PW, fullName: "Emp" })).userId;
    const inv = await createInvitation(ctx(), "company_admin", { email: email("emp1") });
    const stored = await owner.query("SELECT token_hash FROM invitations WHERE id=$1", [inv.invitationId]);
    expect(stored.rows[0].token_hash).not.toBe(inv.token);
    const { organisationId } = await acceptInvitation(emp, inv.token);
    expect(organisationId).toBe(orgId);
    expect((await owner.query("SELECT count(*)::int c FROM users WHERE lower(email)=$1", [email("emp1")])).rows[0].c).toBe(1);
    expect((await resolveTenant(emp, orgId)).membership.role).toBe("employee");
    await expect(acceptInvitation(emp, inv.token)).rejects.toMatchObject({ status: 400 }); // single use
  });

  it("duplicate pending invitation is rejected", async () => {
    await createInvitation(ctx(), "company_admin", { email: email("dup") });
    await expect(createInvitation(ctx(), "company_admin", { email: email("dup") })).rejects.toMatchObject({ status: 409 });
  });

  it("wrong account cannot accept someone else's invitation", async () => {
    const inv = await createInvitation(ctx(), "company_admin", { email: email("target") });
    const thief = (await registerUser({ email: email("thief"), password: PW, fullName: "T" })).userId;
    await expect(acceptInvitation(thief, inv.token)).rejects.toMatchObject({ status: 403 });
    await expect(acceptInvitation(thief, "bogus")).rejects.toMatchObject({ status: 400 });
  });

  it("enforces the licence limit (limit 2: admin + emp1 already used)", async () => {
    const late = (await registerUser({ email: email("late"), password: PW, fullName: "L" })).userId;
    const inv = await createInvitation(ctx(), "company_admin", { email: email("late") });
    await expect(acceptInvitation(late, inv.token)).rejects.toMatchObject({ status: 409 });
  });

  it("revoked and expired invitations cannot be accepted", async () => {
    const r = (await registerUser({ email: email("rev"), password: PW, fullName: "R" })).userId;
    const inv = await createInvitation(ctx(), "company_admin", { email: email("rev") });
    await revokeInvitation(ctx(), "company_admin", inv.invitationId);
    await expect(acceptInvitation(r, inv.token)).rejects.toMatchObject({ status: 400 });
    const e = await createInvitation({ userId: otherAdmin, organisationId: otherOrg, orgRole: "company_admin" as const }, "company_admin", { email: email("rev") });
    await owner.query("UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id=$1", [e.invitationId]);
    await expect(acceptInvitation(r, e.token)).rejects.toMatchObject({ status: 400 });
  });

  it("Org B admin cannot see or revoke Org A invitations", async () => {
    await withTenant({ userId: otherAdmin, organisationId: otherOrg, orgRole: "company_admin" as const }, async (tx) => {
      const rows = await tx.query("SELECT organisation_id FROM invitations");
      expect(rows.rows.every((x) => x.organisation_id === otherOrg)).toBe(true);
    });
    const mine = await owner.query("SELECT id FROM invitations WHERE organisation_id=$1 LIMIT 1", [orgId]);
    await expect(revokeInvitation({ userId: otherAdmin, organisationId: otherOrg, orgRole: "company_admin" as const }, "company_admin", mine.rows[0].id))
      .rejects.toMatchObject({ status: 404 });
  });
});
