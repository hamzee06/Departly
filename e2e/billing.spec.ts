import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { closeAppPool } from "../src/db/pool";
import { runBillingLifecycle } from "../src/modules/billing/lifecycle";
import { pageAs, registerSession } from "./helpers";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const run = Date.now();
const e = (t: string) => `bill-${t}-${run}@example.test`;
const PLAN_NAME = `E2E Plan ${run}`;
const PLAN_KEY = `e2e${run}`;
let owner: pg.Client;

async function makeCompany(page: Page, name: string, licences: number) {
  await page.getByRole("link", { name: "Register a company instead" }).click();
  await page.getByLabel("Company name").fill(name);
  await page.getByLabel(/Number of employees/).fill(String(licences));
  await page.getByRole("button", { name: "Create company" }).click();
  await expect(page).toHaveURL(/\/company$/);
}

test.beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
});
test.afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

test.describe.serial("billing journey", () => {
  test("setup users: super admin and two company admins", async ({ browser }) => {
    await registerSession(browser, e("super"), "Sue Super");
    await owner.query("UPDATE users SET platform_role='super_admin' WHERE lower(email)=$1", [e("super")]);
    await makeCompany(await registerSession(browser, e("admin"), "Bea Admin"), `Bill Co ${run}`, 5);
    await makeCompany(await registerSession(browser, e("admin2"), "Ben Admin"), `Lapsed Co ${run}`, 5);
  });

  test("super admin creates a plan and sets a monthly price in the UI", async ({ browser }) => {
    const page = await pageAs(browser, e("super"));
    await page.goto("/admin/plans");
    const create = page.locator("form", { hasText: "Create plan" });
    await create.getByLabel(/Key/).fill(PLAN_KEY);
    await create.getByLabel("Name", { exact: true }).fill(PLAN_NAME);
    await create.getByLabel("Bulk invitations").check();
    await create.getByRole("button", { name: "Create plan" }).click();
    await expect(page.getByText(/Plan created/)).toBeVisible({ timeout: 20_000 });

    const card = () => page.locator(".card", { has: page.getByRole("heading", { name: new RegExp(PLAN_NAME) }) });
    await card().getByLabel("Price per licence").fill("12.50");
    await card().getByRole("button", { name: "Set price" }).click();
    await expect(page.getByText(/Price saved/)).toBeVisible({ timeout: 20_000 }); // the plans page grows with every test run on a shared dev DB
    await expect(card().getByText("£12.50")).toBeVisible();
  });

  test("company admin subscribes; invoice shows the right total and payment instructions", async ({ browser }) => {
    const page = await pageAs(browser, e("admin"));
    await page.goto("/company/billing");
    await expect(page.getByText("Trial").first()).toBeVisible();
    const form = page.locator("form", { hasText: "Create invoice" });
    await form.getByLabel("Plan").selectOption({ label: PLAN_NAME });
    await form.getByLabel(/Licences/).fill("3");
    await form.getByRole("button", { name: "Create invoice" }).click();
    await expect(page.getByText(/Invoice LB-\d{6} created/)).toBeVisible();
    await expect(page.getByText("Invoice awaiting payment")).toBeVisible();

    await page.getByRole("link", { name: /View invoice/ }).click();
    await expect(page.getByText("£37.50").first()).toBeVisible(); // 3 x 12.50
    await expect(page.getByText("How to pay")).toBeVisible();
    await expect(page.getByText("Not calculated")).toBeVisible(); // honest about tax
  });

  test("super admin records the bank payment (idempotent) and the subscription activates", async ({ browser }) => {
    const page = await pageAs(browser, e("super"));
    page.on("dialog", (d) => d.accept());
    await page.goto("/admin/invoices?status=open");
    const row = page.getByRole("row", { name: new RegExp(`Bill Co ${run}`) });
    await row.getByLabel(/Payment reference/).fill(`E2E-BANK-${run}`);
    await row.getByRole("button", { name: "Mark paid" }).click();
    await expect(page.getByText("Payment recorded and the subscription updated.")).toBeVisible();

    const admin = await pageAs(browser, e("admin"));
    await admin.goto("/company/billing");
    await expect(admin.getByText("Active").first()).toBeVisible();
    await expect(admin.getByText("1 / 3")).toBeVisible();
    await expect(admin.getByText("Invoice awaiting payment")).toHaveCount(0);
    await expect(admin.getByText("Paid", { exact: false }).first()).toBeVisible();
  });

  test("licence increase creates a prorated invoice (discardable); decrease is scheduled (undoable)", async ({ browser }) => {
    const page = await pageAs(browser, e("admin"));
    page.on("dialog", (d) => d.accept());
    await page.goto("/company/billing");
    const lic = page.locator("form", { hasText: "Update licences" });
    await lic.getByLabel("Number of licences").fill("6");
    await lic.getByRole("button", { name: "Update licences" }).click();
    await expect(page.getByText(/prorated invoice was created/)).toBeVisible();
    await page.getByRole("button", { name: "Discard this change" }).click();
    await expect(page.getByText("Pending change discarded.")).toBeVisible();

    await lic.getByLabel("Number of licences").fill("2");
    await lic.getByRole("button", { name: "Update licences" }).click();
    await expect(page.getByText("Licence reduction scheduled for your next renewal.")).toBeVisible();
    await expect(page.getByText(/Scheduled for your next renewal/)).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(page.getByText("Pending change discarded.")).toBeVisible();
  });

  test("cancel keeps access with a notice; resume restores it", async ({ browser }) => {
    const page = await pageAs(browser, e("admin"));
    page.on("dialog", (d) => d.accept());
    await page.goto("/company/billing");
    await page.getByRole("button", { name: "Cancel subscription" }).click();
    await expect(page.getByText(/Subscription cancelled. You keep access/)).toBeVisible();
    await expect(page.getByText(/Your subscription is cancelled. You keep access until/)).toBeVisible(); // banner on every page
    await page.goto("/company/employees");
    await expect(page.getByText(/You keep access until/)).toBeVisible();
    await page.getByLabel("Work email").fill(e("invitee"));
    await page.getByRole("button", { name: "Send invitation" }).click();
    await expect(page.getByText(`Invitation sent to ${e("invitee")}.`)).toBeVisible(); // still allowed until the period ends
    await page.goto("/company/billing");
    await page.getByRole("button", { name: "Resume subscription" }).click();
    await expect(page.getByText("Subscription resumed.")).toBeVisible();
  });

  test("an expired trial is read-only: banner everywhere, invitations refused, billing still reachable", async ({ browser }) => {
    const { rows } = await owner.query("SELECT id FROM organisations WHERE name=$1", [`Lapsed Co ${run}`]);
    const orgId = rows[0].id as string;
    await owner.query("UPDATE subscriptions SET trial_ends_at = now() - interval '1 day' WHERE organisation_id=$1", [orgId]);
    const acts = await runBillingLifecycle(new Date(), undefined, { organisationIds: [orgId] });
    expect(acts.map((a) => a.action)).toEqual(["trial_expired"]);

    const page = await pageAs(browser, e("admin2"));
    await page.goto("/company");
    await expect(page.getByRole("alert").filter({ hasText: /read-only/ })).toBeVisible();
    await page.goto("/company/employees");
    await page.getByLabel("Work email").fill(e("blocked"));
    await page.getByRole("button", { name: "Send invitation" }).click();
    await expect(page.locator("p.alert-error").filter({ hasText: /read-only/ }).first()).toBeVisible();
    await page.goto("/company/billing");
    await expect(page.getByRole("heading", { name: "Billing" })).toBeVisible();
    await expect(page.getByText("Expired").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Create invoice" })).toBeVisible();
  });

  test("super admin suspends a company: its admin is locked out (404); reactivation restores access", async ({ browser }) => {
    const page = await pageAs(browser, e("super"));
    page.on("dialog", (d) => d.accept());
    await page.goto(`/admin/companies?q=${encodeURIComponent(`Bill Co ${run}`)}`);
    const row = () => page.getByRole("row", { name: new RegExp(`Bill Co ${run}`) });
    await row().getByLabel(/Suspension reason/).fill("e2e test suspension");
    await row().getByRole("button", { name: "Suspend" }).click();
    await expect(page.getByText("Company suspended.")).toBeVisible();

    const admin = await pageAs(browser, e("admin"));
    expect((await admin.goto("/company"))?.status()).toBe(404);
    expect((await admin.goto("/company/billing"))?.status()).toBe(404);

    await row().getByRole("button", { name: "Reactivate" }).click();
    await expect(page.getByText("Company reactivated.")).toBeVisible();
    expect((await admin.goto("/company/billing"))?.status()).toBe(200);
  });

  test("companies list: search narrows results; wildcard characters are literal", async ({ browser }) => {
    const page = await pageAs(browser, e("super"));
    await page.goto(`/admin/companies?q=${encodeURIComponent(`Lapsed Co ${run}`)}`);
    await expect(page.getByRole("heading", { name: "Companies (1)" })).toBeVisible();
    await page.goto("/admin/companies?q=%25");
    await expect(page.getByRole("heading", { name: "Companies (0)" })).toBeVisible();
    await page.goto("/admin/companies");
    expect(await page.locator("tbody tr").count()).toBeLessThanOrEqual(25);
  });

  test("access control: admin areas stay 404 for non-super-admins; billing is admin-only", async ({ browser }) => {
    const status = async (email: string, path: string) => {
      const page = await pageAs(browser, email);
      return (await page.context().request.get(path, { maxRedirects: 0 })).status();
    };
    for (const p of ["/admin/plans", "/admin/companies", "/admin/invoices", "/admin/audit"]) {
      expect(await status(e("admin"), p), `company admin ${p}`).toBe(404);
      expect(await status(e("super"), p), `super admin ${p}`).toBe(200);
    }
    expect(await status(e("super"), "/company/billing")).toBe(404); // platform admin is not a company admin
    const anon = await browser.newContext();
    for (const p of ["/company/billing", "/admin/plans"]) expect([302, 307]).toContain((await anon.request.get(p, { maxRedirects: 0 })).status());
  });

  test("audit log shows the billing events; filter values are never reflected", async ({ browser }) => {
    const page = await pageAs(browser, e("super"));
    await page.goto("/admin/audit");
    await expect(page.getByRole("cell", { name: "payment.succeeded" }).first()).toBeVisible();
    await expect(page.getByRole("cell", { name: "company.suspended" }).first()).toBeVisible();
    await page.goto("/admin/invoices?status=<script>alert(1)</script>");
    expect(await page.content()).not.toContain("<script>alert(1)</script>");
  });

  test("accessibility: billing and admin pages have no serious/critical axe violations", async ({ browser }) => {
    const problems: string[] = [];
    const scan = async (page: Page, path: string) => {
      await page.goto(path);
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
      problems.push(...r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${path}: ${v.id} (${v.nodes.length})`));
    };
    const a = await pageAs(browser, e("admin"));
    await scan(a, "/company/billing");
    const s = await pageAs(browser, e("super"));
    for (const p of ["/admin", "/admin/plans", "/admin/companies", "/admin/invoices", "/admin/audit"]) await scan(s, p);
    expect(problems).toEqual([]);
  });
});
