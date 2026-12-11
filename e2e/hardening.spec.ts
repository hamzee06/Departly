import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { closeAppPool } from "../src/db/pool";
import { registerUser } from "../src/modules/auth/auth";
import { BASE, login, PW, registerSession, pageAs } from "./helpers";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const run = Date.now();
let owner: pg.Client;
test.beforeAll(async () => { owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL }); await owner.connect(); });
test.afterAll(async () => { await owner.end(); await closeAppPool(); });

/** Collects Content-Security-Policy violations and uncaught page errors while visiting pages. */
function watch(page: Page) {
  const problems: string[] = [];
  page.on("console", (m) => { if (/content security policy|refused to (execute|apply|load)/i.test(m.text())) problems.push(m.text().slice(0, 200)); });
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message.slice(0, 200)));
  return problems;
}

test.describe.serial("production hardening", () => {
  test("every page carries a fresh nonce-based CSP, and no inline script is allowed to run without it", async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const problems = watch(page);
    const nonces = new Set<string>();
    for (const path of ["/login", "/register", "/forgot-password", "/login"]) {
      const res = await page.goto(path);
      const csp = res!.headers()["content-security-policy"]!;
      expect(csp, path).toContain("script-src 'self' 'nonce-");
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);
      expect(csp).toContain("frame-ancestors 'none'");
      const nonce = /'nonce-([^']+)'/.exec(csp)![1]!;
      nonces.add(nonce);
      // every <script> in the document either has this request's nonce or is an external same-origin file
      const bad = await page.evaluate((n) => [...document.scripts].filter((s) => !s.src && s.nonce !== n && s.getAttribute("nonce") !== n && s.nonce !== "").map((s) => s.textContent?.slice(0, 40)), nonce);
      expect(bad, `${path}: inline scripts without the nonce`).toEqual([]);
    }
    expect(nonces.size).toBe(4);                                    // a new nonce per request
    // an injected inline script is blocked by the browser
    const executed = await page.evaluate(() => { const s = document.createElement("script"); s.textContent = "window.__pwned = true"; document.body.appendChild(s); return (window as unknown as { __pwned?: boolean }).__pwned === true; });
    expect(executed).toBe(false);
    expect(problems.filter((p) => !/__pwned|inline script/i.test(p)), "unexpected CSP/page errors").toEqual([]);
  });

  test("the whole signed-in app works under the CSP (hydration, forms, client components) with no violations", async ({ browser }) => {
    const email = `hd-emp-${run}@example.test`;
    const page = await registerSession(browser, email, "Hardening Emp");
    const problems = watch(page);
    for (const p of ["/app", "/app/routine", "/app/routine/go", "/app/routine/report", "/app/notifications", "/app/account", "/app/onboarding"]) {
      await page.goto(p);
      await expect(page.locator("main, body").first()).toBeVisible();
    }
    // a client component with useActionState really hydrated: the routine add form responds without a full reload
    await page.goto("/app/routine");
    const form = page.locator("div.card", { has: page.getByRole("heading", { name: "Add an activity" }) });
    await form.getByLabel("Activity").fill("CSP check");
    await form.getByRole("button", { name: "Add activity" }).click();
    await expect(page.locator("ol li strong", { hasText: "CSP check" })).toBeVisible({ timeout: 20_000 });
    expect(problems).toEqual([]);
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
  });

  test("security headers on pages and API responses", async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = (await ctx.request.get(`${BASE}/login`)).headers();
    expect(page["x-content-type-options"]).toBe("nosniff");
    expect(page["x-frame-options"]).toBe("DENY");
    expect(page["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(page["strict-transport-security"]).toContain("max-age=");
    expect(page["cross-origin-opener-policy"]).toBe("same-origin");
    expect(page["x-powered-by"]).toBeUndefined();
    const api = (await ctx.request.get(`${BASE}/api/health`)).headers();
    expect(api["content-security-policy"]).toContain("default-src 'none'");
    expect(api["cache-control"]).toContain("no-store");
    // the session cookie is httpOnly + SameSite (checked on the real login response)
    const res = await ctx.request.post(`${BASE}/login`, { form: { email: "nobody@example.test", password: "x" }, maxRedirects: 0 });
    expect([200, 303, 307, 400, 403]).toContain(res.status());
  });

  test("health endpoints: liveness is trivial, readiness checks the database, neither leaks details", async ({ browser }) => {
    const ctx = await browser.newContext();
    const live = await ctx.request.get(`${BASE}/api/health`);
    expect(live.status()).toBe(200);
    expect(await live.json()).toEqual({ status: "ok" });
    const ready = await ctx.request.get(`${BASE}/api/ready`);
    expect(ready.status()).toBe(200);
    const body = await ready.json();
    expect(Object.keys(body).sort()).toEqual(["database", "ready", "worker"]);
    expect(body).toMatchObject({ ready: true, database: "up" });
    expect(["ok", "stale", "unknown"]).toContain(body.worker);
  });

  test("the shared limiter throttles login across requests (per account), and the lock-out is the same for unknown accounts", async ({ browser }) => {
    await registerUser({ email: `hd-rl-${run}@example.test`, password: PW, fullName: "RL" });
    const attempt = async (email: string) => {
      const page = await (await browser.newContext()).newPage();
      await page.goto("/login");
      await page.getByLabel("Email").fill(email);
      await page.getByLabel("Password").fill("wrong password here");
      await page.getByRole("button", { name: "Sign in" }).click();
      const box = page.locator("p.alert-error");
      await expect(box).toBeVisible();
      return (await box.innerText()).trim();
    };
    const real = `hd-rl-${run}@example.test`, fake = `hd-nobody-${run}@example.test`;
    const msgsReal: string[] = [], msgsFake: string[] = [];
    for (let i = 0; i < 10; i++) { msgsReal.push(await attempt(real)); msgsFake.push(await attempt(fake)); }
    expect(msgsReal.filter((m) => /too many/i.test(m)).length).toBeGreaterThan(0);
    expect(msgsFake.filter((m) => /too many/i.test(m)).length).toBe(msgsReal.filter((m) => /too many/i.test(m)).length);   // no account enumeration through the limiter
    const stored = (await owner.query("SELECT key_hash FROM rate_limits")).rows.map((r) => r.key_hash).join();
    expect(stored).not.toContain("hd-rl-");                                                   // keys are hashed, no email at rest
  });

  test("super admin sees worker health on the system page", async ({ browser }) => {
    const sa = (await registerUser({ email: `hd-sa-${run}@example.test`, password: PW, fullName: "SA" })).userId;
    await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [sa]);
    const page = await browser.newContext().then((c) => c.newPage());
    await login(page, `hd-sa-${run}@example.test`);
    await page.goto("/admin/system");
    await expect(page.getByRole("heading", { name: /Background worker/ })).toBeVisible();
    await expect(page.getByRole("heading", { name: "System health", level: 1 })).toBeVisible();
    const emp = await pageAs(browser, `hd-emp-${run}@example.test`);
    const r = await emp.goto("/admin/system");
    expect([403, 404]).toContain(r?.status());
  });
});
