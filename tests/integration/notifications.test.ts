import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerUser } from "../../src/modules/auth/auth";
import { closeAppPool } from "../../src/db/pool";
import { clearPlanCache, saveCommuteSettings } from "../../src/modules/commute/service";
import { runBriefings } from "../../src/modules/notifications/briefings";
import { fanOutIncidentEvents, inQuietHours } from "../../src/modules/notifications/incidents";
import { deliverQueued, listMyNotifications, markRead, MAX_ATTEMPTS, RETRY_AFTER_MS, unreadCount, enqueueAll } from "../../src/modules/notifications/queue";
import { saveStep } from "../../src/modules/onboarding/profile";
import { pollTransport } from "../../src/modules/transport/poller";
import { parseJourneys, parseLineStatuses } from "../../src/modules/transport/tfl";
import type { LineStatus, TransportAdapter } from "../../src/modules/transport/types";
import { withTenant } from "../../src/modules/tenancy/withTenant";

const run = Date.now();
const PW = "correct horse battery staple";
const P = `t-nt-${run}`;
const APP = "http://app.test";
let owner: pg.Client;

const fixtureLines = parseLineStatuses(JSON.parse(readFileSync("tests/fixtures/tfl-line-status.json", "utf8")), new Date()).lines;
const journeyFixture = JSON.parse(readFileSync("tests/fixtures/tfl-journey.json", "utf8"));
let lines: LineStatus[];
const adapter: TransportAdapter = {
  id: P, displayName: "Test", attribution: "Powered by TfL Open Data",
  async fetchLineStatuses() { return { provider: P, fetchedAt: new Date(), lines: lines.map((l) => ({ ...l })) }; },
  async listLines() { return lines.map((l) => ({ lineId: l.lineId, name: l.name, mode: l.mode })); },
  async planJourney() { return parseJourneys(journeyFixture, "Europe/London"); },
};
const reset = () => { lines = fixtureLines.map((l) => ({ ...l, provider: P, statuses: l.statuses.map((s) => ({ ...s })) })); };
const severeLine = () => fixtureLines.find((l) => l.statuses.some((s) => s.category === "severe"))!;
const minorLine = () => fixtureLines.find((l) => l.statuses.every((s) => ["minor", "good"].includes(s.category)) && l.statuses.some((s) => s.category === "minor"))!;
const calmLine = () => fixtureLines.find((l) => l.statuses.every((s) => s.category === "good"))!;

// Thursday 10 Dec 2026 (London = UTC)
const THU_0730 = new Date("2026-12-10T07:30:00Z");

async function employee(tag: string, o: { lines?: string[]; email?: boolean; inapp?: boolean; whatsapp?: boolean; days?: number[]; arrive?: string; consent?: boolean; typical?: number | null } = {}) {
  const id = (await registerUser({ email: `nt-${tag}-${run}@example.test`, password: PW, fullName: `Nt ${tag}` })).userId;
  await saveStep(id, "home", { homeAddress: "10 Downing Street, London SW1A 2AA" });
  await saveStep(id, "workplace", { workAddress: "1 Canada Square, London E14 5AB" });
  await saveStep(id, "transport", { modes: ["underground"] });
  await saveStep(id, "schedule", { workingDays: o.days ?? [1, 2, 3, 4, 5], arrivalTime: o.arrive ?? "09:00", maxWalkMinutes: 15, bufferMinutes: 0 });
  await saveStep(id, "notifications", { inapp: o.inapp ?? true, email: o.email ?? true, whatsapp: o.whatsapp ?? false, whatsappNumber: o.whatsapp ? "+447700900123" : undefined, whatsappConsent: !!o.whatsapp, workplaceAlerts: false });
  await saveStep(id, "finish", {});
  await saveCommuteSettings(id, { typicalJourneyMinutes: o.typical === undefined ? 45 : o.typical, disruptionExtraMinutes: 15, lineIds: o.lines ?? [], livePlanningConsent: o.consent ?? false }, P);
  return id;
}
const rows = async (userId: string, channel?: string) =>
  (await owner.query(`SELECT * FROM notifications WHERE user_id=$1 ${channel ? "AND channel=$2" : ""} ORDER BY created_at`, channel ? [userId, channel] : [userId])).rows;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  reset();
  await pollTransport(adapter, THU_0730); // registers the lines (and the recorded incidents) under the isolated provider
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});
beforeEach(() => { reset(); clearPlanCache(); });

const openedEvent = (line: LineStatus, severity = "severe") => {
  const st = line.statuses.find((s) => s.category === severity)!;
  return { type: "opened" as const, provider: P, lineId: line.lineId, lineName: line.name, incidentId: "x", fingerprint: `${P}|${line.lineId}|${st.rawSeverity}`, category: st.category, description: st.description, reason: st.reason, alertable: severity !== "minor" };
};

describe("incident fan-out", () => {
  it("alerts people who use the disrupted line, on the channels they chose; nobody else", async () => {
    const line = severeLine();
    const a = await employee("fo-a", { lines: [line.lineId] });
    const b = await employee("fo-b", { lines: [calmLine().lineId] });
    const c = await employee("fo-c", { lines: [line.lineId], email: false });
    const r = await fanOutIncidentEvents([openedEvent(line)], THU_0730, APP);
    expect(r.recipients).toBeGreaterThanOrEqual(2);
    expect((await rows(a)).map((x) => x.channel).sort()).toEqual(["email", "inapp"]);
    expect((await rows(c)).map((x) => x.channel)).toEqual(["inapp"]); // email switched off
    expect(await rows(b)).toEqual([]);
    const n = (await rows(a, "inapp"))[0];
    expect(n.title).toBe(`${line.name}: Severe Delays`);
    expect(n.body).toContain(`${APP}/app`);
    expect(n.kind).toBe("incident");
    expect(n.status).toBe("sent");
    expect((await rows(a, "email"))[0].status).toBe("queued");
  });

  it("never alerts twice for the same incident: re-running the job or re-polling creates nothing new", async () => {
    const line = severeLine();
    const a = await employee("dup-a", { lines: [line.lineId] });
    await fanOutIncidentEvents([openedEvent(line)], THU_0730, APP);
    const again = await fanOutIncidentEvents([openedEvent(line)], new Date(THU_0730.getTime() + 20 * 60_000), APP);
    expect(again.created).toBe(0);
    expect(again.duplicates).toBeGreaterThan(0);
    expect(await rows(a)).toHaveLength(2);
  });

  it("minor delays, info and non-opening events do NOT push", async () => {
    const m = minorLine();
    const a = await employee("nopush", { lines: [m.lineId, severeLine().lineId] });
    await fanOutIncidentEvents([openedEvent(m, "minor"), { ...openedEvent(severeLine()), type: "updated" }, { ...openedEvent(severeLine()), type: "resolved" }], THU_0730, APP);
    expect(await rows(a)).toEqual([]);
  });

  it("skips non-working days and quiet hours (22:00-05:00); the morning briefing covers those", async () => {
    const line = severeLine();
    const a = await employee("quiet", { lines: [line.lineId] });
    const sat = await fanOutIncidentEvents([openedEvent(line)], new Date("2026-12-12T08:00:00Z"), APP);
    const night = await fanOutIncidentEvents([openedEvent(line)], new Date("2026-12-10T23:15:00Z"), APP);
    const early = await fanOutIncidentEvents([openedEvent(line)], new Date("2026-12-10T04:30:00Z"), APP);
    expect(sat.skippedNotWorking).toBeGreaterThan(0);
    expect(night.skippedQuiet).toBeGreaterThan(0);
    expect(early.skippedQuiet).toBeGreaterThan(0);
    expect(await rows(a)).toEqual([]);
    expect([inQuietHours(21), inQuietHours(22), inQuietHours(4), inQuietHours(5)]).toEqual([false, true, true, false]);
  });

  it("a person who switched off every channel gets nothing", async () => {
    const line = severeLine();
    const a = await employee("allOff", { lines: [line.lineId], email: false, inapp: false });
    await fanOutIncidentEvents([openedEvent(line)], THU_0730, APP);
    expect(await rows(a)).toEqual([]);
  });

  it("WhatsApp is queued ONLY with recorded consent + number (and is honestly 'skipped' because no provider exists)", async () => {
    const line = severeLine();
    const w = await employee("wa", { lines: [line.lineId], whatsapp: true });
    await fanOutIncidentEvents([openedEvent(line)], THU_0730, APP);
    expect((await rows(w)).map((x) => x.channel).sort()).toEqual(["email", "inapp", "whatsapp"]);
    const sent: string[] = [];
    await deliverQueued({ sendEmail: async (to) => { sent.push(to.email); } }, THU_0730);
    const wa = (await rows(w, "whatsapp"))[0];
    expect(wa.status).toBe("skipped");
    expect(wa.error).toBe("whatsapp_not_configured");
  });
});

describe("delivery: email with bounded retries", () => {
  it("sends queued email once, marks it sent, and never resends it", async () => {
    const line = severeLine();
    const a = await employee("del-a", { lines: [line.lineId] });
    await fanOutIncidentEvents([openedEvent(line)], THU_0730, APP);
    const sent: { to: string; subject: string }[] = [];
    const deps = { sendEmail: async (to: { email: string }, subject: string) => { sent.push({ to: to.email, subject }); } };
    await deliverQueued(deps, THU_0730);
    expect(sent.some((s) => s.to === `nt-del-a-${run}@example.test` && s.subject.includes(line.name))).toBe(true);
    expect((await rows(a, "email"))[0]).toMatchObject({ status: "sent", attempts: 1 });
    const before = sent.length;
    await deliverQueued(deps, new Date(THU_0730.getTime() + 600_000));
    expect(sent.length).toBe(before);
  });

  it("a failing provider is retried (spaced), then marked failed after the maximum attempts", async () => {
    const line = severeLine();
    const a = await employee("del-fail", { lines: [line.lineId] });
    await fanOutIncidentEvents([openedEvent(line)], THU_0730, APP);
    let calls = 0;
    const deps = { sendEmail: async (to: { email: string }) => { if (to.email.includes("del-fail")) { calls++; throw new Error("smtp 451 try later"); } } };
    let t = THU_0730;
    const mine = { userIds: [a] };
    const r1 = await deliverQueued(deps, t, 100, mine);
    expect(r1.retrying).toBeGreaterThanOrEqual(1);
    expect((await rows(a, "email"))[0]).toMatchObject({ status: "queued", attempts: 1 });
    await deliverQueued(deps, new Date(t.getTime() + 60_000), 100, mine); // too soon: not retried
    expect(calls).toBe(1);
    for (let i = 1; i < MAX_ATTEMPTS; i++) { t = new Date(t.getTime() + RETRY_AFTER_MS + 1000); await deliverQueued(deps, t, 100, mine); }
    const final = (await rows(a, "email"))[0];
    expect(final).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(final.error).toMatch(/451/);
    t = new Date(t.getTime() + RETRY_AFTER_MS + 1000);
    await deliverQueued(deps, t);
    expect(calls).toBe(MAX_ATTEMPTS); // no further attempts
  });

  it("two delivery workers at once never send the same email twice (row claiming)", async () => {
    const line = severeLine();
    const a = await employee("del-race", { lines: [line.lineId] });
    await fanOutIncidentEvents([openedEvent(line)], THU_0730, APP);
    let toA = 0;
    const deps = { sendEmail: async (to: { email: string }) => { if (to.email.includes("del-race")) { toA++; await new Promise((r) => setTimeout(r, 50)); } } };
    await Promise.all([1, 2, 3].map(() => deliverQueued(deps, THU_0730, 100, { userIds: [a] })));
    expect(toA).toBe(1);
    expect((await rows(a, "email"))[0].status).toBe("sent");
  });

  it("a deactivated user is skipped, not emailed", async () => {
    const line = severeLine();
    const a = await employee("del-gone", { lines: [line.lineId] });
    await fanOutIncidentEvents([openedEvent(line)], THU_0730, APP);
    await owner.query("UPDATE users SET status='suspended' WHERE id=$1", [a]);
    const sent: string[] = [];
    await deliverQueued({ sendEmail: async (to) => { sent.push(to.email); } }, new Date(THU_0730.getTime() + 3600_000), 100, { userIds: [a] });
    expect(sent).not.toContain(`nt-del-gone-${run}@example.test`);
    expect((await rows(a, "email"))[0].status).toBe("skipped");
  });
});

describe("morning briefing, leave reminder and departure updates", () => {
  const only = (id: string) => ({ userIds: [id] });

  it("briefing goes out within the lead window, with the real computed departure, once per day", async () => {
    const a = await employee("br-a", { typical: 45 });
    // 09:00 - 45 = 08:15 departure; at 07:30 it is 45 min away => inside the 60 min lead window
    const r = await runBriefings(adapter, THU_0730, APP, only(a));
    expect(r.briefings).toBe(1);
    const n = (await rows(a, "inapp")).find((x) => x.kind === "briefing")!;
    expect(n.title).toBe("Your commute today: leave by 08:15");
    expect(n.body).toMatch(/Leave by about 08:15 to arrive around 09:00/);
    expect(n.body).toMatch(/Estimated from your typical journey time of 45 minutes/);
    expect(n.body).toContain("Powered by TfL Open Data");
    await runBriefings(adapter, new Date(THU_0730.getTime() + 60_000), APP, only(a));
    expect((await rows(a, "inapp")).filter((x) => x.kind === "briefing")).toHaveLength(1); // not repeated
  });

  it("too early: nothing is sent, and no plan is even computed outside the 4-hour horizon", async () => {
    const a = await employee("br-early", { typical: 45 });
    const r = await runBriefings(adapter, new Date("2026-12-10T03:00:00Z"), APP, only(a)); // arrival 09:00 is 6h away
    expect(r).toMatchObject({ considered: 0, briefings: 0 });
    const r2 = await runBriefings(adapter, new Date("2026-12-10T06:00:00Z"), APP, only(a)); // departure 08:15 is 2h15 away: considered, but outside the lead
    expect(r2.briefings).toBe(0);
    expect(await rows(a)).toEqual([]);
  });

  it("weekends and non-working days: no briefing", async () => {
    const a = await employee("br-sat", { typical: 45 });
    expect((await runBriefings(adapter, new Date("2026-12-12T07:30:00Z"), APP, only(a))).considered).toBe(0);
  });

  it("insufficient data (no typical time, no live planning) -> nothing is sent rather than a made-up time", async () => {
    const a = await employee("br-none", { typical: null });
    expect((await runBriefings(adapter, THU_0730, APP, only(a))).briefings).toBe(0);
    expect(await rows(a)).toEqual([]);
  });

  it("'time to leave' reminder fires within 15 minutes of departure, once", async () => {
    const a = await employee("br-rem", { typical: 45 });
    await runBriefings(adapter, new Date("2026-12-10T08:00:00Z"), APP, only(a)); // 15 min before 08:15
    const rem = (await rows(a, "inapp")).filter((x) => x.kind === "leave_reminder");
    expect(rem).toHaveLength(1);
    expect(rem[0].title).toBe("Time to leave soon (08:15)");
    await runBriefings(adapter, new Date("2026-12-10T08:05:00Z"), APP, only(a));
    expect((await rows(a, "inapp")).filter((x) => x.kind === "leave_reminder")).toHaveLength(1);
  });

  it("a MEANINGFUL change of departure sends one update; small wobbles and repeats do not", async () => {
    const severe = severeLine();
    const a = await employee("br-upd", { typical: 45, lines: [severe.lineId] });
    // 1) briefing. The recorded data already has severe delays on this line => at_risk, +15 min allowance => leave 08:00
    await runBriefings(adapter, THU_0730, APP, only(a));
    const brief = (await rows(a, "inapp")).find((x) => x.kind === "briefing")!;
    expect(brief.title).toBe("Your commute today: leave by 08:00");
    expect(brief.body).toMatch(/Estimated from your typical journey time of 45 minutes, plus 15 minutes you allow/);
    // 2) the allowance changes: departure moves 10 minutes earlier => update
    await saveCommuteSettings(a, { typicalJourneyMinutes: 45, disruptionExtraMinutes: 25, lineIds: [severe.lineId], livePlanningConsent: false }, P);
    await runBriefings(adapter, new Date(THU_0730.getTime() + 60_000), APP, only(a));
    const upd = (await rows(a, "inapp")).filter((x) => x.kind === "departure_update");
    expect(upd).toHaveLength(1);
    expect(upd[0].title).toBe("Updated departure: leave by 07:50");
    // 3) same again: nothing new. 4) +2 min wobble: below the 5 minute threshold
    await runBriefings(adapter, new Date(THU_0730.getTime() + 120_000), APP, only(a));
    await saveCommuteSettings(a, { typicalJourneyMinutes: 45, disruptionExtraMinutes: 27, lineIds: [severe.lineId], livePlanningConsent: false }, P);
    await runBriefings(adapter, new Date(THU_0730.getTime() + 180_000), APP, only(a));
    expect((await rows(a, "inapp")).filter((x) => x.kind === "departure_update")).toHaveLength(1);
  });

  it("live journey (with consent): the briefing uses the real planner times and says how it was derived", async () => {
    const a = await employee("br-live", { consent: true });
    await runBriefings(adapter, THU_0730, APP, only(a));
    const n = (await rows(a, "inapp")).find((x) => x.kind === "briefing")!;
    expect(n.title).toBe("Your commute today: leave by 08:27"); // real recorded TfL journey: 08:27 -> 09:00
    expect(n.body).not.toMatch(/Estimated from your typical/);
  });

  it("respects channel preferences for briefings", async () => {
    const a = await employee("br-pref", { typical: 45, email: false });
    await runBriefings(adapter, THU_0730, APP, only(a));
    expect((await rows(a)).map((x) => x.channel)).toEqual(["inapp"]);
  });
});

describe("the employee's inbox and privacy", () => {
  it("lists only my in-app notifications, counts unread, and marks read (one or all)", async () => {
    const line = severeLine();
    const a = await employee("in-a", { lines: [line.lineId] });
    const b = await employee("in-b", { lines: [line.lineId] });
    await fanOutIncidentEvents([openedEvent(line)], THU_0730, APP);
    await runBriefings(adapter, THU_0730, APP, { userIds: [a] });
    const mine = await listMyNotifications(a);
    expect(mine.length).toBe(2);
    expect(mine.every((m) => !m.readAt)).toBe(true);
    expect(await unreadCount(a)).toBe(2);
    expect(await markRead(a, mine[0]!.id)).toBe(1);
    expect(await unreadCount(a)).toBe(1);
    expect(await markRead(b, mine[1]!.id)).toBe(0); // cannot mark someone else's
    expect(await markRead(a)).toBe(1);
    expect(await unreadCount(a)).toBe(0);
    expect(await unreadCount(b)).toBe(1);
  });

  it("nobody else can read my notifications, not even an org admin or another employee", async () => {
    const line = severeLine();
    const a = await employee("pv-a", { lines: [line.lineId] });
    const other = await employee("pv-o", { lines: [] });
    await fanOutIncidentEvents([openedEvent(line)], THU_0730, APP);
    await withTenant({ userId: other, organisationId: null }, async (tx) => {
      expect((await tx.query("SELECT 1 FROM notifications WHERE user_id=$1", [a])).rowCount).toBe(0);
      expect((await tx.query("UPDATE notifications SET read_at=now() WHERE user_id=$1", [a])).rowCount).toBe(0);
    });
    await expect(withTenant({ userId: other, organisationId: null }, (tx) => tx.query("INSERT INTO notifications (user_id, kind, channel, title, body, dedupe_key) VALUES ($1,'incident','inapp','spoof','spoof','x')", [a]))).rejects.toThrow(/row-level security/);
  });

  it("the cross-user lookup functions refuse to run outside the trusted system context", async () => {
    const u = await employee("pv-fn", {});
    for (const q of ["SELECT * FROM notify_users_on_line('x','y')", "SELECT * FROM notify_briefing_candidates()", `SELECT * FROM system_user_contact('${u}')`]) {
      await expect(withTenant({ userId: u, organisationId: null }, (tx) => tx.query(q))).rejects.toThrow(/forbidden/);
    }
  });

  it("enqueueAll is idempotent on its own", async () => {
    const u = await employee("idem", {});
    const item = { userId: u, kind: "incident" as const, title: "t", body: "b", dedupeKey: `k-${run}`, channels: { inapp: true, email: true, whatsapp: false } };
    expect(await enqueueAll([item], THU_0730)).toEqual({ created: 2, duplicates: 0, skipped: 0 });
    expect(await enqueueAll([item, item], THU_0730)).toEqual({ created: 0, duplicates: 4, skipped: 0 });
  });
});

describe("QA DEF-011: email subjects cannot inject headers; every email carries a preferences footer", () => {
  it("control characters in a title are neutralised and the footer is appended", async () => {
    const u = await employee("subj", {});
    const nasty = "Hello" + String.fromCharCode(13, 10) + "Bcc: evil@example.test" + String.fromCharCode(0) + " done";
    await enqueueAll([{ userId: u, kind: "announcement", title: nasty, body: "Body text", dedupeKey: `subj-${run}`, channels: { inapp: false, email: true, whatsapp: false } }], THU_0730);
    const seen: { subject: string; text: string }[] = [];
    await deliverQueued({ emailFooter: "Change settings: http://app.test/app/onboarding?step=5", sendEmail: async (to, subject, text) => { if (to.email.includes("nt-subj-")) seen.push({ subject, text }); } }, new Date(THU_0730.getTime() + 3600_000), 100, { userIds: [u] });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.subject).toBe("Hello Bcc: evil@example.test done");
    expect(/[ -]/.test(seen[0]!.subject)).toBe(false);
    expect(seen[0]!.text).toBe("Body text" + String.fromCharCode(10) + String.fromCharCode(10) + "--" + String.fromCharCode(10) + "Change settings: http://app.test/app/onboarding?step=5");
  });
});

