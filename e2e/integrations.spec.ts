import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { closeAppPool } from "../src/db/pool";
import { registerUser } from "../src/modules/auth/auth";
import { acceptInvitation, createInvitation } from "../src/modules/employees/invitations";
import { registerCompany } from "../src/modules/organisations/registerCompany";
import { resolveTenant } from "../src/modules/tenancy/withTenant";
import { BASE, login, PW } from "./helpers";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const run = Date.now();
const e = (t: string) => `ig-${t}-${run}@example.test`;
let owner: pg.Client;
let orgId = "";
let apiKey = "";

async function loggedIn(browser: Browser, email: string, mobile = false): Promise<Page> {
  const ctx = await browser.newContext(mobile ? { viewport: { width: 375, height: 700 } } : {});
  const page = await ctx.newPage();
  await login(page, email);
  return page;
}
/** Requests with NO cookies at all: exactly what an HR system would send. */
async function api(browser: Browser, path: string, init: { key?: string; method?: string; body?: unknown; raw?: string } = {}) {
  const ctx = await browser.newContext();
  try {
    const headers: Record<string, string> = {};
    if (init.key) headers.Authorization = `Bearer ${init.key}`;
    if (init.body !== undefined || init.raw !== undefined) headers["Content-Type"] = "application/json";
    const res = await ctx.request.fetch(`${BASE}${path}`, { method: init.method ?? "GET", headers, data: init.raw ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined) });
    const text = await res.text();
    return { status: res.status(), headers: res.headers(), text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  } finally { await ctx.close(); }
}

test.beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
});
test.afterAll(async () => { await owner.end(); await closeAppPool(); });

test.describe.serial("integrations: API keys, webhooks, platform analytics", () => {
  test("setup: an Enterprise company with an employee, a Starter company, and a super admin", async () => {
    const admin = (await registerUser({ email: e("admin"), password: PW, fullName: "Ivy Integrator" })).userId;
    orgId = (await registerCompany(admin, { name: `Integ Co ${run}`, planKey: "enterprise", licenceLimit: 20 })).organisationId;
    const ctx = (await resolveTenant(admin, orgId)).ctx;
    const emp = (await registerUser({ email: e("emp"), password: PW, fullName: "Eli Employee" })).userId;
    await acceptInvitation(emp, (await createInvitation(ctx, "company_admin", { email: e("emp") })).token);
    const sAdmin = (await registerUser({ email: e("starter"), password: PW, fullName: "Sia Starter" })).userId;
    await registerCompany(sAdmin, { name: `Starter Co ${run}`, planKey: "starter", licenceLimit: 5 });
    const sa = (await registerUser({ email: e("sa"), password: PW, fullName: "Pat Platform" })).userId;
    await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [sa]);
  });

  test("create an API key: the secret appears once and is never shown again", async ({ browser }) => {
    const page = await loggedIn(browser, e("admin"));
    await page.goto("/company/integrations");
    await expect(page.getByRole("heading", { name: "Integrations", level: 1 })).toBeVisible();
    await expect(page.getByText(/no pre-built connectors to named HR products/i)).toBeVisible();   // honest about what exists
    await page.getByLabel("Key name").fill("HR sync");
    await page.getByLabel(/Send invitations/).check();
    await page.getByRole("button", { name: "Create API key" }).click();
    const secret = page.getByTestId("secret");
    await expect(secret).toBeVisible();
    apiKey = (await secret.innerText()).trim();
    expect(apiKey).toMatch(/^lbk_[A-Za-z0-9_-]{40,}$/);
    await expect(page.getByText(/shown only once/i)).toBeVisible();

    await page.reload();
    await expect(page.getByTestId("secret")).toHaveCount(0);
    const row = page.locator("tr", { hasText: "HR sync" });
    await expect(row).toContainText(apiKey.slice(0, 8));
    await expect(row).not.toContainText(apiKey);
    await expect(row).toContainText("roster:read, roster:write");
    expect((await page.content())).not.toContain(apiKey);
    const db = (await owner.query("SELECT key_hash FROM api_keys WHERE organisation_id=$1", [orgId])).rows.map((r) => r.key_hash).join();
    expect(db).not.toContain(apiKey);

    // validation message, not a crash
    await page.getByLabel("Key name").fill("No permissions");
    await page.getByLabel(/Read the employee list/).uncheck();
    await page.getByLabel(/Send invitations/).uncheck();
    await page.getByRole("button", { name: "Create API key" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Choose at least one permission" })).toBeVisible();
  });

  test("the REST API: authentication, scopes, privacy of the data, errors", async ({ browser }) => {
    // 1. no key / bad key / cookie session are all refused the same way
    for (const key of [undefined, "lbk_" + "a".repeat(43), "garbage"]) {
      const r = await api(browser, "/api/v1/roster", { key });
      expect(r.status, String(key)).toBe(401);
      expect(r.json.error.code).toBe("unauthorized");
    }
    const adminPage = await loggedIn(browser, e("admin"));
    expect((await adminPage.context().request.get(`${BASE}/api/v1/roster`)).status()).toBe(401);   // a logged-in browser session is NOT an API credential

    // 2. roster: account-level data only
    const roster = await api(browser, "/api/v1/roster", { key: apiKey });
    expect(roster.status).toBe(200);
    expect(roster.headers["cache-control"]).toContain("no-store");
    expect(roster.headers["x-content-type-options"]).toBe("nosniff");
    expect(roster.json.total).toBe(2);
    expect(roster.json.people.map((p: { email: string }) => p.email).sort()).toEqual([e("admin"), e("emp")]);
    expect(Object.keys(roster.json.people[0]).sort()).toEqual(["department", "email", "fullName", "membershipId", "role", "status"]);
    expect((await api(browser, "/api/v1/roster?pageSize=1&page=2", { key: apiKey })).json.people).toHaveLength(1);

    // 3. missing scope => 403 (the key has roster:read + roster:write but not reports:read)
    const rep = await api(browser, "/api/v1/reports/commute", { key: apiKey });
    expect(rep.status).toBe(403);
    expect(rep.json.error.message).toContain("reports:read");

    // 4. diff changes nothing and never proposes removal
    const diff = await api(browser, "/api/v1/roster/diff", { key: apiKey, method: "POST", body: { people: [{ email: e("emp") }, { email: e("newhire") }] } });
    expect(diff.status).toBe(200);
    expect(diff.json).toEqual({ toInvite: [e("newhire")], alreadyMembers: [e("emp")], alreadyInvited: [], inLeaveByNotInHr: [e("admin")] });

    // 5. invitations
    const inv = await api(browser, "/api/v1/roster/invitations", { key: apiKey, method: "POST", body: { people: [{ email: e("newhire"), department: "Finance" }, { email: e("emp") }] } });
    expect(inv.status).toBe(200);
    expect(inv.json.outcomes).toEqual(expect.arrayContaining([{ email: e("newhire"), outcome: "sent" }, expect.objectContaining({ email: e("emp"), outcome: "skipped" })]));
    expect((await owner.query("SELECT count(*)::int n FROM invitations WHERE organisation_id=$1 AND lower(email)=$2 AND status='pending'", [orgId, e("newhire")])).rows[0].n).toBe(1);

    // 6. bad input is a 400 with a message, never a 500
    expect((await api(browser, "/api/v1/roster/diff", { key: apiKey, method: "POST", raw: "{not json" })).status).toBe(400);
    expect((await api(browser, "/api/v1/roster/diff", { key: apiKey, method: "POST", body: { people: [{ email: "nope" }] } })).status).toBe(400);
    expect((await api(browser, "/api/v1/roster/diff", { key: apiKey, method: "POST", body: {} })).status).toBe(400);

    // 7. the OpenAPI document is public and describes the same endpoints
    const spec = await api(browser, "/api/v1/openapi.json");
    expect(spec.status).toBe(200);
    expect(Object.keys(spec.json.paths).sort()).toEqual(["/reports/commute", "/roster", "/roster/diff", "/roster/invitations"]);
  });

  test("a read-only key cannot send invitations; the plan is re-checked on every request", async ({ browser }) => {
    const page = await loggedIn(browser, e("admin"));
    await page.goto("/company/integrations");
    await page.getByLabel("Key name").fill("Read only");
    await page.getByRole("button", { name: "Create API key" }).click();
    const ro = (await page.getByTestId("secret").innerText()).trim();
    expect((await api(browser, "/api/v1/roster", { key: ro })).status).toBe(200);
    const denied = await api(browser, "/api/v1/roster/invitations", { key: ro, method: "POST", body: { people: [{ email: e("x") }] } });
    expect(denied.status).toBe(403);

    // downgrade the plan: the SAME key now gets 402 straight away
    const starter = (await owner.query("SELECT id FROM subscription_plans WHERE key='starter'")).rows[0].id;
    const enterprise = (await owner.query("SELECT id FROM subscription_plans WHERE key='enterprise'")).rows[0].id;
    await owner.query("UPDATE subscriptions SET plan_id=$2 WHERE organisation_id=$1", [orgId, starter]);
    try {
      const r = await api(browser, "/api/v1/roster", { key: ro });
      expect(r.status).toBe(402);
      expect(r.json.error.code).toBe("plan_required");
      await page.goto("/company/integrations");
      await expect(page.getByText("Not included in your plan")).toBeVisible();
    } finally {
      await owner.query("UPDATE subscriptions SET plan_id=$2 WHERE organisation_id=$1", [orgId, enterprise]);
    }
    expect((await api(browser, "/api/v1/roster", { key: ro })).status).toBe(200);
  });

  test("revoking a key stops it immediately", async ({ browser }) => {
    const page = await loggedIn(browser, e("admin"));
    await page.goto("/company/integrations");
    expect((await api(browser, "/api/v1/roster", { key: apiKey })).status).toBe(200);
    page.on("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Revoke API key HR sync" }).click();
    await expect(page.getByText("API key revoked. It stops working immediately.")).toBeVisible();
    expect((await api(browser, "/api/v1/roster", { key: apiKey })).status).toBe(401);
    await expect(page.locator("tr", { hasText: "HR sync" })).toContainText("Revoked");
  });

  test("webhooks: unsafe URLs are refused; a valid one shows its secret once and can be tested, disabled and deleted", async ({ browser }) => {
    const page = await loggedIn(browser, e("admin"));
    await page.goto("/company/integrations");
    for (const [url, msg] of [["http://hooks.example.com/x", /must use https/i], ["https://127.0.0.1/x", /not allowed/i], ["https://169.254.169.254/latest", /not allowed/i]] as const) {
      await page.getByLabel("Endpoint URL (https)").fill(url);
      await page.getByRole("button", { name: "Add webhook" }).click();
      await expect(page.getByRole("alert").filter({ hasText: msg }), url).toBeVisible();
    }
    // React 19 resets the form once the previous action settles; make sure our values are in before submitting
    await expect(page.getByRole("button", { name: "Add webhook" })).toBeEnabled();
    await expect(async () => {
      await page.getByLabel("Endpoint URL (https)").fill("https://hooks.example.com/leaveby");
      await page.getByLabel("Description (optional)").fill("HR system");
      await expect(page.getByLabel("Endpoint URL (https)")).toHaveValue("https://hooks.example.com/leaveby");
    }).toPass({ timeout: 10_000 });
    await page.getByRole("button", { name: "Add webhook" }).click();
    // surface the real reason if the add is refused, instead of timing out on the secret
    const shown = await page.getByTestId("secret").first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
    if (!shown) {
      const texts = await page.locator("p.alert-error").allInnerTexts();
      const url = await page.getByLabel("Endpoint URL (https)").inputValue();
      throw new Error(`Add webhook did not show a secret. Error text on page: ${JSON.stringify(texts)}; URL field now: ${JSON.stringify(url)}`);
    }
    const secret = (await page.getByTestId("secret").first().innerText()).trim();
    expect(secret).toMatch(/^whsec_/);
    await page.reload();
    await expect(page.getByTestId("secret")).toHaveCount(0);
    expect(await page.content()).not.toContain(secret);
    await expect(page.locator("tr", { hasText: "hooks.example.com" })).toContainText("Active");

    // a membership change queues a signed event for the endpoint (visible in the delivery list once attempted)
    await page.getByRole("button", { name: "Send test event to https://hooks.example.com/leaveby" }).click();
    await expect(page.getByText(/Test event queued/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Recent deliveries" })).toBeVisible();
    expect((await owner.query("SELECT count(*)::int n FROM webhook_deliveries WHERE organisation_id=$1 AND event_type='webhook.test'", [orgId])).rows[0].n).toBe(1);

    // rotating shows a NEW secret once
    await page.getByRole("button", { name: "Rotate signing secret for https://hooks.example.com/leaveby" }).click();
    const rotated = (await page.getByTestId("secret").first().innerText()).trim();
    expect(rotated).toMatch(/^whsec_/);
    expect(rotated).not.toBe(secret);

    await page.getByRole("button", { name: "Disable webhook https://hooks.example.com/leaveby" }).click();
    await expect(page.locator("tr", { hasText: "hooks.example.com" })).toContainText("Disabled");
    await page.getByRole("button", { name: "Delete webhook https://hooks.example.com/leaveby" }).click();
    await expect(page.getByText("Webhook deleted.")).toBeVisible();
    await expect(page.locator("tr", { hasText: "hooks.example.com" })).toHaveCount(0);
  });

  test("access control: employees, Starter companies and anonymous visitors", async ({ browser }) => {
    const emp = await loggedIn(browser, e("emp"));
    const r = await emp.goto("/company/integrations");
    expect(r?.status()).toBe(404);
    const starter = await loggedIn(browser, e("starter"));
    await starter.goto("/company/integrations");
    await expect(starter.getByText("Not included in your plan")).toBeVisible();
    await expect(starter.getByLabel("Key name")).toHaveCount(0);
    const anon = await browser.newContext();
    expect([302, 307]).toContain((await anon.request.get(`${BASE}/company/integrations`, { maxRedirects: 0 })).status());
    expect([302, 307]).toContain((await anon.request.get(`${BASE}/admin/analytics`, { maxRedirects: 0 })).status());
    const emp2 = await emp.goto("/admin/analytics");
    expect([403, 404]).toContain(emp2?.status());
  });

  test("platform analytics: counts only, super admin only, CSV export", async ({ browser }) => {
    const page = await loggedIn(browser, e("sa"));
    await page.goto("/admin/analytics");
    await expect(page.getByRole("heading", { name: "Platform analytics", level: 1 })).toBeVisible();
    await expect(page.getByText("Counts only.")).toBeVisible();
    for (const label of ["Companies", "Active users", "Licences assigned", "API keys active", "Webhook backlog"]) await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
    const body = await page.locator("main").innerText();
    expect(body).not.toContain("@example.test");
    expect(body).not.toContain(`Integ Co ${run}`);
    const csv = await page.context().request.get(`${BASE}/admin/analytics/export`);
    expect(csv.status()).toBe(200);
    expect(csv.headers()["content-type"]).toContain("text/csv");
    const text = await csv.text();
    expect(text).toContain("metric,value");
    expect(text).not.toContain("@");
  });

  test("company report offers print/save-as-PDF without claiming server-side PDF generation", async ({ browser }) => {
    const page = await loggedIn(browser, e("admin"));
    await page.goto("/company/reports");
    await expect(page.getByRole("button", { name: "Print or save as PDF" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Export CSV" })).toBeVisible();
  });

  test("accessibility and phone layout", async ({ browser }) => {
    const problems: string[] = [];
    const scan = async (page: Page, path: string) => {
      await page.goto(path);
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
      problems.push(...r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${path}: ${v.id} (${v.nodes.length})`));
    };
    const admin = await loggedIn(browser, e("admin"));
    await admin.goto("/company/integrations");
    await admin.getByLabel("Key name").fill("A11y key");
    await admin.getByRole("button", { name: "Create API key" }).click();
    await expect(admin.getByTestId("secret")).toBeVisible();
    const withSecret = await new AxeBuilder({ page: admin }).withTags(["wcag2a", "wcag2aa"]).analyze();
    problems.push(...withSecret.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `secret reveal: ${v.id}`));
    await scan(admin, "/company/integrations");
    await scan(admin, "/company/reports");
    await scan(await loggedIn(browser, e("sa")), "/admin/analytics");
    expect(problems).toEqual([]);

    const phone = await loggedIn(browser, e("admin"), true);
    for (const p of ["/company/integrations", "/company/reports"]) {
      await phone.goto(p);
      expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), p).toBe(true);
    }
  });
});
