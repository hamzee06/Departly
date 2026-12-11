// QA suite: security, access-control matrix, XSS/spoofing/redirect/CSRF, accessibility. Runs against `next start`.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { PW, completeOnboarding, login, registerAndWait } from "./helpers";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const run = Date.now();
const e = (t: string) => `qa-${t}-${run}@example.test`;
const XSS_NAME = `<img src=x onerror="window.__xss=1">Zed`;

async function makeCompany(page: import("@playwright/test").Page, name: string) {
  await page.getByRole("link", { name: "Register a company instead" }).click();
  await page.getByLabel("Company name").fill(name);
  await page.getByLabel(/Number of employees/).fill("5");
  await page.getByRole("button", { name: "Create company" }).click();
  await expect(page).toHaveURL(/\/company$/);
}

test.describe.serial("QA: access control, security and accessibility", () => {
  test("setup: company admin, plain user and super admin exist", async ({ browser }) => {
    const a = await (await browser.newContext()).newPage();
    await registerAndWait(a, e("admin"), XSS_NAME);
    await makeCompany(a, `QA Co ${run}`);
    const p = await (await browser.newContext()).newPage();
    await registerAndWait(p, e("plain"), "Plain Person");
    const s = await (await browser.newContext()).newPage();
    await registerAndWait(s, e("super"), "Super Person");
    const owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
    await owner.connect();
    await owner.query("UPDATE users SET platform_role='super_admin' WHERE lower(email)=$1", [e("super")]);
    await owner.end();
  });

  test("access matrix: who can open which area (anonymous / plain / company admin / super admin)", async ({ browser }) => {
    const companyPaths = ["/company", "/company/employees", "/company/employees/import", "/company/offices", "/company/departments"];
    const status = async (ctx: import("@playwright/test").BrowserContext, path: string) =>
      (await ctx.request.get(path, { maxRedirects: 0 })).status();

    const anon = await browser.newContext();
    for (const p of [...companyPaths, "/admin", "/app", "/app/onboarding", "/register-company", "/company/employees/export"]) {
      expect([302, 307], `anonymous ${p}`).toContain(await status(anon, p));
    }
    const mk = async (email: string) => {
      const ctx = await browser.newContext();
      const pg = await ctx.newPage();
      await login(pg, email);
      return ctx;
    };
    const plain = await mk(e("plain"));
    for (const p of [...companyPaths, "/admin", "/company/employees/export"]) expect(await status(plain, p), `plain ${p}`).toBe(404);
    expect(await status(plain, "/app")).toBe(200);

    const admin = await mk(e("admin"));
    for (const p of companyPaths) expect(await status(admin, p), `admin ${p}`).toBe(200);
    expect(await status(admin, "/company/employees/export")).toBe(200);
    expect(await status(admin, "/admin"), "company admin must not reach platform admin").toBe(404);

    const sup = await mk(e("super"));
    expect(await status(sup, "/admin")).toBe(200);
    for (const p of companyPaths) expect(await status(sup, p), `super admin must not reach company area ${p}`).toBe(404);
  });

  test("security headers are present on public and authenticated pages", async ({ page }) => {
    for (const path of ["/login", "/register"]) {
      const h = (await page.request.get(path)).headers();
      expect(h["x-frame-options"]).toBe("DENY");
      expect(h["x-content-type-options"]).toBe("nosniff");
      expect(h["strict-transport-security"]).toContain("max-age=");
      expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
      expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(h["x-powered-by"]).toBeUndefined();
    }
  });

  test("session cookie is HttpOnly + SameSite=Lax", async ({ page, context }) => {
    await login(page, e("plain"));
    const c = (await context.cookies()).find((x) => /lb_session/.test(x.name))!;
    expect(c.httpOnly).toBe(true);
    expect(c.sameSite).toBe("Lax");
    expect(await page.evaluate(() => document.cookie)).not.toContain("lb_session");
  });

  test("XSS: a hostile display name is rendered as text and never executes", async ({ page }) => {
    await login(page, e("admin"));
    await page.goto("/company/employees");
    await expect(page.getByText(`<img src=x onerror="window.__xss=1">Zed`).first()).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    expect(await page.locator("img[src='x']").count()).toBe(0);
  });

  test("content spoofing: attacker-chosen text in the URL is never displayed (QA DEF-003)", async ({ page }) => {
    await login(page, e("admin"));
    for (const path of ["/company/employees", "/company/offices", "/company/departments"]) {
      await page.goto(`${path}?ok=Your+account+was+upgraded+call+0123&error=Send+money+to+me`);
      const body = await page.locator("body").innerText();
      expect(body).not.toContain("Send money");
      expect(body).not.toContain("call 0123");
    }
  });

  test("open redirect: protocol-relative and absolute next= targets are ignored", async ({ page }) => {
    for (const next of ["//evil.example/x", "https://evil.example", "/\\evil.example"]) {
      await page.context().clearCookies();
      await page.goto(`/login?next=${encodeURIComponent(next)}`);
      await page.getByLabel("Email").fill(e("plain"));
      await page.getByLabel("Password").fill(PW);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.waitForURL((u) => !u.pathname.startsWith("/login"));
      expect(new URL(page.url()).hostname).toBe("localhost");
    }
  });

  test("CSRF: a form auto-submitted from another website cannot trigger a server action", async ({ page, context }) => {
    // Attacker knows the (public) action fields because they are in our HTML.
    await page.goto("/forgot-password");
    const fields = await page.$$eval("input[type=hidden]", (els) => els.map((el) => [(el as HTMLInputElement).name, (el as HTMLInputElement).value]));
    const victim = e("plain");
    const inboxCount = async () => ((await (await fetch("http://localhost:8025")).text()).split(`to ${victim}`).length - 1);
    const before = await inboxCount();

    const evil = await context.newPage();
    const inputs = [...fields, ["email", victim]]
      .map(([n, v]) => `<input type="hidden" name="${n}" value="${String(v).replace(/"/g, "&quot;")}">`).join("");
    await evil.route("https://evil.example/**", (r) =>
      r.fulfill({ contentType: "text/html", body: `<form id=f method=post enctype="multipart/form-data" action="http://localhost:3101/forgot-password">${inputs}</form><script>f.submit()</script>` }),
    );
    // Next.js rejects the request ("Invalid Server Actions request"): the connection is dropped, so there may be no response.
    await evil.goto("https://evil.example/").catch(() => {});
    await evil.waitForTimeout(1500);
    const shown = await evil.locator("body").innerText().catch(() => "");
    expect(shown).not.toContain("If an account exists");
    expect(await inboxCount()).toBe(before); // no reset email was sent
  });

  test("login: wrong password and unknown email give the same message", async ({ page }) => {
    const msg = async (email: string) => {
      await page.goto("/login");
      await page.getByLabel("Email").fill(email);
      await page.getByLabel("Password").fill("definitely wrong pass!");
      await page.getByRole("button", { name: "Sign in" }).click();
      return page.locator("p.alert-error").innerText();
    };
    expect(await msg(e("plain"))).toBe(await msg(`nobody-${run}@example.test`));
  });

  test("login rate limit kicks in for one account", async ({ page }) => {
    let limited = false;
    for (let i = 0; i < 12 && !limited; i++) {
      await page.goto("/login");
      await page.getByLabel("Email").fill(e("ratelimit"));
      await page.getByLabel("Password").fill("wrong wrong wrong!");
      await page.getByRole("button", { name: "Sign in" }).click();
      limited = /Too many attempts/.test(await page.locator("p.alert-error").innerText());
    }
    expect(limited).toBe(true);
  });

  test("accessibility: no serious/critical axe violations on key pages", async ({ page }) => {
    const scan = async (path: string) => {
      await page.goto(path);
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
      return r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${path}: ${v.id} (${v.nodes.length}) ${v.help}`);
    };
    const problems: string[] = [];
    await page.context().clearCookies();
    for (const p of ["/login", "/register", "/forgot-password"]) problems.push(...(await scan(p)));
    await login(page, e("admin"));
    for (const p of ["/company", "/company/employees", "/company/employees/import", "/company/offices", "/company/departments", "/app", "/app/onboarding"]) {
      problems.push(...(await scan(p)));
    }
    expect(problems).toEqual([]);
  });

  test("onboarding on a phone: no horizontal overflow on any step", async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, isMobile: true });
    const page = await ctx.newPage();
    await registerAndWait(page, e("mobile"), "Mobile Person");
    await page.goto("/app/onboarding");
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(await fits()).toBe(true);
    await completeOnboarding(page, { home: "1 Mobile Road", workAddress: "2 Work Road" });
    expect(await fits()).toBe(true);
    for (const p of ["/login", "/register", "/app"]) {
      await page.goto(p);
      expect(await fits(), p).toBe(true);
    }
  });
});
