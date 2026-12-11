import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPlan } from "../../src/modules/admin/platform";
import { listAnnouncements, minGroupSize, sendAnnouncement, suggestedLineMessage } from "../../src/modules/alerts/announcements";
import { registerUser } from "../../src/modules/auth/auth";
import { closeAppPool } from "../../src/db/pool";
import { saveCommuteSettings } from "../../src/modules/commute/service";
import { acceptInvitation, createInvitation } from "../../src/modules/employees/invitations";
import { deliverQueued, listMyNotifications, markRead } from "../../src/modules/notifications/queue";
import { saveStep } from "../../src/modules/onboarding/profile";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import { ForbiddenError } from "../../src/modules/rbac/permissions";
import { getOrgReport, reportToCsv } from "../../src/modules/reporting/report";
import { resolveTenant, withTenant, type TenantContext } from "../../src/modules/tenancy/withTenant";
import { pollTransport } from "../../src/modules/transport/poller";
import { parseLineStatuses } from "../../src/modules/transport/tfl";
import type { LineStatus, TransportAdapter } from "../../src/modules/transport/types";

const run = Date.now();
const PW = "correct horse battery staple";
const P = `t-ar-${run}`;
const APP = "http://app.test";
let owner: pg.Client;
let SA: string;
let planFull: string, planBasic: string;

const fixtureLines = parseLineStatuses(JSON.parse(readFileSync("tests/fixtures/tfl-line-status.json", "utf8")), new Date()).lines;
const lines: LineStatus[] = fixtureLines.map((l) => ({ ...l, provider: P, statuses: l.statuses.map((s) => ({ ...s })) }));
const adapter: TransportAdapter = {
  id: P, displayName: "Test", attribution: "x",
  async fetchLineStatuses() { return { provider: P, fetchedAt: new Date(), lines: lines.map((l) => ({ ...l })) }; },
  async listLines() { return lines.map((l) => ({ lineId: l.lineId, name: l.name, mode: l.mode })); },
};
const severe = fixtureLines.find((l) => l.statuses.some((s) => s.category === "severe"))!;
const calm = fixtureLines.filter((l) => l.statuses.every((s) => s.category === "good"));
const [calmA, calmB] = [calm[0]!, calm[1]!];

interface Org { id: string; admin: string; ctx: TenantContext }
async function makeOrg(tag: string, planKey: string): Promise<Org> {
  const admin = (await registerUser({ email: `ar-${tag}-admin-${run}@example.test`, password: PW, fullName: "Admin" })).userId;
  const { organisationId } = await registerCompany(admin, { name: `${tag} Co`, planKey, licenceLimit: 40 });
  return { id: organisationId, admin, ctx: (await resolveTenant(admin, organisationId)).ctx };
}
async function emp(o: Org, tag: string, p: { lines?: string[]; optIn?: boolean; email?: boolean; typical?: number | null; arrive?: string; onboard?: boolean } = {}) {
  const userId = (await registerUser({ email: `ar-${tag}-${run}@example.test`, password: PW, fullName: `Employee ${tag}` })).userId;
  await acceptInvitation(userId, (await createInvitation(o.ctx, "company_admin", { email: `ar-${tag}-${run}@example.test` })).token);
  if (p.onboard !== false) {
    await saveStep(userId, "home", { homeAddress: "7 Secret Lane, London SW1A 2AA" });
    await saveStep(userId, "workplace", { workAddress: "1 Canada Square, London E14 5AB" });
    await saveStep(userId, "transport", { modes: ["underground"] });
    await saveStep(userId, "schedule", { workingDays: [1, 2, 3, 4, 5], arrivalTime: p.arrive ?? "09:00", maxWalkMinutes: 15, bufferMinutes: 0 });
    await saveStep(userId, "notifications", { inapp: true, email: p.email ?? true, whatsapp: false, whatsappConsent: false, workplaceAlerts: p.optIn ?? true });
    await saveStep(userId, "finish", {});
    await saveCommuteSettings(userId, { typicalJourneyMinutes: p.typical === undefined ? 50 : p.typical, disruptionExtraMinutes: 15, lineIds: p.lines ?? [], livePlanningConsent: false }, P);
  }
  return userId;
}
const notes = async (userId: string) => (await owner.query("SELECT * FROM notifications WHERE user_id=$1 AND kind='announcement' ORDER BY created_at", [userId])).rows;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  SA = (await registerUser({ email: `ar-sa-${run}@example.test`, password: PW, fullName: "SA" })).userId;
  await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [SA]);
  planFull = `t${run}full`;
  planBasic = `t${run}basic`;
  await createPlan(SA, { key: planFull, name: "Full", features: { office_alerts: true, advanced_reports: true } });
  await createPlan(SA, { key: planBasic, name: "Basic", features: {} });
  await pollTransport(adapter, new Date());
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

describe("office-wide alerts", () => {
  it("minimum group size is at least 5 whatever the environment says", () => {
    const saved = process.env.REPORT_MIN_GROUP_SIZE;
    process.env.REPORT_MIN_GROUP_SIZE = "1";
    expect(minGroupSize()).toBe(5);
    process.env.REPORT_MIN_GROUP_SIZE = "8";
    expect(minGroupSize()).toBe(8);
    process.env.REPORT_MIN_GROUP_SIZE = saved;
  });

  it("uses the product-brief wording as the suggestion", () => {
    expect(suggestedLineMessage("Elizabeth line")).toBe("Major Elizabeth line disruption detected this morning. Your usual commute may be affected. Open LeaveBy to check your recommended alternative route and updated departure time.");
  });

  it("office-wide: reaches ONLY people who opted in, on THEIR chosen channels; admin gets counts, never identities", async () => {
    const o = await makeOrg("ow", planFull);
    const optedIn = await Promise.all(["a", "b", "c", "d", "e"].map((x) => emp(o, `ow-${x}`)));
    const optedOut = await emp(o, "ow-out", { optIn: false });
    const noEmail = await emp(o, "ow-noemail", { email: false });
    const notOnboarded = await emp(o, "ow-new", { onboard: false }); // no preferences at all => never opted in
    const r = await sendAnnouncement(o.ctx, "company_admin", { title: "Rail disruption", body: "Allow extra time this morning." }, new Date(), APP, P);
    expect(r.audience).toBe(6); // 5 + noEmail
    expect(r.audienceLabel).toBe("6 employees");
    expect(Object.keys(r).sort()).toEqual(["announcementId", "audience", "audienceLabel"]); // no recipient ids
    for (const u of optedIn) expect((await notes(u)).map((n) => n.channel).sort()).toEqual(["email", "inapp"]);
    expect((await notes(noEmail)).map((n) => n.channel)).toEqual(["inapp"]);
    expect(await notes(optedOut)).toEqual([]);
    expect(await notes(notOnboarded)).toEqual([]);
    const n = (await notes(optedIn[0]!))[0];
    expect(n.body).toContain("Allow extra time this morning.");
    expect(n.body).toContain("Sent by ow Co through LeaveBy");
    expect(n.body).toContain("opted in");
    expect(n.organisation_id).toBe(o.id);
    expect(n.announcement_id).toBe(r.announcementId);
  });

  it("line-targeted: only that line's users; the message never contains anyone's route", async () => {
    const o = await makeOrg("lt", planFull);
    const onLine = await Promise.all(["a", "b", "c", "d", "e"].map((x) => emp(o, `lt-${x}`, { lines: [severe.lineId] })));
    const other = await emp(o, "lt-other", { lines: [calmA.lineId] });
    const r = await sendAnnouncement(o.ctx, "company_admin", { title: `${severe.name} disruption`, body: suggestedLineMessage(severe.name), lineId: severe.lineId }, new Date(), APP, P);
    expect(r.audience).toBe(5);
    for (const u of onLine) expect(await notes(u)).toHaveLength(2);
    expect(await notes(other)).toEqual([]);
    const body = (await notes(onLine[0]!))[0].body as string;
    expect(body).not.toMatch(/Secret Lane|Canada Square|SW1A|E14/);
  });

  it("refuses to target a line used by fewer than 5 employees (it would single people out), and says what to do", async () => {
    const o = await makeOrg("small", planFull);
    for (const x of ["a", "b", "c", "d", "e", "f"]) await emp(o, `small-${x}`, { lines: x < "c" ? [calmB.lineId] : [calmA.lineId, severe.lineId] });
    await expect(sendAnnouncement(o.ctx, "company_admin", { title: "t", body: "b", lineId: calmB.lineId }, new Date(), APP, P)).rejects.toMatchObject({ status: 422 });
    await expect(sendAnnouncement(o.ctx, "company_admin", { title: "t", body: "b", lineId: calmB.lineId }, new Date(), APP, P)).rejects.toThrow(/singling people out/);
    expect(await sendAnnouncement(o.ctx, "company_admin", { title: "t", body: "b" }, new Date(), APP, P)).toBeTruthy(); // office-wide still works
  });

  it("a small audience is sent, but its size is never revealed ('fewer than 5')", async () => {
    const o = await makeOrg("tiny", planFull);
    await emp(o, "tiny-a"); await emp(o, "tiny-b");
    const r = await sendAnnouncement(o.ctx, "company_admin", { title: "Hello", body: "Just two of you" }, new Date(), APP, P);
    expect(r).toMatchObject({ audience: null, audienceLabel: "fewer than 5 employees" });
    const list = await listAnnouncements(o.ctx, "company_admin");
    expect(list[0]).toMatchObject({ audience: null, delivery: { inappDelivered: null, inappRead: null, emailSent: null } });
  });

  it("nobody opted in -> clear error; unknown line -> 404; empty/oversized fields rejected", async () => {
    const o = await makeOrg("none", planFull);
    await expect(sendAnnouncement(o.ctx, "company_admin", { title: "t", body: "b" }, new Date(), APP, P)).rejects.toMatchObject({ status: 409 });
    await expect(sendAnnouncement(o.ctx, "company_admin", { title: "t", body: "b", lineId: "no-such-line" }, new Date(), APP, P)).rejects.toMatchObject({ status: 404 });
    await expect(sendAnnouncement(o.ctx, "company_admin", { title: "", body: "b" }, new Date(), APP, P)).rejects.toThrow();
    await expect(sendAnnouncement(o.ctx, "company_admin", { title: "t", body: "x".repeat(1001) }, new Date(), APP, P)).rejects.toThrow();
  });

  it("the same announcement cannot be sent twice in a day; different text can; no double notifications", async () => {
    const o = await makeOrg("dupe", planFull);
    const users = await Promise.all(["a", "b", "c", "d", "e"].map((x) => emp(o, `dupe-${x}`)));
    const input = { title: "Delay", body: "Same text" };
    await sendAnnouncement(o.ctx, "company_admin", input, new Date(), APP, P);
    await expect(sendAnnouncement(o.ctx, "company_admin", input, new Date(), APP, P)).rejects.toMatchObject({ status: 409 });
    expect(await notes(users[0]!)).toHaveLength(2);
    await sendAnnouncement(o.ctx, "company_admin", { title: "Delay", body: "Different text" }, new Date(), APP, P);
    expect(await notes(users[0]!)).toHaveLength(4);
  });

  it("delivery is tracked as aggregates: email sent/pending/failed and in-app read counts", async () => {
    const o = await makeOrg("track", planFull);
    const users = await Promise.all(["a", "b", "c", "d", "e", "f"].map((x) => emp(o, `track-${x}`)));
    await sendAnnouncement(o.ctx, "company_admin", { title: "Track me", body: "body" }, new Date(), APP, P);
    let l = (await listAnnouncements(o.ctx, "company_admin"))[0]!;
    expect(l.audience).toBe(6);
    expect(l.delivery).toMatchObject({ inappDelivered: 6, inappRead: 0, emailSent: 0, emailPending: 6, emailFailed: 0 });
    // provider accepts all but one address
    await deliverQueued({ sendEmail: async (to) => { if (to.email.includes("track-f-")) throw new Error("mailbox full"); } }, new Date(), 500);
    await markRead(users[0]!); await markRead(users[1]!);
    l = (await listAnnouncements(o.ctx, "company_admin"))[0]!;
    expect(l.delivery.inappRead).toBe(2);
    expect(l.delivery.emailSent).toBe(5);
    expect(l.delivery.emailPending).toBe(1); // will be retried
  });

  it("respects a later opt-out", async () => {
    const o = await makeOrg("optout", planFull);
    const users = await Promise.all(["a", "b", "c", "d", "e", "f"].map((x) => emp(o, `optout-${x}`)));
    await saveStep(users[5]!, "notifications", { inapp: true, email: true, whatsapp: false, whatsappConsent: false, workplaceAlerts: false });
    const r = await sendAnnouncement(o.ctx, "company_admin", { title: "x", body: "y" }, new Date(), APP, P);
    expect(r.audience).toBe(5);
    expect(await notes(users[5]!)).toEqual([]);
  });

  it("is a paid feature, admin-only, tenant-scoped and blocked when the subscription is read-only", async () => {
    const basic = await makeOrg("basic", planBasic);
    await expect(sendAnnouncement(basic.ctx, "company_admin", { title: "t", body: "b" }, new Date(), APP, P)).rejects.toMatchObject({ status: 402 });
    const o = await makeOrg("perm", planFull);
    const e = await emp(o, "perm-e");
    const ectx = (await resolveTenant(e, o.id)).ctx;
    await expect(sendAnnouncement(ectx, "employee", { title: "t", body: "b" }, new Date(), APP, P)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listAnnouncements(ectx, "employee")).rejects.toBeInstanceOf(ForbiddenError);
    await withTenant(ectx, async (tx) => expect((await tx.query("SELECT 1 FROM announcements")).rowCount).toBe(0)); // RLS: employees see none
    await owner.query("UPDATE subscriptions SET status='expired', trial_ends_at = now() - interval '2 days' WHERE organisation_id=$1", [o.id]);
    await expect(sendAnnouncement(o.ctx, "company_admin", { title: "t", body: "b" }, new Date(), APP, P)).rejects.toMatchObject({ status: 402 });
  });

  it("another company never sees or sends into this one", async () => {
    const a = await makeOrg("iso-a", planFull);
    const b = await makeOrg("iso-b", planFull);
    for (const x of ["a", "b", "c", "d", "e"]) await emp(a, `iso-a-${x}`);
    await sendAnnouncement(a.ctx, "company_admin", { title: "Only A", body: "b" }, new Date(), APP, P);
    expect(await listAnnouncements(b.ctx, "company_admin")).toEqual([]);
    await expect(sendAnnouncement(b.ctx, "company_admin", { title: "To nobody", body: "b" }, new Date(), APP, P)).rejects.toMatchObject({ status: 409 }); // B has no opted-in members
    await expect(withTenant(b.ctx, (tx) => tx.query("SELECT * FROM announcement_audience($1,$2,NULL)", [a.id, P]))).rejects.toThrow(/forbidden/);
  });

  it("QA DEF-015: control characters (even NUL) in a title or message are cleaned, not a crash", async () => {
    const o = await makeOrg("ctrl", planFull);
    const users = await Promise.all(["a", "b", "c", "d", "e"].map((x) => emp(o, `ctrl-${x}`)));
    const nul = String.fromCharCode(0), crlf = String.fromCharCode(13, 10);
    await sendAnnouncement(o.ctx, "company_admin", { title: `Rail${nul} delay${crlf}Bcc: x@y.test`, body: `Take care${nul}!${String.fromCharCode(10)}Second line` }, new Date(), APP, P);
    const n = (await notes(users[0]!))[0];
    expect(n.title).toBe("Rail delay Bcc: x@y.test");
    expect(n.body).toContain(`Take care!${String.fromCharCode(10)}Second line`);
    expect(n.body.includes(nul)).toBe(false);
    await expect(sendAnnouncement(o.ctx, "company_admin", { title: nul + nul, body: "b" }, new Date(), APP, P)).rejects.toThrow(/title/i); // empty after cleaning
  });

  it("employees see the announcement in their own inbox with the company context", async () => {
    const o = await makeOrg("inbox", planFull);
    const users = await Promise.all(["a", "b", "c", "d", "e"].map((x) => emp(o, `inbox-${x}`)));
    await sendAnnouncement(o.ctx, "company_admin", { title: "Office news", body: "Hi" }, new Date(), APP, P);
    const mine = await listMyNotifications(users[0]!);
    expect(mine.map((m) => m.kind)).toContain("announcement");
  });
});

describe("aggregated commute report: privacy-first", () => {
  const forbidden = (json: string, ids: string[]) => {
    for (const id of ids) expect(json).not.toContain(id);
    expect(json).not.toMatch(/Secret Lane|Canada Square|SW1A|E14|@example\.test|Employee /);
  };

  it("shows group-level numbers; hides small groups; has no 'other' row or cohort total", async () => {
    const o = await makeOrg("rep", planFull);
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await emp(o, `rep-s${i}`, { lines: [severe.lineId], typical: 50, arrive: "09:00" }));
    ids.push(await emp(o, "rep-odd", { lines: [calmA.lineId], typical: 20, arrive: "07:30" }));
    const rep = await getOrgReport(o.ctx, "company_admin", { provider: P });
    expect(rep.k).toBe(5);
    expect(rep.advanced).toBe(true);
    expect(rep.configuredCommuters).toBe(7);
    expect(rep.workplaceAlertOptIns).toBe(7);
    expect(rep.linesInUse).toEqual([{ lineId: severe.lineId, name: severe.name, commuters: 6 }]); // the 1-person line is NOT listed, and there is no 'other'
    expect(rep).not.toHaveProperty("commutersWithLines");
    expect(rep.affectedNow).toEqual({ percent: 85 }); // 6 of 7, rounded to the nearest 5; no head-count or cohort size
    expect(rep.typicalJourneyBands).toEqual({ "45_59": 6, under_30: null });
    expect(rep.arrivalTimeBands).toEqual({ "9_to_10": 6, before_8: null });
    const thisWeek = rep.weeklyExposure![rep.weeklyExposure!.length - 1]!;
    expect(thisWeek.exposed).toBe(6);
    expect(rep.weeklyExposure).toHaveLength(8);
    expect(rep.mostAffectedLines![0]).toMatchObject({ lineId: severe.lineId, incidents: expect.any(Number) });
    forbidden(JSON.stringify(rep), ids);
  });

  it("an organisation below the minimum size gets nothing identifying: every figure suppressed", async () => {
    const o = await makeOrg("tinyrep", planFull);
    const ids = [await emp(o, "tinyrep-a", { lines: [severe.lineId] }), await emp(o, "tinyrep-b", { lines: [severe.lineId] }), await emp(o, "tinyrep-c", { lines: [severe.lineId] })];
    const rep = await getOrgReport(o.ctx, "company_admin", { provider: P });
    expect(rep).toMatchObject({ configuredCommuters: null, workplaceAlertOptIns: null, linesInUse: [], affectedNow: null, weeklyExposure: [], mostAffectedLines: [] });
    expect(Object.values(rep.typicalJourneyBands ?? {}).every((v) => v === null)).toBe(true);
    expect(Object.values(rep.arrivalTimeBands ?? {}).every((v) => v === null)).toBe(true);
    expect(rep.engagement).toEqual({ inAppSent: null, readRatePercent: null });
    forbidden(JSON.stringify(rep), ids);
  });

  it("a small affected group is suppressed (4 of 8 would be fine, 3 of 8 singles people out); zero is reported honestly", async () => {
    const o = await makeOrg("affect", planFull);
    for (let i = 0; i < 5; i++) await emp(o, `affect-c${i}`, { lines: [calmA.lineId] });
    for (let i = 0; i < 3; i++) await emp(o, `affect-s${i}`, { lines: [severe.lineId] });
    expect((await getOrgReport(o.ctx, "company_admin", { provider: P })).affectedNow).toBeNull(); // 3 affected < k
    const o2 = await makeOrg("affect0", planFull);
    for (let i = 0; i < 6; i++) await emp(o2, `affect0-c${i}`, { lines: [calmA.lineId] });
    expect((await getOrgReport(o2.ctx, "company_admin", { provider: P })).affectedNow).toEqual({ percent: 0 });
  });

  it("the database enforces k >= 5 even if the caller asks for 1, and refuses other organisations / non-admins", async () => {
    const o = await makeOrg("floor", planFull);
    for (let i = 0; i < 3; i++) await emp(o, `floor-${i}`, { lines: [severe.lineId] });
    const raw = await withTenant(o.ctx, async (tx) => (await tx.query("SELECT org_commute_report($1, 1, 8, $2, now()) AS r", [o.id, P])).rows[0].r);
    expect(raw.k).toBe(5);
    expect(raw.configuredCommuters).toBeNull();
    const other = await makeOrg("floor-other", planFull);
    await expect(withTenant(other.ctx, (tx) => tx.query("SELECT org_commute_report($1, 5, 8, $2, now())", [o.id, P]))).rejects.toThrow(/forbidden/);
    const e = await emp(o, "floor-emp");
    await expect(withTenant((await resolveTenant(e, o.id)).ctx, (tx) => tx.query("SELECT org_commute_report($1, 5, 8, $2, now())", [o.id, P]))).rejects.toThrow(/forbidden/);
    await expect(withTenant({ userId: o.admin, organisationId: null }, (tx) => tx.query("SELECT org_commute_report($1, 5, 8, $2, now())", [o.id, P]))).rejects.toThrow(/forbidden/);
  });

  it("an admin has no other route to the underlying personal data", async () => {
    const o = await makeOrg("nodata", planFull);
    for (let i = 0; i < 6; i++) await emp(o, `nodata-${i}`, { lines: [severe.lineId] });
    for (const t of ["commute_profiles", "commute_lines", "notification_preferences", "notifications", "consents"]) {
      await withTenant(o.ctx, async (tx) => expect((await tx.query(`SELECT 1 FROM ${t}`)).rowCount, t).toBe(0));
    }
  });

  it("basic plan gets only the overview; advanced sections are absent", async () => {
    const o = await makeOrg("basicrep", planBasic);
    for (let i = 0; i < 6; i++) await emp(o, `basicrep-${i}`, { lines: [severe.lineId] });
    const rep = await getOrgReport(o.ctx, "company_admin", { provider: P });
    expect(rep.advanced).toBe(false);
    expect(rep.configuredCommuters).toBe(6);
    for (const k of ["weeklyExposure", "mostAffectedLines", "typicalJourneyBands", "arrivalTimeBands", "engagement", "disruptionStartPeriods"]) expect(rep).not.toHaveProperty(k);
  });

  it("employees cannot request reports; suspended subscriptions cannot either", async () => {
    const o = await makeOrg("repperm", planFull);
    const e = await emp(o, "repperm-e");
    await expect(getOrgReport((await resolveTenant(e, o.id)).ctx, "employee", { provider: P })).rejects.toBeInstanceOf(ForbiddenError);
    await owner.query("UPDATE subscriptions SET status='suspended' WHERE organisation_id=$1", [o.id]);
    await expect(getOrgReport(o.ctx, "company_admin", { provider: P })).rejects.toMatchObject({ status: 402 });
  });

  it("CSV export contains only the aggregates, marks hidden cells, and carries the caveats", async () => {
    const o = await makeOrg("csv", planFull);
    for (let i = 0; i < 6; i++) await emp(o, `csv-${i}`, { lines: [severe.lineId], typical: 50 });
    await emp(o, "csv-odd", { lines: [calmA.lineId], typical: 20 });
    const csv = reportToCsv(await getOrgReport(o.ctx, "company_admin", { provider: P }));
    const [header, ...rest] = csv.trim().split("\r\n");
    expect(header).toBe("section,item,value");
    expect(csv).toContain("Configured commuters,7");
    expect(csv).toContain(`Lines in use,${severe.name},6`);
    expect(csv).toContain("under_30,suppressed (fewer than 5)");
    expect(csv).toContain("ESTIMATES");
    expect(csv).not.toMatch(/@example\.test|Secret Lane|Employee /);
    expect(rest.length).toBeGreaterThan(8);
  });
});
