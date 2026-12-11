import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";

export const PW = "correct horse battery staple";
export const BASE = "http://localhost:3101";

/** Reads the newest message to `to` from the local dev inbox and returns the first URL containing `part`. */
export async function linkFromInbox(to: string, part: string): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const html = await (await fetch("http://localhost:8025")).text();
    const article = html.split("<article>").find((a) => a.includes(`to ${to}`));
    const m = article && new RegExp(`href="([^"]*${part}[^"]*)"`).exec(article);
    if (m) return m[1]!.replace(/&#38;/g, "&").replace("http://localhost:3000", BASE);
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`No email to ${to} containing ${part}`);
}

export async function register(page: Page, email: string, name: string) {
  await page.goto("/register");
  await page.getByLabel("Full name").fill(name);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PW);
  await page.getByRole("button", { name: "Create account" }).click();
}
export async function registerAndWait(page: Page, email: string, name: string) {
  await register(page, email, name);
  await expect(page).toHaveURL(/\/app$/);
}
export async function login(page: Page, email: string, password = PW) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login")); // wait for the session to be established
}

/** Walks the whole 6-step onboarding wizard. Optional hooks let a test choose an office. */
export async function completeOnboarding(page: Page, opts: { home: string; office?: string; workAddress?: string }) {
  await expect(page).toHaveURL(/\/app\/onboarding/);
  await page.getByLabel("Home address or postcode").fill(opts.home);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Where do you work?" })).toBeVisible();
  if (opts.office) {
    const value = await page.locator("select[name=officeId] option", { hasText: opts.office }).first().getAttribute("value");
    await page.getByLabel("Your office").selectOption(value!);
  }
  else await page.getByLabel(/work address/i).fill(opts.workAddress ?? "1 Test Street, London");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "How do you travel?" })).toBeVisible();
  await page.getByLabel("Train / rail").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "When do you need to arrive?" })).toBeVisible();
}
export async function finishOnboardingFromSchedule(page: Page) {
  await page.getByRole("button", { name: "Continue" }).click(); // schedule (defaults / company prefill)
  await expect(page.getByRole("heading", { name: "How should we reach you?" })).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click(); // notifications (defaults)
  await expect(page.getByRole("heading", { name: "You are all set" })).toBeVisible();
  await page.getByRole("button", { name: "Finish setup" }).click();
  await expect(page).toHaveURL(/\/app\?welcome=1/);
}

// ---- session reuse: log in / register ONCE per user, then open any number of pages with that session ----
// (the per-account login rate limit is a real defence, so tests must not hammer it)
type State = Awaited<ReturnType<BrowserContext["storageState"]>>;
const sessions = new Map<string, State>();

/** Registers a new user and remembers their session. */
export async function registerSession(browser: Browser, email: string, name: string): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await registerAndWait(page, email, name);
  sessions.set(email, await ctx.storageState());
  return page;
}
/** A fresh page signed in as `email` (registered earlier via registerSession, or logged in once). */
export async function pageAs(browser: Browser, email: string, opts: { mobile?: boolean } = {}): Promise<Page> {
  let state = sessions.get(email);
  if (!state) {
    const ctx = await browser.newContext();
    await login(await ctx.newPage(), email);
    state = await ctx.storageState();
    sessions.set(email, state);
    await ctx.close();
  }
  const ctx = await browser.newContext({ storageState: state, ...(opts.mobile ? { viewport: { width: 390, height: 844 }, isMobile: true } : {}) });
  return ctx.newPage();
}
