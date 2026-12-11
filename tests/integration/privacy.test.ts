import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sendAnnouncement } from "../../src/modules/alerts/announcements";
import { login, registerUser, resolveSession, sha256 } from "../../src/modules/auth/auth";
import { requestPasswordReset, resetPassword } from "../../src/modules/auth/passwordReset";
import { closeAppPool } from "../../src/db/pool";
import { acceptInvitation, createInvitation } from "../../src/modules/employees/invitations";
import { listMembers, setMemberRole } from "../../src/modules/employees/members";
import { enqueueAll } from "../../src/modules/notifications/queue";
import { saveStep } from "../../src/modules/onboarding/profile";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import {
  changePassword, deleteMyAccount, exportMyData, getConsents, leaveOrganisation, retentionConfig, runRetention, updateName, withdrawConsent,
} from "../../src/modules/privacy/account";
import { resolveTenant, withTenant, type TenantContext } from "../../src/modules/tenancy/withTenant";

const run = Date.now();
const PW = "correct horse battery staple";
const em = (t: string) => `pv-${t}-${run}@example.test`;
const SECRET_HOME = "42 Private Crescent, London N1 9GU";
let owner: pg.Client;

interface Org { id: string; admin: string; ctx: TenantContext }
async function makeOrg(tag: string): Promise<Org> {
  const admin = (await registerUser({ email: em(`${tag}-admin`), password: PW, fullName: `Admin ${tag}` })).userId;
  const { organisationId } = await registerCompany(admin, { name: `${tag} Co`, planKey: "business", licenceLimit: 20 });
  return { id: organisationId, admin, ctx: (await resolveTenant(admin, organisationId)).ctx };
}
async function onboard(id: string, o: { whatsapp?: boolean; alerts?: boolean; home?: string } = {}) {
  await saveStep(id, "home", { homeAddress: o.home ?? SECRET_HOME });
  await saveStep(id, "workplace", { workAddress: "1 Canada Square, London E14 5AB" });
  await saveStep(id, "transport", { modes: ["underground"] });
  await saveStep(id, "schedule", { workingDays: [1, 2, 3, 4, 5], arrivalTime: "09:00", maxWalkMinutes: 15, bufferMinutes: 10 });
  await saveStep(id, "notifications", { inapp: true, email: true, whatsapp: !!o.whatsapp, whatsappNumber: o.whatsapp ? "+447700900123" : undefined, whatsappConsent: !!o.whatsapp, workplaceAlerts: o.alerts ?? true });
  await saveStep(id, "finish", {});
}
async function member(o: Org, tag: string, opts: { onboard?: boolean; whatsapp?: boolean; alerts?: boolean; home?: string } = {}) {
  const email = em(tag);
  const id = (await registerUser({ email, password: PW, fullName: `Person ${tag}` })).userId;
  await acceptInvitation(id, (await createInvitation(o.ctx, "company_admin", { email })).token);
  if (opts.onboard !== false) await onboard(id, opts);
  return { id, email };
}
const activeCount = async (orgId: string) => (await owner.query("SELECT count(*)::int n FROM memberships WHERE organisation_id=$1 AND status='active'", [orgId])).rows[0].n as number;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

describe("data export (access / portability)", () => {
  it("contains everything held about the person, and nothing secret or belonging to anyone else", async () => {
    const o = await makeOrg("exp");
    const a = await member(o, "exp-a", { whatsapp: true });
    const b = await member(o, "exp-b", { home: "99 Someone Elses Road, Leeds LS1 4AP" });
    await owner.query("INSERT INTO commute_lines (user_id, provider, line_id) VALUES ($1,'tfl','jubilee')", [a.id]);
    await enqueueAll([{ userId: a.id, kind: "incident", title: "Jubilee: Severe Delays", body: "Signal failure", dedupeKey: `exp-${run}`, channels: { inapp: true, email: false, whatsapp: false } }]);
    await login({ email: a.email, password: PW }); // a signed-in session
    const d = await exportMyData(a.id);
    const json = JSON.stringify(d);

    expect(d.account).toMatchObject({ email: a.email, fullName: "Person exp-a" });
    expect(d.organisationMemberships).toEqual([expect.objectContaining({ organisation: "exp Co", role: "employee", status: "active" })]);
    expect(d.commuteProfile).toMatchObject({ home_address: SECRET_HOME, work_address: "1 Canada Square, London E14 5AB", arrival_time: "09:00:00" });
    expect(d.commuteLines).toEqual([{ provider: "tfl", lineId: "jubilee" }]);
    expect(d.notificationPreferences).toMatchObject({ channel_whatsapp: true, whatsapp_number: "+447700900123" });
    const kinds = (d.consents as { kind: string }[]).map((c) => c.kind);
    expect(kinds).toEqual(expect.arrayContaining(["org_membership_privacy_notice", "whatsapp_messages", "workplace_alerts_opt_in"]));
    expect((d.notifications as { title: string }[]).map((n) => n.title)).toContain("Jubilee: Severe Delays");
    expect((d.activityYouPerformed as { action: string }[]).map((x) => x.action)).toContain("invitation.accepted");
    expect((d.signedInSessions as unknown[]).length).toBeGreaterThanOrEqual(1);

    // never secrets, never other people
    expect(json).not.toMatch(/argon2|password_hash|token_hash/i);
    for (const t of (await owner.query("SELECT token_hash FROM sessions WHERE user_id=$1", [a.id])).rows) expect(json).not.toContain(t.token_hash);
    expect(json).not.toContain(b.email);
    expect(json).not.toContain("Someone Elses Road");
    expect(json).not.toContain(o.admin);
    expect(typeof JSON.parse(json)).toBe("object");
  });

  it("is audit-logged without personal content, and no one else can export my data", async () => {
    const o = await makeOrg("exp2");
    const a = await member(o, "exp2-a");
    const b = await member(o, "exp2-b");
    await exportMyData(a.id);
    const rows = (await owner.query("SELECT metadata FROM audit_logs WHERE actor_user_id=$1 AND action='account.data_exported'", [a.id])).rows;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0].metadata)).toBe("{}");
    await expect(withTenant({ userId: b.id, organisationId: null }, (tx) => tx.query("SELECT account_export($1)", [a.id]))).rejects.toThrow(/forbidden/);
    await expect(withTenant(o.ctx, (tx) => tx.query("SELECT account_export($1)", [a.id]))).rejects.toThrow(/forbidden/); // not even an org admin
  });
});

describe("profile and password", () => {
  it("updates the name, cleaning control characters, rejecting empty or oversized", async () => {
    const id = (await registerUser({ email: em("name"), password: PW, fullName: "Old Name" })).userId;
    await updateName(id, `New${String.fromCharCode(0)}${String.fromCharCode(10)} Name`);
    expect((await owner.query("SELECT full_name FROM users WHERE id=$1", [id])).rows[0].full_name).toBe("New Name");
    await expect(updateName(id, "   ")).rejects.toThrow();
    await expect(updateName(id, "x".repeat(121))).rejects.toThrow();
  });

  it("password change needs the current password, enforces policy, signs out other sessions and burns reset links", async () => {
    const email = em("pw");
    const id = (await registerUser({ email, password: PW, fullName: "Pw" })).userId;
    const keep = await login({ email, password: PW });
    const other1 = await login({ email, password: PW });
    const other2 = await login({ email, password: PW });
    const reset = await requestPasswordReset(email);

    await expect(changePassword(id, "wrong password!!", "another long passphrase 1", sha256(keep.token))).rejects.toMatchObject({ status: 403 });
    await expect(changePassword(id, PW, "short", sha256(keep.token))).rejects.toThrow();
    await expect(changePassword(id, PW, PW, sha256(keep.token))).rejects.toMatchObject({ status: 400 });

    await changePassword(id, PW, "another long passphrase 1", sha256(keep.token));
    expect((await resolveSession(keep.token))?.userId).toBe(id);  // the current session survives
    expect(await resolveSession(other1.token)).toBeNull();        // all others are signed out
    expect(await resolveSession(other2.token)).toBeNull();
    await expect(login({ email, password: PW })).rejects.toMatchObject({ status: 401 });
    await expect(login({ email, password: "another long passphrase 1" })).resolves.toBeTruthy();
    await expect(resetPassword(reset!.token, "yet another passphrase 22")).rejects.toMatchObject({ status: 400 }); // old reset link is dead
  });

  it("the database refuses to hand password hashes or change passwords for someone else", async () => {
    const a = (await registerUser({ email: em("pw-a"), password: PW, fullName: "A" })).userId;
    const b = (await registerUser({ email: em("pw-b"), password: PW, fullName: "B" })).userId;
    await expect(withTenant({ userId: b, organisationId: null }, (tx) => tx.query("SELECT auth_get_own_password_hash($1)", [a]))).rejects.toThrow(/forbidden/);
    await expect(withTenant({ userId: b, organisationId: null }, (tx) => tx.query("SELECT auth_change_password($1,'x',NULL)", [a]))).rejects.toThrow(/forbidden/);
  });
});

describe("consent history and withdrawal", () => {
  it("every grant and withdrawal is recorded; state reflects reality; withdrawing is immediate and idempotent", async () => {
    const o = await makeOrg("con");
    const a = await member(o, "con-a", { whatsapp: true, alerts: true });
    await owner.query("UPDATE commute_profiles SET live_planning_consent_at = now() WHERE user_id=$1", [a.id]);
    let c = await getConsents(a.id);
    expect(c.state).toEqual({ livePlanning: true, whatsapp: true, workplaceAlerts: true, routineLearning: false });
    expect(c.history.map((h) => h.kind)).toEqual(expect.arrayContaining(["org_membership_privacy_notice", "whatsapp_messages", "workplace_alerts_opt_in"]));
    expect(c.history.every((h) => h.label.length > 5)).toBe(true);

    for (const w of ["live_planning", "whatsapp", "workplace_alerts"] as const) await withdrawConsent(a.id, w);
    c = await getConsents(a.id);
    expect(c.state).toEqual({ livePlanning: false, whatsapp: false, workplaceAlerts: false, routineLearning: false });
    expect(c.history.map((h) => h.kind)).toEqual(expect.arrayContaining(["tfl_journey_planner_postcodes_withdrawn", "whatsapp_messages_withdrawn", "workplace_alerts_opt_out"]));
    const prefs = (await owner.query("SELECT whatsapp_number, whatsapp_consent_at FROM notification_preferences WHERE user_id=$1", [a.id])).rows[0];
    expect(prefs).toEqual({ whatsapp_number: null, whatsapp_consent_at: null }); // the number itself is erased, not just flagged

    const before = c.history.length;
    for (const w of ["live_planning", "whatsapp", "workplace_alerts"] as const) await withdrawConsent(a.id, w); // again
    expect((await getConsents(a.id)).history).toHaveLength(before);
  });

  it("withdrawing workplace-alert consent really stops office alerts", async () => {
    const o = await makeOrg("con2");
    const people = [];
    for (const x of ["a", "b", "c", "d", "e", "f"]) people.push(await member(o, `con2-${x}`));
    await withdrawConsent(people[5]!.id, "workplace_alerts");
    const r = await sendAnnouncement(o.ctx, "company_admin", { title: "t", body: "b" }, new Date(), "http://app.test", "tfl");
    expect(r.audience).toBe(5);
    expect((await owner.query("SELECT 1 FROM notifications WHERE user_id=$1 AND kind='announcement'", [people[5]!.id])).rowCount).toBe(0);
  });

  it("consent history is private to its owner", async () => {
    const o = await makeOrg("con3");
    const a = await member(o, "con3-a");
    await withTenant(o.ctx, async (tx) => expect((await tx.query("SELECT 1 FROM consents WHERE user_id=$1", [a.id])).rowCount).toBe(0));
    await expect(withTenant(o.ctx, (tx) => tx.query("DELETE FROM consents"))).rejects.toThrow(/permission denied/); // append-only
  });
});

describe("leaving an organisation", () => {
  it("frees the licence, keeps the person's own data (office becomes their work address), stops workplace alerts", async () => {
    const o = await makeOrg("lv");
    const office = (await withTenant(o.ctx, async (tx) => (await tx.query("INSERT INTO offices (organisation_id, name, address) VALUES ($1,'HQ','10 Downing Street, London SW1A 2AA') RETURNING id", [o.id])).rows[0].id)) as string;
    const people = [];
    for (const x of ["a", "b", "c", "d", "e", "f"]) people.push(await member(o, `lv-${x}`));
    const leaver = people[0]!;
    await owner.query("UPDATE commute_profiles SET office_id=$2, organisation_id=$3, work_address=NULL WHERE user_id=$1", [leaver.id, office, o.id]);
    const before = await activeCount(o.id);

    await leaveOrganisation(leaver.id, o.id);
    expect(await activeCount(o.id)).toBe(before - 1);
    expect((await owner.query("SELECT status FROM memberships WHERE user_id=$1 AND organisation_id=$2", [leaver.id, o.id])).rows[0].status).toBe("removed");
    const p = (await owner.query("SELECT home_address, work_address, office_id, organisation_id FROM commute_profiles WHERE user_id=$1", [leaver.id])).rows[0];
    expect(p).toMatchObject({ home_address: SECRET_HOME, work_address: "10 Downing Street, London SW1A 2AA", office_id: null, organisation_id: null });
    expect((await listMembers(o.ctx, "company_admin")).some((m) => m.email === leaver.email)).toBe(false);
    expect((await owner.query("SELECT kind FROM consents WHERE user_id=$1 AND kind='org_membership_left'", [leaver.id])).rowCount).toBe(1);
    expect((await owner.query("SELECT 1 FROM audit_logs WHERE organisation_id=$1 AND action='member.left'", [o.id])).rowCount).toBe(1);

    const r = await sendAnnouncement(o.ctx, "company_admin", { title: "after", body: "b" }, new Date(), "http://app.test", "tfl");
    expect(r.audience).toBe(5); // the leaver no longer receives workplace alerts
    expect((await owner.query("SELECT 1 FROM notifications WHERE user_id=$1 AND kind='announcement'", [leaver.id])).rowCount).toBe(0);
    await expect(leaveOrganisation(leaver.id, o.id)).rejects.toMatchObject({ status: 404 }); // cannot leave twice
  });

  it("the sole administrator cannot leave; with a second admin they can", async () => {
    const o = await makeOrg("lv2");
    const other = await member(o, "lv2-b");
    await expect(leaveOrganisation(o.admin, o.id)).rejects.toMatchObject({ status: 409 });
    await expect(leaveOrganisation(o.admin, o.id)).rejects.toThrow(/only administrator/);
    await setMemberRole(o.ctx, "company_admin", (await owner.query("SELECT id FROM memberships WHERE user_id=$1 AND organisation_id=$2", [other.id, o.id])).rows[0].id, "company_admin");
    await expect(leaveOrganisation(o.admin, o.id)).resolves.toBeUndefined();
    expect((await owner.query("SELECT status FROM memberships WHERE user_id=$1 AND organisation_id=$2", [o.admin, o.id])).rows[0].status).toBe("removed");
  });

  it("cannot leave an organisation you are not in, nor pass garbage; a former member can be re-invited", async () => {
    const o1 = await makeOrg("lv3");
    const o2 = await makeOrg("lv3b");
    const p = await member(o1, "lv3-p");
    await expect(leaveOrganisation(p.id, o2.id)).rejects.toMatchObject({ status: 404 });
    await expect(leaveOrganisation(p.id, "not-a-uuid")).rejects.toMatchObject({ status: 404 });
    await leaveOrganisation(p.id, o1.id);
    await acceptInvitation(p.id, (await createInvitation(o1.ctx, "company_admin", { email: p.email })).token);
    expect((await resolveTenant(p.id, o1.id)).membership.role).toBe("employee");
  });
});

describe("account erasure", () => {
  /** Every table that has a foreign key to users must hold no row for the erased person. Discovered from the catalogue, so it also covers tables added later. */
  async function referencesTo(userId: string) {
    const fks = (await owner.query(
      `SELECT conrelid::regclass::text AS tbl, a.attname AS col FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass`)).rows as { tbl: string; col: string }[];
    const left: string[] = [];
    for (const f of fks) {
      const n = (await owner.query(`SELECT count(*)::int n FROM ${f.tbl} WHERE ${f.col} = $1`, [userId])).rows[0].n as number;
      if (n > 0) left.push(`${f.tbl}.${f.col}=${n}`);
    }
    return { checked: fks.length, left };
  }

  it("needs the typed phrase AND the correct password; a wrong attempt deletes nothing", async () => {
    const o = await makeOrg("del");
    const a = await member(o, "del-a");
    await expect(deleteMyAccount(a.id, { password: PW, confirm: "delete" })).rejects.toMatchObject({ status: 400 });
    await expect(deleteMyAccount(a.id, { password: PW, confirm: "" })).rejects.toMatchObject({ status: 400 });
    await expect(deleteMyAccount(a.id, { password: "wrong password!!", confirm: "DELETE" })).rejects.toMatchObject({ status: 403 });
    expect((await owner.query("SELECT 1 FROM users WHERE id=$1", [a.id])).rowCount).toBe(1);
  });

  it("erases the person and EVERYTHING keyed to them; frees the licence and email; anonymises what the org keeps; keeps the org's other data", async () => {
    const o = await makeOrg("del2");
    const a = await member(o, "del2-a", { whatsapp: true });
    const bystander = await member(o, "del2-b");
    await owner.query("INSERT INTO commute_lines (user_id, provider, line_id) VALUES ($1,'tfl','jubilee')", [a.id]);
    await enqueueAll([{ userId: a.id, kind: "incident", title: "x", body: "y", dedupeKey: `del-${run}`, channels: { inapp: true, email: true, whatsapp: false } }]);
    const s = await login({ email: a.email, password: PW });
    await exportMyData(a.id); // creates an audit row with this actor
    const orgInvoicesBefore = (await owner.query("SELECT count(*)::int n FROM invoices WHERE organisation_id=$1", [o.id])).rows[0].n;
    const activeBefore = await activeCount(o.id);

    await deleteMyAccount(a.id, { password: PW, confirm: "DELETE" });

    const refs = await referencesTo(a.id);
    expect(refs.checked).toBeGreaterThanOrEqual(10); // sessions, memberships, commute_*, notification*, consents, notifications, audit, invitations, ...
    expect(refs.left).toEqual([]);
    expect((await owner.query("SELECT 1 FROM users WHERE id=$1 OR lower(email)=$2", [a.id, a.email.toLowerCase()])).rowCount).toBe(0);
    expect(await resolveSession(s.token)).toBeNull();
    expect(await activeCount(o.id)).toBe(activeBefore - 1);                                  // licence freed
    expect((await owner.query("SELECT 1 FROM invitations WHERE lower(email)=$1", [a.email.toLowerCase()])).rowCount).toBe(0); // org's invitation record no longer holds their email
    expect((await owner.query("SELECT email FROM invitations WHERE email LIKE 'erased-%@invalid.example' AND organisation_id=$1", [o.id])).rowCount).toBe(1);
    // audit trail survives, but without the person
    const audit = await owner.query("SELECT actor_user_id FROM audit_logs WHERE organisation_id=$1 AND action IN ('member.account_erased','invitation.accepted','invitation.created')", [o.id]);
    expect(audit.rows.some((r) => r.actor_user_id === a.id)).toBe(false);
    expect((await owner.query("SELECT 1 FROM audit_logs WHERE organisation_id=$1 AND action='member.account_erased'", [o.id])).rowCount).toBe(1);
    // the organisation and its other people are untouched
    expect((await owner.query("SELECT count(*)::int n FROM invoices WHERE organisation_id=$1", [o.id])).rows[0].n).toBe(orgInvoicesBefore);
    expect((await resolveTenant(bystander.id, o.id)).membership.role).toBe("employee");
    // and the address can be used again
    await expect(registerUser({ email: a.email, password: PW, fullName: "Someone new" })).resolves.toBeTruthy();
  });

  it("works for an individual with no organisation", async () => {
    const id = (await registerUser({ email: em("solo"), password: PW, fullName: "Solo" })).userId;
    await onboard(id);
    await deleteMyAccount(id, { password: PW, confirm: "DELETE" });
    expect((await referencesTo(id)).left).toEqual([]);
  });

  it("the sole administrator is refused (nothing deleted); after handing over, deletion works", async () => {
    const o = await makeOrg("del3");
    const b = await member(o, "del3-b");
    await expect(deleteMyAccount(o.admin, { password: PW, confirm: "DELETE" })).rejects.toMatchObject({ status: 409 });
    expect((await owner.query("SELECT 1 FROM users WHERE id=$1", [o.admin])).rowCount).toBe(1);
    await setMemberRole(o.ctx, "company_admin", (await owner.query("SELECT id FROM memberships WHERE user_id=$1 AND organisation_id=$2", [b.id, o.id])).rows[0].id, "company_admin");
    await deleteMyAccount(o.admin, { password: PW, confirm: "DELETE" });
    expect((await referencesTo(o.admin)).left).toEqual([]);
    expect((await owner.query("SELECT count(*)::int n FROM memberships WHERE organisation_id=$1 AND role='company_admin' AND status='active'", [o.id])).rows[0].n).toBe(1);
  });

  it("platform administrators cannot delete themselves through the app", async () => {
    const sa = (await registerUser({ email: em("sa"), password: PW, fullName: "SA" })).userId;
    await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [sa]);
    await expect(deleteMyAccount(sa, { password: PW, confirm: "DELETE" })).rejects.toMatchObject({ status: 403 });
  });

  it("nobody can erase someone else's account, not even via the database function", async () => {
    const o = await makeOrg("del4");
    const a = await member(o, "del4-a");
    const b = await member(o, "del4-b");
    await expect(withTenant({ userId: b.id, organisationId: null }, (tx) => tx.query("SELECT account_delete($1)", [a.id]))).rejects.toThrow(/forbidden/);
    await expect(withTenant(o.ctx, (tx) => tx.query("SELECT account_delete($1)", [a.id]))).rejects.toThrow(/forbidden/);
    await expect(withTenant(o.ctx, (tx) => tx.query("SELECT membership_leave($1,$2)", [a.id, o.id]))).rejects.toThrow(/forbidden/);
    expect((await owner.query("SELECT 1 FROM users WHERE id=$1", [a.id])).rowCount).toBe(1);
  });

  it("a second concurrent deletion does not crash the system or leave a half-erased account", async () => {
    const id = (await registerUser({ email: em("race"), password: PW, fullName: "Race" })).userId;
    const r = await Promise.allSettled([1, 2, 3].map(() => deleteMyAccount(id, { password: PW, confirm: "DELETE" })));
    expect(r.filter((x) => x.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    expect((await owner.query("SELECT 1 FROM users WHERE id=$1", [id])).rowCount).toBe(0);
    expect((await referencesTo(id)).left).toEqual([]);
  });
});

describe("retention", () => {
  const NOW = new Date();
  const days = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

  it("floors protect data the product still needs", () => {
    expect(retentionConfig({} as NodeJS.ProcessEnv)).toEqual({ notificationDays: 180, pollRunDays: 90, incidentDays: 730 });
    expect(retentionConfig({ RETENTION_NOTIFICATION_DAYS: "1", RETENTION_POLL_RUN_DAYS: "0", RETENTION_INCIDENT_DAYS: "5" } as unknown as NodeJS.ProcessEnv))
      .toEqual({ notificationDays: 30, pollRunDays: 90, incidentDays: 200 }); // "0" is treated as unset; 1 and 5 are raised to the minimum
    expect(retentionConfig({ RETENTION_NOTIFICATION_DAYS: "365" } as unknown as NodeJS.ProcessEnv).notificationDays).toBe(365);
  });

  it("purges old operational data only; keeps queued mail, recent data, open incidents, audit logs and financial records", async () => {
    const o = await makeOrg("ret");
    const a = await member(o, "ret-a");
    const ins = (status: string, created: Date, key: string) => owner.query(
      "INSERT INTO notifications (user_id, kind, channel, title, body, dedupe_key, status, created_at) VALUES ($1,'incident','inapp','t','b',$2,$3,$4)", [a.id, `${key}-${run}`, status, created]);
    await ins("sent", days(400), "old-sent");
    await ins("failed", days(400), "old-failed");
    await ins("queued", days(400), "old-queued");   // still waiting to be delivered: must survive
    await ins("sent", days(10), "recent");
    const P = `t-ret-${run}`;
    await owner.query("INSERT INTO transport_poll_runs (provider, started_at, finished_at, ok) VALUES ($1,$2,$2,true), ($1,$3,$3,true)", [P, days(200), days(1)]);
    await owner.query(
      `INSERT INTO transport_incidents (provider,line_id,fingerprint,raw_severity,category,description,first_seen_at,last_seen_at,resolved_at) VALUES
        ($1,'x','old',6,'severe','d',$2,$2,$2), ($1,'y','recent',6,'severe','d',$3,$3,$3)`, [P, days(1000), days(5)]);
    await owner.query("INSERT INTO transport_incidents (provider,line_id,fingerprint,raw_severity,category,description,first_seen_at,last_seen_at) VALUES ($1,'z','open-old',6,'severe','d',$2,$2)", [P, days(1000)]);
    const session = await login({ email: a.email, password: PW });
    await owner.query("UPDATE sessions SET expires_at=$2 WHERE token_hash=$1", [sha256(session.token), days(3)]);
    const auditBefore = (await owner.query("SELECT count(*)::int n FROM audit_logs")).rows[0].n;
    const invoicesBefore = (await owner.query("SELECT count(*)::int n FROM invoices")).rows[0].n;

    const r = await runRetention(NOW, retentionConfig({} as NodeJS.ProcessEnv));
    expect(r.notifications).toBeGreaterThanOrEqual(2);
    expect(r.pollRuns).toBeGreaterThanOrEqual(1);
    expect(r.incidents).toBeGreaterThanOrEqual(1);
    expect(r.sessions).toBeGreaterThanOrEqual(1);

    const left = (await owner.query("SELECT dedupe_key FROM notifications WHERE user_id=$1", [a.id])).rows.map((x) => x.dedupe_key.replace(`-${run}`, ""));
    expect(left.sort()).toEqual(["old-queued", "recent"]);
    expect((await owner.query("SELECT count(*)::int n FROM transport_poll_runs WHERE provider=$1", [P])).rows[0].n).toBe(1);
    expect((await owner.query("SELECT fingerprint FROM transport_incidents WHERE provider=$1 ORDER BY fingerprint", [P])).rows.map((x) => x.fingerprint)).toEqual(["open-old", "recent"]);
    expect(await resolveSession(session.token)).toBeNull();
    expect((await owner.query("SELECT count(*)::int n FROM audit_logs")).rows[0].n).toBeGreaterThanOrEqual(auditBefore);       // never purged
    expect((await owner.query("SELECT count(*)::int n FROM invoices")).rows[0].n).toBe(invoicesBefore);                          // never purged
  });

  it("is idempotent and callable only by the trusted system context", async () => {
    const again = await runRetention(NOW);
    expect(Object.values(again).every((n) => n >= 0)).toBe(true);
    const u = (await registerUser({ email: em("ret-u"), password: PW, fullName: "U" })).userId;
    await expect(withTenant({ userId: u, organisationId: null }, (tx) => tx.query("SELECT retention_purge(now(),180,90,730)"))).rejects.toThrow(/forbidden/);
  });
});

describe("QA DEF-016: erasing an account never breaks notifications for anyone else", () => {
  it("a recipient erased mid-batch is skipped; everyone else in the same batch is still notified", async () => {
    const o = await makeOrg("batch");
    const keep1 = await member(o, "batch-a");
    const gone = await member(o, "batch-b");
    const keep2 = await member(o, "batch-c");
    await deleteMyAccount(gone.id, { password: PW, confirm: "DELETE" }); // erased AFTER the worker decided to notify them
    const item = (userId: string) => ({ userId, kind: "incident" as const, title: "Alert", body: "b", dedupeKey: `batch-${run}`, channels: { inapp: true, email: true, whatsapp: false } });
    const r = await enqueueAll([item(keep1.id), item(gone.id), item(keep2.id)]);
    expect(r).toEqual({ created: 4, duplicates: 0, skipped: 1 });
    for (const u of [keep1.id, keep2.id]) expect((await owner.query("SELECT count(*)::int n FROM notifications WHERE user_id=$1 AND dedupe_key=$2", [u, `batch-${run}`])).rows[0].n).toBe(2);
    expect((await owner.query("SELECT count(*)::int n FROM notifications WHERE user_id=$1", [gone.id])).rows[0].n).toBe(0); // nothing is ever created for an erased person
    // genuine duplicates are still counted as duplicates, not as skipped
    expect(await enqueueAll([item(keep1.id)])).toEqual({ created: 0, duplicates: 2, skipped: 0 });
  });
});

describe("privacy page for a brand-new user", () => {
  it("has no profile or preferences yet: everything is off, history empty, export still works", async () => {
    const id = (await registerUser({ email: em("fresh"), password: PW, fullName: "Fresh" })).userId;
    expect(await getConsents(id)).toEqual({ state: { livePlanning: false, whatsapp: false, workplaceAlerts: false, routineLearning: false }, history: [] });
    await expect(withdrawConsent(id, "whatsapp")).resolves.toBeUndefined();
    const d = await exportMyData(id);
    expect(d.commuteProfile).toBeNull();
    expect(d.organisationMemberships).toEqual([]);
    expect(d.account).toMatchObject({ email: em("fresh") });
  });
});
