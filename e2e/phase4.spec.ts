import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { closeAppPool } from "../src/db/pool";
import { registerUser } from "../src/modules/auth/auth";
import { saveCommuteSettings } from "../src/modules/commute/service";
import { acceptInvitation, createInvitation } from "../src/modules/employees/invitations";
import { fanOutIncidentEvents } from "../src/modules/notifications/incidents";
import { saveStep } from "../src/modules/onboarding/profile";
import { resolveTenant } from "../src/modules/tenancy/withTenant";
import { pollTransport } from "../src/modules/transport/poller";
import { parseLineStatuses } from "../src/modules/transport/tfl";
import type { LineStatus, TransportAdapter } from "../src/modules/transport/types";
import { completeOnboarding, finishOnboardingFromSchedule, pageAs, registerSession } from "./helpers";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const run = Date.now();
const PW = "correct horse battery staple";
const e = (t: string) => `p4-${t}-${run}@example.test`;
const APP = "http://localhost:3101";
let owner: pg.Client;

// Deterministic transport data: the REAL recorded TfL snapshot, written under provider "tfl" via a fake adapter (no network).
const real = parseLineStatuses(JSON.parse(readFileSync("tests/fixtures/tfl-line-status.json", "utf8")), new Date()).lines;
let current: LineStatus[] = real.map((l) => ({ ...l, statuses: l.statuses.map((s) => ({ ...s })) }));
const fakeTfl: TransportAdapter = {
  id: "tfl", displayName: "Transport for London", attribution: "Powered by TfL Open Data",
  async fetchLineStatuses() { return { provider: "tfl", fetchedAt: new Date(), lines: current.map((l) => ({ ...l })) }; },
  async listLines() { return current.map((l) => ({ lineId: l.lineId, name: l.name, mode: l.mode })); },
};
const severe = real.find((l) => l.statuses.some((s) => s.category === "severe"))!;
const calm = real.filter((l) => l.statuses.every((s) => s.category === "good"));
const X = calm[run % calm.length]!; // the line that will become disrupted during this run

const THU_NOON = new Date("2026-12-10T12:00:00Z"); // a working weekday, outside quiet hours, for the alert fan-out

test.beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
});
test.afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

async function makeEmployeeViaModules(adminUserId: string, orgId: string, tag: string) {
  const ctx = (await resolveTenant(adminUserId, orgId)).ctx;
  const email = e(tag);
  const id = (await registerUser({ email, password: PW, fullName: `Peer ${tag}` })).userId;
  await acceptInvitation(id, (await createInvitation(ctx, "company_admin", { email })).token);
  await saveStep(id, "home", { homeAddress: "7 Secret Lane, London SW1A 2AA" });
  await saveStep(id, "workplace", { workAddress: "1 Canada Square, London E14 5AB" });
  await saveStep(id, "transport", { modes: ["underground"] });
  await saveStep(id, "schedule", { workingDays: [1, 2, 3, 4, 5, 6, 7], arrivalTime: "23:55", maxWalkMinutes: 15, bufferMinutes: 0 });
  await saveStep(id, "notifications", { inapp: true, email: true, whatsapp: false, whatsappConsent: false, workplaceAlerts: true });
  await saveStep(id, "finish", {});
  await saveCommuteSettings(id, { typicalJourneyMinutes: 40, disruptionExtraMinutes: 15, lineIds: [severe.lineId, X.lineId], livePlanningConsent: false });
  return id;
}

test.describe.serial("Phase 4: commute intelligence journey", () => {
  let adminId = "", orgId = "", employeeId = "";

  test("setup: seed real transport data, company, 5 peers, and one employee through the UI", async ({ browser }) => {
    await owner.query("UPDATE transport_incidents SET resolved_at = now() WHERE provider='tfl' AND line_id=$1 AND resolved_at IS NULL", [X.lineId]);
    current = real.map((l) => ({ ...l, statuses: l.statuses.map((s) => ({ ...s })) }));
    await pollTransport(fakeTfl, new Date());
    await pollTransport(fakeTfl, new Date());

    const sup = await registerSession(browser, e("super"), "Sue Super");
    await owner.query("UPDATE users SET platform_role='super_admin' WHERE lower(email)=$1", [e("super")]);
    expect(sup).toBeTruthy();

    const admin = await registerSession(browser, e("admin"), "Ada Admin");
    await admin.getByRole("link", { name: "Register a company instead" }).click();
    await admin.getByLabel("Company name").fill(`P4 Co ${run}`);
    await admin.getByLabel(/Number of employees/).fill("40");
    await admin.getByRole("button", { name: "Create company" }).click();
    await expect(admin).toHaveURL(/\/company$/);
    adminId = (await owner.query("SELECT id FROM users WHERE lower(email)=$1", [e("admin")])).rows[0].id;
    orgId = (await owner.query("SELECT id FROM organisations WHERE name=$1", [`P4 Co ${run}`])).rows[0].id;

    for (let i = 0; i < 5; i++) await makeEmployeeViaModules(adminId, orgId, `peer${i}`);

    // the 6th employee does the real onboarding in the browser
    const emp = await registerSession(browser, e("emp"), "Eve Employee");
    employeeId = (await owner.query("SELECT id FROM users WHERE lower(email)=$1", [e("emp")])).rows[0].id;
    const ctx = (await resolveTenant(adminId, orgId)).ctx;
    await acceptInvitation(employeeId, (await createInvitation(ctx, "company_admin", { email: e("emp") })).token);
    await emp.goto("/app/onboarding");
    await completeOnboarding(emp, { home: "10 Downing Street, London SW1A 2AA", workAddress: "1 Canada Square, London E14 5AB" });
    await finishOnboardingFromSchedule(emp);
    await owner.query("UPDATE commute_profiles SET working_days='{1,2,3,4,5,6,7}', arrival_time='23:55' WHERE user_id=$1", [employeeId]);
  });

  test("employee sets commute preferences; consent is explicit; Today shows a real departure with data freshness and attribution", async ({ browser }) => {
    await owner.query("UPDATE notification_preferences SET workplace_alerts = true WHERE user_id=$1", [employeeId]);
    const page = await pageAs(browser, e("emp"));
    await page.goto("/app/commute");
    await expect(page.getByRole("heading", { name: "My commute" })).toBeVisible();
    await page.getByLabel(/typical door-to-door/).fill("45");
    await page.getByLabel(/Extra minutes/).fill("15");
    await page.getByLabel(severe.name, { exact: true }).check();
    await page.getByLabel(X.name, { exact: true }).check();
    const consent = page.getByLabel(/Use live journey planning/);
    await expect(consent).not.toBeChecked(); // never on by default
    await expect(page.getByText(/home and work postcodes/)).toBeVisible();
    await expect(page.getByText("Postcodes found: SW1A 2AA → E14 5AB")).toBeVisible();
    await consent.check();
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText(/Saved\./)).toBeVisible();
    await consent.uncheck(); // turn it back off so this test never calls the live planner
    await page.getByRole("button", { name: "Save" }).click();
    // the first "Saved." message may still be on screen, so wait for the withdrawal itself
    await expect.poll(async () => (await owner.query("SELECT kind FROM consents WHERE user_id=$1 AND kind LIKE 'tfl_journey%' ORDER BY accepted_at", [employeeId])).rows.map((r) => r.kind), { timeout: 10_000 })
      .toEqual(["tfl_journey_planner_postcodes", "tfl_journey_planner_postcodes_withdrawn"]);

    await page.goto("/app");
    await expect(page.getByText("Today's commute")).toBeVisible();
    await expect(page.getByText("Leave by", { exact: true })).toBeVisible();
    await expect(page.getByText("22:45").first()).toBeVisible(); // 23:55 - 10 min buffer (wizard default) - 45 min journey - 15 min allowance because the chosen line is seriously disrupted
    await expect(page.getByText(/At risk|Minor delay|Likely late/).first()).toBeVisible();
    await expect(page.getByText(severe.name + ": Severe delays")).toBeVisible();
    await expect(page.getByText(/Estimated from your typical journey time of 45 minutes, plus 15 minutes/)).toBeVisible();
    await expect(page.getByText(/Transport status updated (just now|[0-9]+ minutes? ago|[0-9]+ hours ago)/)).toBeVisible();
    await expect(page.getByText(/Powered by TfL Open Data/).first()).toBeVisible();
  });

  test("a new serious disruption alerts each affected person exactly once; the inbox and unread badge work", async ({ browser }) => {
    current = current.map((l) => (l.lineId === X.lineId ? { ...l, statuses: [{ ...l.statuses[0]!, rawSeverity: 2, category: "suspended", description: "Suspended", reason: `${X.name}: No service while engineers repair a signal fault.` }] } : l));
    const poll = await pollTransport(fakeTfl, new Date());
    const opened = poll.events.filter((ev) => ev.type === "opened" && ev.lineId === X.lineId);
    expect(opened).toHaveLength(1);
    const first = await fanOutIncidentEvents(poll.events, THU_NOON, APP);
    expect(first.created).toBeGreaterThanOrEqual(12); // 6 people x (in-app + email)
    const again = await fanOutIncidentEvents(poll.events, THU_NOON, APP);
    expect(again.created).toBe(0);
    await pollTransport(fakeTfl, new Date()); // re-poll the same data: no new events
    expect((await owner.query("SELECT count(*)::int n FROM notifications WHERE user_id=$1 AND kind='incident' AND meta->>'lineId'=$2", [employeeId, X.lineId])).rows[0].n).toBe(2);

    const page = await pageAs(browser, e("emp"));
    await page.goto("/app");
    await expect(page.getByRole("link", { name: /Notifications \(\d+ new\)/ })).toBeVisible();
    await expect(page.getByText(`${X.name}: Suspended`).first()).toBeVisible(); // also shown under "Your lines right now"
    await page.goto("/app/notifications");
    const card = page.getByRole("article", { name: `${X.name}: Suspended` });
    await expect(card).toBeVisible();
    await expect(card.getByText("No service while engineers repair a signal fault.")).toBeVisible();
    await expect(card.getByText("Disruption")).toBeVisible();
    await card.getByRole("button", { name: "Mark as read" }).click();
    await expect(page.getByRole("link", { name: /Notifications \(\d+ new\)/ })).toHaveCount(0);
  });

  test("company admin sends a workplace alert: suggested wording, audience counted, delivery tracked, employees receive it", async ({ browser }) => {
    const page = await pageAs(browser, e("admin"));
    await page.goto("/company/alerts");
    await expect(page.getByRole("heading", { name: "Workplace alerts" })).toBeVisible();
    await expect(page.getByText(`${X.name}: Suspended`).first()).toBeVisible(); // "Disruption right now"
    await page.getByLabel("Who should receive it?").selectOption({ label: `Only people who use ${X.name} (currently disrupted)` });
    await expect(page.getByLabel("Message")).toHaveValue(new RegExp(`Major ${X.name} disruption detected this morning`));
    await page.getByRole("button", { name: "Send alert" }).click();
    await expect(page.getByText(/Alert sent to 6 employees who opted in/)).toBeVisible();
    await expect(page.getByRole("row", { name: new RegExp(`${X.name} disruption`) })).toContainText("6 employees");
    await expect(page.getByRole("row", { name: new RegExp(`${X.name} disruption`) })).toContainText("6 delivered, 0 read");

    // sending the very same alert again is refused
    await page.getByLabel("Who should receive it?").selectOption({ label: `Only people who use ${X.name} (currently disrupted)` });
    await page.getByRole("button", { name: "Send alert" }).click();
    await expect(page.locator("p.alert-error")).toContainText("already sent today");

    const emp = await pageAs(browser, e("emp"));
    await emp.goto("/app/notifications");
    await expect(emp.getByText("From your workplace").first()).toBeVisible();
    await expect(emp.getByText(/Sent by P4 Co .* through LeaveBy/).first()).toBeVisible();
  });

  test("reports show group statistics only, hide small groups, never expose individuals, and export as CSV", async ({ browser }) => {
    const page = await pageAs(browser, e("admin"));
    await page.goto("/company/reports");
    await expect(page.getByRole("heading", { name: "Commute reports" })).toBeVisible();
    const statCard = (label: string) => page.locator(".stat", { hasText: label });
    await expect(statCard("Employees with commute set up")).toContainText("6");
    await expect(statCard("Opted in to workplace alerts")).toContainText("6");
    await expect(page.getByRole("row", { name: new RegExp(`${X.name}\\s+6`) })).toBeVisible();
    await expect(page.getByRole("row", { name: new RegExp(`${severe.name}\\s+6`) })).toBeVisible();
    await expect(page.getByText(/estimates/i).first()).toBeVisible();
    await expect(page.getByText(/Hidden \(fewer than 5\)/).first()).toBeVisible();
    const html = await page.content();
    for (const secret of ["Secret Lane", "Canada Square", "SW1A", "Peer peer", "@example.test"]) expect(html, secret).not.toContain(secret);

    const csv = await (await page.context().request.get("/company/reports/export")).text();
    expect(csv).toContain("Configured commuters,6");
    expect(csv).toContain(`Lines in use,${X.name},6`);
    expect(csv).toContain("ESTIMATES");
    for (const secret of ["Secret Lane", "@example.test", "Peer "]) expect(csv).not.toContain(secret);
  });

  test("admin pages never contain employees' addresses or routes", async ({ browser }) => {
    const page = await pageAs(browser, e("admin"));
    for (const path of ["/company", "/company/employees", "/company/alerts", "/company/reports", "/company/billing"]) {
      await page.goto(path);
      const html = await page.content();
      for (const secret of ["Secret Lane", "Canada Square", "Downing Street", "SW1A 2AA"]) expect(html, `${path} leaks ${secret}`).not.toContain(secret);
    }
  });

  test("access control for the new areas", async ({ browser }) => {
    const status = async (email: string, path: string) => (await (await pageAs(browser, email)).context().request.get(path, { maxRedirects: 0 })).status();
    for (const p of ["/company/alerts", "/company/reports", "/company/reports/export", "/admin/system"]) {
      expect(await status(e("emp"), p), `employee ${p}`).toBe(404);
    }
    expect(await status(e("admin"), "/admin/system")).toBe(404);
    expect(await status(e("super"), "/admin/system")).toBe(200);
    expect(await status(e("super"), "/company/alerts")).toBe(404);
    const anon = await browser.newContext();
    for (const p of ["/app/commute", "/app/notifications", "/company/alerts", "/company/reports", "/admin/system"]) {
      expect([302, 307], p).toContain((await anon.request.get(p, { maxRedirects: 0 })).status());
    }
  });

  test("platform health shows transport freshness, recent polls and delivery counts (no content)", async ({ browser }) => {
    const page = await pageAs(browser, e("super"));
    await page.goto("/admin/system");
    await expect(page.getByRole("heading", { name: "System health" })).toBeVisible();
    await expect(page.locator(".stat", { hasText: "Transport data" })).toContainText("Fresh");
    await expect(page.getByRole("heading", { name: "Recent transport polls" })).toBeVisible();
    await expect(page.getByRole("cell", { name: "inapp" }).first()).toBeVisible();
    const html = await page.content();
    expect(html).not.toContain("engineers repair a signal fault"); // message content is never shown to the platform admin
  });

  test("accessibility: no serious/critical axe violations on the new pages", async ({ browser }) => {
    const problems: string[] = [];
    const scan = async (page: Page, path: string) => {
      await page.goto(path);
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
      problems.push(...r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${path}: ${v.id} (${v.nodes.length})`));
    };
    const emp = await pageAs(browser, e("emp"));
    for (const p of ["/app", "/app/commute", "/app/notifications"]) await scan(emp, p);
    const admin = await pageAs(browser, e("admin"));
    for (const p of ["/company", "/company/alerts", "/company/reports"]) await scan(admin, p);
    await scan(await pageAs(browser, e("super")), "/admin/system");
    expect(problems).toEqual([]);
  });

  test("mobile: Today, commute settings and notifications fit a phone screen", async ({ browser }) => {
    const page = await pageAs(browser, e("emp"), { mobile: true });
    for (const p of ["/app", "/app/commute", "/app/notifications"]) {
      await page.goto(p);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), p).toBe(true);
    }
    await page.goto("/app");
    await expect(page.getByText("Leave by", { exact: true })).toBeVisible();
  });
});
