import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerUser } from "../../src/modules/auth/auth";
import { closeAppPool } from "../../src/db/pool";
import { exportMembersCsv, previewImport, runImport } from "../../src/modules/employees/bulkInvites";
import { createInvitation, listInvitations, recordSendResult, resendInvitation, acceptInvitation } from "../../src/modules/employees/invitations";
import { licenceSummary, listMembers, reactivateMember, removeMember, setMemberDepartment, setMemberRole, suspendMember } from "../../src/modules/employees/members";
import { createDepartment, deleteDepartment, listDepartments, renameDepartment } from "../../src/modules/organisations/departments";
import { createOffice, deleteOffice, listOffices, updateOffice } from "../../src/modules/organisations/offices";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import { ForbiddenError } from "../../src/modules/rbac/permissions";
import { resolveTenant, withTenant, type TenantContext } from "../../src/modules/tenancy/withTenant";

const run = Date.now();
const PW = "correct horse battery staple";
const em = (t: string) => `${t}-${run}@example.test`;
let owner: pg.Client;

interface Org { admin: string; orgId: string; ctx: TenantContext }
async function makeOrg(tag: string, planKey: string, licences: number): Promise<Org> {
  const admin = (await registerUser({ email: em(`${tag}-admin`), password: PW, fullName: `${tag} Admin` })).userId;
  const { organisationId } = await registerCompany(admin, { name: `${tag} Co`, planKey, licenceLimit: licences });
  return { admin, orgId: organisationId, ctx: (await resolveTenant(admin, organisationId)).ctx };
}
/** Adds an employee through the real invitation flow. */
async function addEmployee(o: Org, tag: string, name = tag): Promise<{ userId: string; ctx: TenantContext }> {
  const userId = (await registerUser({ email: em(tag), password: PW, fullName: name })).userId;
  const inv = await createInvitation(o.ctx, "company_admin", { email: em(tag) });
  await acceptInvitation(userId, inv.token);
  return { userId, ctx: (await resolveTenant(userId, o.orgId)).ctx };
}
const membershipOf = async (orgId: string, userId: string) =>
  (await owner.query("SELECT id FROM memberships WHERE organisation_id=$1 AND user_id=$2", [orgId, userId])).rows[0].id as string;

let biz: Org, starter: Org, ent: Org;
beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  biz = await makeOrg("biz", "business", 4);
  starter = await makeOrg("starter", "starter", 5);
  ent = await makeOrg("ent", "enterprise", 5);
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

describe("member management", () => {
  it("lists account-level info only and shows departments", async () => {
    const e = await addEmployee(biz, "m1", "Mia One");
    const list = await listMembers(biz.ctx, "company_admin");
    const mia = list.find((m) => m.email === em("m1"))!;
    expect(mia).toMatchObject({ fullName: "Mia One", role: "employee", status: "active", holdsLicence: true });
    expect(Object.keys(mia).sort()).toEqual(["department", "departmentId", "email", "fullName", "holdsLicence", "joinedAt", "membershipId", "role", "status"]);
    expect(e.userId).toBeTruthy();
  });

  it("employees cannot list members (app RBAC) nor read them (RLS)", async () => {
    const e = await addEmployee(biz, "m2");
    await expect(listMembers(e.ctx, "employee")).rejects.toBeInstanceOf(ForbiddenError);
    await withTenant(e.ctx, async (tx) => {
      expect((await tx.query("SELECT id FROM users")).rows.map((r) => r.id)).toEqual([e.userId]); // only self
      const m = await tx.query("SELECT user_id FROM memberships");
      expect(m.rows.every((r) => r.user_id === e.userId)).toBe(true);
      expect((await tx.query("SELECT 1 FROM invitations")).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM subscriptions")).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM audit_logs")).rowCount).toBe(0);
      await expect(tx.query("UPDATE memberships SET status='suspended' WHERE user_id <> $1", [e.userId])).resolves.toMatchObject({ rowCount: 0 });
      await expect(tx.query("INSERT INTO departments (organisation_id,name) VALUES ($1,'sneaky')", [biz.orgId])).rejects.toThrow(/row-level security/);
    });
  });

  it("the app role can never read password hashes", async () => {
    await withTenant(biz.ctx, async (tx) => {
      await expect(tx.query("SELECT password_hash FROM users")).rejects.toThrow(/permission denied/);
    });
  });

  it("suspend frees a licence, reactivate needs capacity, remove ends membership", async () => {
    // biz has 4 licences: admin + m1 + m2 = 3 used
    const e = await addEmployee(biz, "m3");
    expect((await licenceSummary(biz.ctx, "company_admin")).available).toBe(0);
    const id = await membershipOf(biz.orgId, e.userId);
    await suspendMember(biz.ctx, "company_admin", id);
    expect((await licenceSummary(biz.ctx, "company_admin")).available).toBe(1);
    await expect(resolveTenant(e.userId, biz.orgId)).rejects.toThrow(/Not an active member/);
    await reactivateMember(biz.ctx, "company_admin", id);
    expect((await licenceSummary(biz.ctx, "company_admin")).available).toBe(0);
    // fill: suspend again, let someone else take the seat, then reactivation must fail
    await suspendMember(biz.ctx, "company_admin", id);
    await addEmployee(biz, "m4");
    await expect(reactivateMember(biz.ctx, "company_admin", id)).rejects.toMatchObject({ status: 409 });
    await removeMember(biz.ctx, "company_admin", id);
    expect((await listMembers(biz.ctx, "company_admin")).some((m) => m.membershipId === id)).toBe(false);
    // the person account survives removal
    expect((await owner.query("SELECT 1 FROM users WHERE id=$1", [e.userId])).rowCount).toBe(1);
  });

  it("an admin cannot suspend or remove themselves; the last admin cannot be demoted", async () => {
    const self = await membershipOf(biz.orgId, biz.admin);
    await expect(suspendMember(biz.ctx, "company_admin", self)).rejects.toMatchObject({ status: 409 });
    await expect(removeMember(biz.ctx, "company_admin", self)).rejects.toMatchObject({ status: 409 });
    await expect(setMemberRole(biz.ctx, "company_admin", self, "employee")).rejects.toMatchObject({ status: 409 });
  });

  it("the database blocks removing the last active admin even if app checks are bypassed", async () => {
    await expect(owner.query("UPDATE memberships SET status='removed' WHERE organisation_id=$1 AND role='company_admin'", [starter.orgId]))
      .rejects.toThrow(/last_admin/);
    await expect(owner.query("DELETE FROM memberships WHERE organisation_id=$1 AND role='company_admin'", [starter.orgId]))
      .rejects.toThrow(/last_admin/);
  });

  it("promoting a second admin allows the first to be demoted by them", async () => {
    const e = await addEmployee(ent, "p1");
    const eid = await membershipOf(ent.orgId, e.userId);
    await setMemberRole(ent.ctx, "company_admin", eid, "company_admin");
    const e2 = (await resolveTenant(e.userId, ent.orgId)).ctx;
    await setMemberRole(e2, "company_admin", await membershipOf(ent.orgId, ent.admin), "employee");
    expect((await resolveTenant(ent.admin, ent.orgId)).membership.role).toBe("employee");
  });

  it("department assignment works and is tenant-scoped", async () => {
    const d = await createDepartment(biz.ctx, "company_admin", "Engineering");
    const other = await createDepartment(starter.ctx, "company_admin", "Elsewhere");
    const m = await membershipOf(biz.orgId, (await owner.query("SELECT id FROM users WHERE lower(email)=$1", [em("m1")])).rows[0].id);
    await setMemberDepartment(biz.ctx, "company_admin", m, d.id);
    expect((await listMembers(biz.ctx, "company_admin")).find((x) => x.membershipId === m)?.department).toBe("Engineering");
    await expect(setMemberDepartment(biz.ctx, "company_admin", m, other.id)).rejects.toMatchObject({ status: 404 });
  });

  it("cross-tenant: Org A admin cannot act on Org B members", async () => {
    const victim = await membershipOf(starter.orgId, starter.admin);
    await expect(suspendMember(biz.ctx, "company_admin", victim)).rejects.toMatchObject({ status: 404 });
    expect((await listMembers(biz.ctx, "company_admin")).some((m) => m.email === em("starter-admin"))).toBe(false);
  });
});

describe("departments and offices", () => {
  it("department CRUD, duplicate names, delete keeps members", async () => {
    const a = await createDepartment(starter.ctx, "company_admin", "Ops");
    await expect(createDepartment(starter.ctx, "company_admin", "Ops")).rejects.toMatchObject({ status: 409 });
    await renameDepartment(starter.ctx, "company_admin", a.id, "Operations");
    expect((await listDepartments(starter.ctx)).map((d) => d.name)).toContain("Operations");
    await deleteDepartment(starter.ctx, "company_admin", a.id);
    expect((await listDepartments(starter.ctx)).map((d) => d.name)).not.toContain("Operations");
  });

  it("office CRUD with validation", async () => {
    const o = await createOffice(starter.ctx, "company_admin", { name: "HQ", address: "1 Canada Square, London", defaultArrivalTime: "09:00", workingDays: [1, 2, 3, 4, 5] });
    await expect(createOffice(starter.ctx, "company_admin", { name: "", address: "x" })).rejects.toThrow();
    await expect(updateOffice(starter.ctx, "company_admin", o.id, { name: "HQ", address: "x", defaultArrivalTime: "25:99" })).rejects.toThrow();
    await updateOffice(starter.ctx, "company_admin", o.id, { name: "HQ Renamed", address: "1 Canada Square, London", workingDays: [1, 2, 3] });
    expect((await listOffices(starter.ctx))[0]).toMatchObject({ name: "HQ Renamed", workingDays: [1, 2, 3] });
  });

  it("a second office needs the multiple_offices entitlement (starter: no, enterprise: yes)", async () => {
    await expect(createOffice(starter.ctx, "company_admin", { name: "Second", address: "2 Some Street" })).rejects.toMatchObject({ status: 402 });
    await createOffice(ent.ctx, "company_admin", { name: "A", address: "1 Some Street" });
    await expect(createOffice(ent.ctx, "company_admin", { name: "B", address: "2 Some Street" })).resolves.toBeTruthy();
  });

  it("employees can read offices but not change them; other orgs cannot see them", async () => {
    const e = await addEmployee(starter, "off1");
    expect((await listOffices(e.ctx)).length).toBe(1);
    await expect(createOffice(e.ctx, "employee", { name: "X", address: "1 Some Street" })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await listOffices(biz.ctx)).map((o) => o.name)).not.toContain("HQ Renamed");
    const [first] = await listOffices(starter.ctx);
    await expect(deleteOffice(biz.ctx, "company_admin", first!.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe("invitation delivery tracking and resend", () => {
  it("tracks sent/failed, resend rotates the token and old link dies", async () => {
    const inv = await createInvitation(biz.ctx, "company_admin", { email: em("track") });
    await recordSendResult(biz.ctx, inv.invitationId, false, "smtp down");
    let row = (await listInvitations(biz.ctx, "company_admin")).find((i) => i.id === inv.invitationId)!;
    expect(row).toMatchObject({ status: "pending", sendStatus: "failed", resendCount: 0 });
    const again = await resendInvitation(biz.ctx, "company_admin", inv.invitationId);
    expect(again.token).not.toBe(inv.token);
    await recordSendResult(biz.ctx, inv.invitationId, true);
    row = (await listInvitations(biz.ctx, "company_admin")).find((i) => i.id === inv.invitationId)!;
    expect(row).toMatchObject({ sendStatus: "sent", resendCount: 1 });
    const user = (await registerUser({ email: em("track"), password: PW, fullName: "T" })).userId;
    await expect(acceptInvitation(user, inv.token)).rejects.toMatchObject({ status: 400 }); // old token
    await expect(resendInvitation(starter.ctx, "company_admin", inv.invitationId)).rejects.toMatchObject({ status: 404 }); // other tenant
  });
});

describe("bulk CSV import", () => {
  it("is blocked on a plan without bulk_invites", async () => {
    await expect(previewImport(starter.ctx, "company_admin", "email\na@x.test")).rejects.toMatchObject({ status: 402 });
  });

  it("previews without writing, then imports; skips duplicates/members; creates departments; reports failures", async () => {
    const member = em("m1"); // existing member of biz
    const csv = `email,department\nnew1-${run}@example.test,Sales\nnew2-${run}@example.test,Sales\nbad-email,Sales\nnew1-${run}@example.test,Ops\n${member},Sales\nnew3-${run}@example.test,\n`;
    const before = (await owner.query("SELECT count(*)::int n FROM invitations WHERE organisation_id=$1", [biz.orgId])).rows[0].n;
    const preview = await previewImport(biz.ctx, "company_admin", csv);
    expect(preview.counts).toMatchObject({ valid: 3, invalid_email: 1, duplicate_in_file: 1, already_member: 1 });
    expect(preview.departmentsToCreate).toEqual(["Sales"]);
    expect((await owner.query("SELECT count(*)::int n FROM invitations WHERE organisation_id=$1", [biz.orgId])).rows[0].n).toBe(before);
    expect((await owner.query("SELECT 1 FROM departments WHERE organisation_id=$1 AND name='Sales'", [biz.orgId])).rowCount).toBe(0);

    const sent: string[] = [];
    const { outcomes } = await runImport(biz.ctx, "company_admin", csv, async ({ email, token }) => {
      if (email.startsWith("new2")) throw new Error("provider rejected");
      expect(token.length).toBeGreaterThan(20);
      sent.push(email);
    });
    expect(sent.sort()).toEqual([`new1-${run}@example.test`, `new3-${run}@example.test`]);
    expect(outcomes.filter((o) => o.outcome === "send_failed").map((o) => o.email)).toEqual([`new2-${run}@example.test`]);
    expect(outcomes.filter((o) => o.outcome === "skipped")).toHaveLength(3);
    const invs = await listInvitations(biz.ctx, "company_admin");
    expect(invs.find((i) => i.email === `new1-${run}@example.test`)).toMatchObject({ sendStatus: "sent", department: "Sales" });
    expect(invs.find((i) => i.email === `new2-${run}@example.test`)).toMatchObject({ sendStatus: "failed" });

    // re-importing the same file now flags everything as already invited
    const again = await previewImport(biz.ctx, "company_admin", csv);
    expect(again.counts.valid).toBe(0);
  });

  it("employees cannot import", async () => {
    const e = await addEmployee(ent, "imp1");
    await expect(previewImport(e.ctx, "employee", "email\na@x.test")).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("export", () => {
  it("contains account + licence info only, is audit-logged, and neutralises formulas in names", async () => {
    await addEmployee(ent, "exp1", "=cmd|' /C calc'!A0");
    const csv = await exportMembersCsv(ent.ctx, "company_admin");
    const [header, ...rows] = csv.trim().split("\r\n");
    expect(header).toBe("name,email,role,status,department,licence,joined");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(csv).toContain("'=cmd");
    expect(csv).not.toMatch(/address|route|journey|routine/i);
    expect((await owner.query("SELECT 1 FROM audit_logs WHERE organisation_id=$1 AND action='members.exported'", [ent.orgId])).rowCount).toBe(1);
    await expect(exportMembersCsv(biz.ctx, "employee")).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("privacy: personal commute data is invisible to admins", () => {
  it("company admin and super admin cannot read an employee's commute profile or preferences", async () => {
    const e = await addEmployee(starter, "priv1");
    await withTenant(e.ctx, async (tx) => {
      await tx.query("INSERT INTO commute_profiles (user_id, home_address) VALUES ($1,'1 Secret Lane')", [e.userId]);
      await tx.query("INSERT INTO notification_preferences (user_id, whatsapp_number) VALUES ($1,'+440000000000')", [e.userId]);
    });
    await withTenant(starter.ctx, async (tx) => {
      expect((await tx.query("SELECT 1 FROM commute_profiles")).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM notification_preferences")).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM consents")).rowCount).toBe(0);
      await expect(tx.query("UPDATE commute_profiles SET home_address='x'")).resolves.toMatchObject({ rowCount: 0 });
    });
    const sa = (await registerUser({ email: em("priv-super"), password: PW, fullName: "S" })).userId;
    await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [sa]);
    await withTenant({ userId: sa, organisationId: null }, async (tx) => {
      expect((await tx.query("SELECT 1 FROM commute_profiles")).rowCount).toBe(0);
    });
    await withTenant(e.ctx, async (tx) => {
      expect((await tx.query("SELECT home_address FROM commute_profiles")).rows[0].home_address).toBe("1 Secret Lane");
      expect((await tx.query("SELECT kind FROM consents")).rows.map((r) => r.kind)).toContain("org_membership_privacy_notice");
    });
  });
});
