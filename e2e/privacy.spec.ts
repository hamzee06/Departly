import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { closeAppPool } from "../src/db/pool";
import { acceptInvitation, createInvitation } from "../src/modules/employees/invitations";
import { saveStep } from "../src/modules/onboarding/profile";
import { resolveTenant } from "../src/modules/tenancy/withTenant";
import { PW, pageAs, registerSession } from "./helpers";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const run = Date.now();
const e = (t: string) => `pr-${t}-${run}@example.test`;
const NEW_PW = "a completely new passphrase 42";
let owner: pg.Client;
let adminId = "", orgId = "";

const idOf = async (email: string) => (await owner.query("SELECT id FROM users WHERE lower(email)=$1", [email])).rows[0].id as string;

async function joinAndOnboard(page: Page, tag: string, home: string) {
  const email = e(tag);
  const id = await idOf(email);
  const ctx = (await resolveTenant(adminId, orgId)).ctx;
  await acceptInvitation(id, (await createInvitation(ctx, "company_admin", { email })).token);
  await saveStep(id, "home", { homeAddress: home });
  await saveStep(id, "workplace", { workAddress: "1 Canada Square, London E14 5AB" });
  await saveStep(id, "transport", { modes: ["underground"] });
  await saveStep(id, "schedule", { workingDays: [1, 2, 3, 4, 5], arrivalTime: "09:00", maxWalkMinutes: 15, bufferMinutes: 10 });
  await saveStep(id, "notifications", { inapp: true, email: true, whatsapp: false, whatsappConsent: false, workplaceAlerts: true });
  await saveStep(id, "finish", {});
  await page.reload();
  return id;
}

test.beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
});
test.afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

test.describe.serial("privacy: account, consents, export, leaving, erasure", () => {
  test("setup: company with an admin, three employees and a platform admin", async ({ browser }) => {
    const admin = await registerSession(browser, e("admin"), "Ada Admin");
    await admin.getByRole("link", { name: "Register a company instead" }).click();
    await admin.getByLabel("Company name").fill(`PR Co ${run}`);
    await admin.getByLabel(/Number of employees/).fill("10");
    await admin.getByRole("button", { name: "Create company" }).click();
    await expect(admin).toHaveURL(/\/company$/);
    adminId = await idOf(e("admin"));
    orgId = (await owner.query("SELECT id FROM organisations WHERE name=$1", [`PR Co ${run}`])).rows[0].id;

    await joinAndOnboard(await registerSession(browser, e("emp1"), "Erin One"), "emp1", "11 Erin Street, London N1 9GU");
    await joinAndOnboard(await registerSession(browser, e("emp2"), "Evan Two"), "emp2", "22 Evan Avenue, Leeds LS1 4AP");
    await joinAndOnboard(await registerSession(browser, e("emp3"), "Ella Three"), "emp3", "33 Ella Road, Bristol BS1 5TR");
    await registerSession(browser, e("super"), "Sue Super");
    await owner.query("UPDATE users SET platform_role='super_admin' WHERE lower(email)=$1", [e("super")]);
  });

  test("profile: change name; password: wrong current is refused, correct change works and the old password stops working", async ({ browser }) => {
    const page = await pageAs(browser, e("emp1"));
    await page.goto("/app/account");
    await expect(page.getByRole("heading", { name: "Account and privacy" })).toBeVisible();
    await page.getByLabel("Full name").fill("Erin Renamed");
    await page.getByRole("button", { name: "Save name" }).click();
    await expect(page.getByText("Name updated.")).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Full name")).toHaveValue("Erin Renamed");

    await page.getByLabel("Current password").fill("not my password!!");
    await page.getByLabel("New password").fill(NEW_PW);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.locator("p.alert-error")).toContainText("current password is not correct");

    await page.getByLabel("Current password").fill(PW);
    await page.getByLabel("New password").fill("short");
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.locator("p.alert-error")).toBeVisible();

    await page.getByLabel("Current password").fill(PW);
    await page.getByLabel("New password").fill(NEW_PW);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByText(/Password changed/)).toBeVisible();
    // a security notice goes to the account's own address
    await expect.poll(async () => {
      const inbox = await (await fetch("http://localhost:8025")).text();
      const art = inbox.split("<article>").find((a) => a.includes(`to ${e("emp1")}`) && a.includes("Your LeaveBy password was changed"));
      return !!art && art.includes("reset your password immediately");
    }, { timeout: 10_000 }).toBe(true);

    // this session survives; a fresh sign-in needs the new password
    await page.goto("/app");
    await expect(page).toHaveURL(/\/app$/);
    const fresh = await (await browser.newContext()).newPage();
    await fresh.goto("/login");
    await fresh.getByLabel("Email").fill(e("emp1"));
    await fresh.getByLabel("Password").fill(PW);
    await fresh.getByRole("button", { name: "Sign in" }).click();
    await expect(fresh.locator("p.alert-error")).toContainText("Invalid email or password");
    await fresh.getByLabel("Password").fill(NEW_PW);
    await fresh.getByRole("button", { name: "Sign in" }).click();
    await expect(fresh).toHaveURL(/\/app$/);
  });

  test("consents: shown with their state, withdrawn immediately, and the choice is recorded in the history", async ({ browser }) => {
    const page = await pageAs(browser, e("emp1"));
    page.on("dialog", (d) => d.accept());
    await page.goto("/app/account");
    const row = (name: string) => page.locator("div.row", { hasText: name }).filter({ has: page.locator(".badge") }).first();
    await expect(row("Workplace alerts")).toContainText("On");
    await expect(row("Live journey planning")).toContainText("Off");
    await page.getByRole("button", { name: "Turn off workplace alerts" }).click();
    await expect(page.getByText("Consent withdrawn. It takes effect immediately.")).toBeVisible();
    await expect(row("Workplace alerts")).toContainText("Off");
    await page.getByText(/History of your consent choices/).click();
    await expect(page.getByRole("cell", { name: "Opted out of workplace alerts" })).toBeVisible();
    await expect(page.getByRole("cell", { name: /Accepted your organisation's privacy notice/ })).toBeVisible();
    expect((await owner.query("SELECT workplace_alerts FROM notification_preferences WHERE user_id=$1", [await idOf(e("emp1"))])).rows[0].workplace_alerts).toBe(false);
  });

  test("export: a complete JSON copy of my own data, nothing of anyone else's, and no secrets", async ({ browser }) => {
    const page = await pageAs(browser, e("emp1"));
    await page.goto("/app/account");
    const res = await page.context().request.get("/app/account/export");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("application/json");
    expect(res.headers()["content-disposition"]).toContain("leaveby-my-data.json");
    expect(res.headers()["cache-control"]).toContain("no-store");
    const text = await res.text();
    const data = JSON.parse(text);
    expect(data.account).toMatchObject({ email: e("emp1"), fullName: "Erin Renamed" });
    expect(data.commuteProfile.home_address).toBe("11 Erin Street, London N1 9GU");
    expect(data.organisationMemberships[0]).toMatchObject({ organisation: `PR Co ${run}`, role: "employee" });
    expect(data.consents.map((c: { kind: string }) => c.kind)).toContain("workplace_alerts_opt_out");
    for (const other of [e("emp2"), e("emp3"), "Evan Avenue", "Ella Road", "Ada Admin"]) expect(text).not.toContain(other);
    expect(text).not.toMatch(/argon2|password_hash|token_hash/i);

    const anon = await browser.newContext();
    expect([302, 307]).toContain((await anon.request.get("/app/account/export", { maxRedirects: 0 })).status());
  });

  test("leaving an organisation: confirmed, licence freed, admin no longer lists the person, own data kept", async ({ browser }) => {
    const page = await pageAs(browser, e("emp3"));
    page.on("dialog", (d) => d.accept());
    await page.goto("/app/account");
    await expect(page.getByRole("heading", { name: "Your organisations" })).toBeVisible();
    await page.getByRole("button", { name: `Leave PR Co ${run}` }).click();
    await expect(page.getByText(/You have left the organisation/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Your organisations" })).toHaveCount(0);
    await page.goto("/app");
    await expect(page.getByText("You are using LeaveBy as an individual")).toBeVisible();
    await expect(page.getByText("33 Ella Road, Bristol BS1 5TR")).toBeVisible(); // their own data is still theirs

    const admin = await pageAs(browser, e("admin"));
    await admin.goto("/company/employees");
    await expect(admin.getByText(e("emp3"))).toHaveCount(0);
    await expect(admin.getByText(e("emp1")).first()).toBeVisible();
  });

  test("safeguard: the only administrator cannot leave or delete the account", async ({ browser }) => {
    const page = await pageAs(browser, e("admin"));
    page.on("dialog", (d) => d.accept());
    await page.goto("/app/account");
    await page.getByRole("button", { name: `Leave PR Co ${run}` }).click();
    await expect(page.locator("p.alert-error")).toContainText("only administrator");
    await page.getByLabel("Your password").fill(PW);
    await page.getByLabel("Type DELETE to confirm").fill("DELETE");
    await page.getByRole("button", { name: "Permanently delete my account" }).click();
    await expect(page.locator("p.alert-error")).toContainText("only administrator");
    expect((await owner.query("SELECT 1 FROM users WHERE id=$1", [adminId])).rowCount).toBe(1);
  });

  test("erasure: needs the phrase and the password, then deletes everything and signs out", async ({ browser }) => {
    const page = await pageAs(browser, e("emp2"));
    const id = await idOf(e("emp2"));
    await page.goto("/app/account");
    await page.getByLabel("Your password").fill(PW);
    await page.getByLabel("Type DELETE to confirm").fill("delete");
    await page.getByRole("button", { name: "Permanently delete my account" }).click();
    await expect(page.locator("p.alert-error")).toContainText("Type DELETE");
    await page.getByLabel("Your password").fill("wrong password!!");
    await page.getByLabel("Type DELETE to confirm").fill("DELETE");
    await page.getByRole("button", { name: "Permanently delete my account" }).click();
    await expect(page.locator("p.alert-error")).toContainText("password is not correct");
    expect((await owner.query("SELECT 1 FROM users WHERE id=$1", [id])).rowCount).toBe(1);

    const before = (await owner.query("SELECT count(*)::int n FROM memberships WHERE organisation_id=$1 AND status='active'", [orgId])).rows[0].n as number;
    await page.getByLabel("Your password").fill(PW);
    await page.getByLabel("Type DELETE to confirm").fill("DELETE");
    await page.getByRole("button", { name: "Permanently delete my account" }).click();
    await expect(page).toHaveURL(/\/login\?deleted=1/);
    await expect(page.getByText("Your account and personal data have been deleted.")).toBeVisible();
    await expect.poll(async () => {
      const inbox = await (await fetch("http://localhost:8025")).text();
      return inbox.split("<article>").some((a) => a.includes(`to ${e("emp2")}`) && a.includes("Your LeaveBy account was deleted"));
    }, { timeout: 10_000 }).toBe(true);

    expect((await owner.query("SELECT 1 FROM users WHERE id=$1", [id])).rowCount).toBe(0);
    expect((await owner.query("SELECT count(*)::int n FROM commute_profiles WHERE user_id=$1", [id])).rows[0].n).toBe(0);
    expect((await owner.query("SELECT count(*)::int n FROM memberships WHERE organisation_id=$1 AND status='active'", [orgId])).rows[0].n).toBe(before - 1);
    await page.goto("/app");
    await expect(page).toHaveURL(/\/login/); // the session is gone
    await page.getByLabel("Email").fill(e("emp2"));
    await page.getByLabel("Password").fill(PW);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("p.alert-error")).toContainText("Invalid email or password"); // the account no longer exists

    const admin = await pageAs(browser, e("admin"));
    await admin.goto("/company/employees");
    await expect(admin.getByText(e("emp2"))).toHaveCount(0);
    expect(await admin.content()).not.toContain("Evan Avenue");
  });

  test("a platform administrator sees no delete option", async ({ browser }) => {
    const page = await pageAs(browser, e("super"));
    await page.goto("/app/account");
    await expect(page.getByText("Platform administrator accounts cannot be deleted here.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Permanently delete my account" })).toHaveCount(0);
  });

  test("the Account link is reachable from every area", async ({ browser }) => {
    for (const [who, start] of [[e("admin"), "/company"], [e("super"), "/admin"], [e("emp1"), "/app"]] as const) {
      const page = await pageAs(browser, who);
      await page.goto(start);
      await page.getByRole("link", { name: "Account", exact: true }).first().click();
      await expect(page).toHaveURL(/\/app\/account$/);
    }
  });

  test("accessibility and mobile layout of the account page", async ({ browser }) => {
    const problems: string[] = [];
    for (const who of [e("emp1"), e("admin")]) {
      const page = await pageAs(browser, who);
      await page.goto("/app/account");
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
      problems.push(...r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} (${v.nodes.length})`));
    }
    expect(problems).toEqual([]);
    const phone = await pageAs(browser, e("emp1"), { mobile: true });
    await phone.goto("/app/account");
    expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
