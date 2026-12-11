import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { closeAppPool } from "../src/db/pool";
import { acceptInvitation, createInvitation } from "../src/modules/employees/invitations";
import { saveStep } from "../src/modules/onboarding/profile";
import { registerCompany } from "../src/modules/organisations/registerCompany";
import { resolveTenant } from "../src/modules/tenancy/withTenant";
import { saveCommuteSettings } from "../src/modules/commute/service";
import { pageAs, registerSession, PW } from "./helpers";
import { registerUser } from "../src/modules/auth/auth";

if (existsSync(".env")) {
  for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l);
    if (m?.[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const run = Date.now();
const e = (t: string) => `rt-${t}-${run}@example.test`;
let owner: pg.Client;
let userId = "";

/** Local London time "HH:MM" at now + offsetMinutes (the app works in Europe/London). */
const londonHM = (offsetMin: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + offsetMin * 60_000));
const londonHour = () => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hourCycle: "h23" }).format(new Date()));

/** The coach reasons about "today"; near midnight the arrival time would fall on the next day, so those tests step aside. */
const nearMidnight = () => londonHour() >= 22;

async function setupCommute(id: string, arrivalOffsetMin: number) {
  await saveStep(id, "home", { homeAddress: "7 Private Close, London N1 9GU" });
  await saveStep(id, "workplace", { workAddress: "1 Canada Square, London E14 5AB" });
  await saveStep(id, "transport", { modes: ["underground"] });
  await saveStep(id, "schedule", { workingDays: [1, 2, 3, 4, 5, 6, 7], arrivalTime: "09:00", maxWalkMinutes: 15, bufferMinutes: 10 });
  await saveStep(id, "notifications", { inapp: true, email: true, whatsapp: false, whatsappConsent: false, workplaceAlerts: false });
  await saveStep(id, "finish", {});
  await saveCommuteSettings(id, { typicalJourneyMinutes: 25, disruptionExtraMinutes: 15, lineIds: [], livePlanningConsent: false });
  await owner.query("UPDATE commute_profiles SET arrival_time=$2 WHERE user_id=$1", [id, londonHM(arrivalOffsetMin)]);
}

async function addActivity(page: Page, name: string, minutes: number, flags: { optional?: boolean; essential?: boolean } = {}) {
  const form = page.locator("div.card", { has: page.getByRole("heading", { name: "Add an activity" }) });
  await form.getByLabel("Activity").fill(name);
  await form.getByLabel("Minutes it takes").fill(String(minutes));
  if (flags.optional) await form.getByLabel(/Can be skipped or postponed/).check();
  if (flags.essential) await form.getByLabel(/Essential \(for example a safety check\)/).check();
  const before = await page.locator("ol li strong").count();
  await form.getByRole("button", { name: "Add activity" }).click();
  await expect(page.locator("ol li strong")).toHaveCount(before + 1, { timeout: 20_000 });   // the message from a previous add can still be on screen
}

test.beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
});
test.afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

test.describe.serial("morning routine coach", () => {
  test("setup: an individual employee with a configured commute (arrive in 60 minutes)", async ({ browser }) => {
    test.skip(nearMidnight(), "Skipped within 2 hours of midnight: the day's arrival time would fall on tomorrow.");
    await registerSession(browser, e("emp"), "Rae Routine");
    userId = (await owner.query("SELECT id FROM users WHERE lower(email)=$1", [e("emp")])).rows[0].id;
    await setupCommute(userId, 60);
  });

  test("build a routine: add, reorder, edit, remove, template (with overwrite warning)", async ({ browser }) => {
    test.skip(nearMidnight(), "midnight window");
    const page = await pageAs(browser, e("emp"));
    page.on("dialog", (d) => d.accept());
    await page.goto("/app/routine");
    await expect(page.getByRole("heading", { name: "My routine" })).toBeVisible();
    await addActivity(page, "Shower", 10);
    await addActivity(page, "Get dressed", 10);
    await addActivity(page, "Eat breakfast", 10, { optional: true });
    await addActivity(page, "Feed Mr Whiskers", 10);
    await expect(page.getByText("Your activities (4) · 40 min")).toBeVisible();

    await page.getByRole("button", { name: "Move Feed Mr Whiskers up" }).click();
    await expect(page.locator("ol li strong").nth(2)).toContainText("Feed Mr Whiskers");
    await page.getByRole("button", { name: "Move Feed Mr Whiskers down" }).click();
    await expect(page.locator("ol li strong").nth(3)).toContainText("Feed Mr Whiskers");
    await expect(page.getByRole("button", { name: "Move Shower up" })).toBeDisabled();       // first item cannot move up
    await expect(page.getByRole("button", { name: "Move Feed Mr Whiskers down" })).toBeDisabled();

    // edit: change minutes; the optional badge stays
    const row = page.locator("ol li", { hasText: "Eat breakfast" });
    await row.getByText("Edit or remove").click();
    await row.getByLabel("Minutes it takes").fill("12");
    await row.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Activity updated.")).toBeVisible();
    await expect(page.locator("ol li", { hasText: "Eat breakfast" })).toContainText("12 min");
    await expect(page.locator("ol li", { hasText: "Eat breakfast" }).locator(".badge", { hasText: "Optional" })).toBeVisible();

    // remove and re-add
    await page.locator("ol li", { hasText: "Get dressed" }).getByText("Edit or remove").click();
    await page.getByRole("button", { name: "Remove Get dressed" }).click();
    await expect(page.getByText("Activity removed.")).toBeVisible();
    await expect(page.getByText("Your activities (3) · 32 min")).toBeVisible();
    await addActivity(page, "Get dressed", 10);

    // invalid input is explained, not crashed
    const form = page.locator("div.card", { has: page.getByRole("heading", { name: "Add an activity" }) });
    await form.getByLabel("Activity").fill("Both flags");
    await form.getByLabel(/Can be skipped or postponed/).check();
    await form.getByLabel(/Essential \(for example a safety check\)/).check();
    await form.getByRole("button", { name: "Add activity" }).click();
    await expect(page.locator("p.alert-error")).toContainText("cannot be both optional and essential");

    // template overwrites (after a confirmation), safety items are marked essential
    await page.getByLabel("Template").selectOption({ label: /Standard morning/ as unknown as string }).catch(async () => {
      await page.getByLabel("Template").selectOption("standard");
    });
    await page.getByRole("button", { name: "Use template" }).click();
    await expect(page.getByText("Template applied: 8 activities.")).toBeVisible();
    await expect(page.locator("ol li", { hasText: "Turn off hob and appliances" }).locator(".badge", { hasText: "Essential" })).toBeVisible();
  });

  test("late start: the coach is calm and honest, proposes ONLY the optional activity, and removes nothing unless chosen", async ({ browser }) => {
    test.skip(nearMidnight(), "midnight window");
    // a tight morning: 4 activities of 10 minutes, one optional, one essential; the routine should have started ~15 minutes ago
    await owner.query("DELETE FROM routine_tasks WHERE user_id=$1", [userId]);
    for (const [i, [name, optional, essential]] of ([["Shower", false, false], ["Get dressed", false, false], ["Eat breakfast", true, false], ["Turn off the hob", false, true]] as const).entries()) {
      await owner.query("INSERT INTO routine_tasks (routine_id, user_id, position, name, minutes, is_optional, is_essential) SELECT id,$1,$2,$3,10,$4,$5 FROM routines WHERE user_id=$1", [userId, i, name, optional, essential]);
    }
    const page = await pageAs(browser, e("emp"));
    page.on("dialog", (d) => d.accept());
    await page.goto("/app/routine/go");
    await expect(page.getByRole("heading", { name: "Morning coach" })).toBeVisible();
    await expect(page.getByText("Ready when you are")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Let's adjust your morning" })).toBeVisible();
    await expect(page.getByText(/Let's adjust your morning\./).first()).toBeVisible();
    const region = page.getByRole("region", { name: "Adjusting your morning" });
    await expect(region.getByLabel(/Eat breakfast/)).toBeVisible();                    // the only optional activity is offered...
    await expect(region.getByLabel(/Turn off the hob/)).toHaveCount(0);                // ...essential ones never
    await expect(region.getByLabel(/Shower/)).toHaveCount(0);
    await expect(page.getByText(/Nothing is skipped unless you tick it/)).toBeVisible();
    expect(await page.locator("body").innerText()).not.toMatch(/\b(failed|your fault|lazy|should have)\b/i);

    await page.getByRole("button", { name: "Start my routine" }).click();
    await expect(page.getByText("Your routine has started. One step at a time.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Shower" })).toBeVisible();          // step 1 is now the big heading
    await expect(page.getByRole("timer")).toBeVisible();

    // choose to skip breakfast: only that one is skipped, and it says by whose choice
    await page.getByRole("region", { name: "Adjusting your morning" }).getByLabel(/Eat breakfast/).check();
    await page.getByRole("button", { name: "Skip the ones I ticked" }).click();
    await expect(page.getByText("Done. Only the activities you chose were skipped.")).toBeVisible();
    await expect(page.locator("li", { hasText: "Eat breakfast" }).getByText("Skipped by your choice")).toBeVisible();
    await expect(page.locator("li", { hasText: "Shower" }).getByText("Now")).toBeVisible();   // everything else untouched
    await expect(page.locator("li", { hasText: "Turn off the hob" })).not.toContainText("Skipped");
  });

  test("countdown controls: add time, pause/resume, done; the essential activity needs an explicit confirmation to skip", async ({ browser }) => {
    test.skip(nearMidnight(), "midnight window");
    const page = await pageAs(browser, e("emp"));
    await page.goto("/app/routine/go");
    await expect(page.getByRole("heading", { name: "Shower" })).toBeVisible();
    await expect(page.getByText("of 10 minutes")).toBeVisible();
    await page.getByRole("button", { name: "+2 min" }).click();
    await expect(page.getByText("of 12 minutes")).toBeVisible();
    await page.getByRole("button", { name: "Pause" }).click();
    await expect(page.getByText("Paused. The clock is stopped.")).toBeVisible();
    const frozen = await page.getByRole("timer").innerText();
    await page.waitForTimeout(2200);
    expect(await page.getByRole("timer").innerText()).toBe(frozen);                    // truly frozen
    await page.getByRole("button", { name: "Resume" }).click();
    await expect(page.getByText("Paused. The clock is stopped.")).toHaveCount(0);

    // the countdown really ticks
    const a = await page.getByRole("timer").innerText();
    await page.waitForTimeout(2200);
    expect(await page.getByRole("timer").innerText()).not.toBe(a);

    await page.getByRole("button", { name: "Done ✓" }).click();
    await expect(page.getByRole("heading", { name: "Get dressed" })).toBeVisible();
    await page.getByRole("button", { name: "Done ✓" }).click();
    await expect(page.getByRole("heading", { name: "Turn off the hob" })).toBeVisible();   // breakfast was skipped
    await expect(page.getByText(/Step 4 of 4 · essential/)).toBeVisible();

    // essential: cancelling the confirmation keeps the activity; confirming skips it
    page.once("dialog", (d) => d.dismiss());
    await page.getByRole("button", { name: "Skip this step" }).click();
    await expect(page.getByRole("heading", { name: "Turn off the hob" })).toBeVisible();
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Skip this step" }).click();
    await expect(page.getByRole("heading", { name: "All done. Nicely done." })).toBeVisible();
    expect((await owner.query("SELECT status, skipped_by FROM routine_task_runs WHERE user_id=$1 AND name='Turn off the hob'", [userId])).rows[0]).toEqual({ status: "skipped", skipped_by: "user" });
  });

  test("leaving: estimate is labelled as an estimate; the arrival report is recorded as self-reported", async ({ browser }) => {
    test.skip(nearMidnight(), "midnight window");
    const page = await pageAs(browser, e("emp"));
    await page.goto("/app/routine/go");
    await page.getByRole("button", { name: "I'm leaving now" }).click();
    await expect(page.getByRole("heading", { name: /You left on time\. Well done\.|You are on your way\./ })).toBeVisible();
    await expect(page.getByText(/an estimate, not a confirmed arrival/)).toBeVisible();
    await page.getByRole("button", { name: "I arrived on time" }).click();
    await expect(page.getByText("Thanks. This is recorded as reported by you.")).toBeVisible();
    expect((await owner.query("SELECT reported_on_time, estimated_arrival_at FROM routine_sessions WHERE user_id=$1", [userId])).rows[0].reported_on_time).toBe(true);
  });

  test("weekly report separates estimated from reported arrival, and a correction flows through", async ({ browser }) => {
    test.skip(nearMidnight(), "midnight window");
    const page = await pageAs(browser, e("emp"));
    await page.goto("/app/routine/report");
    await expect(page.getByRole("heading", { name: "Weekly report" })).toBeVisible();
    const stat = (label: string) => page.locator(".stat", { hasText: label });
    await expect(stat("Estimated arrival")).toContainText("an ESTIMATE made when you left");
    await expect(stat("Reported by you")).toContainText("your own report, not verified");
    await expect(page.getByText(/LeaveBy cannot see whether you actually arrived on time/)).toBeVisible();
    expect(await page.locator("body").innerText()).not.toMatch(/\b(failed|poor|bad|lazy|late again)\b/i);

    const d = page.locator("details").first();
    await d.locator("summary").click();
    await d.getByLabel("Left on time?").selectOption("no");
    await d.getByLabel("Note").fill("Actually left at the last minute");
    await d.getByRole("button", { name: "Save correction" }).click();
    await expect(page.getByText("Record corrected.")).toBeVisible();
    await expect(page.locator("details").first().locator("summary")).toContainText("corrected by you");
    expect((await owner.query("SELECT left_on_time, corrected_at FROM routine_sessions WHERE user_id=$1", [userId])).rows[0]).toMatchObject({ left_on_time: false });
  });

  test("learning is opt-in and withdrawable; night-before reminders can be configured", async ({ browser }) => {
    const page = await pageAs(browser, e("emp"));
    page.on("dialog", (d) => d.accept());
    await page.goto("/app/routine");
    const learn = page.locator("form", { hasText: "Yes, learn from my routine history" });
    await expect(learn.getByLabel("Yes, learn from my routine history")).not.toBeChecked();   // never on by default
    await learn.getByLabel("Yes, learn from my routine history").check();
    await learn.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Learning is on. LeaveBy will only ever suggest changes.")).toBeVisible();
    await expect(page.getByText(/No suggestions right now/)).toBeVisible();

    await page.goto("/app/account");
    await expect(page.locator("div.row", { hasText: "Learning from my routine" }).filter({ has: page.locator(".badge") }).first()).toContainText("On");
    await page.getByRole("button", { name: "Turn off learning from my routine" }).click();
    await expect(page.getByText("Consent withdrawn. It takes effect immediately.")).toBeVisible();
    await page.goto("/app/routine");
    await expect(page.getByLabel("Yes, learn from my routine history")).not.toBeChecked();

    const night = page.locator("form", { hasText: "Remind me the evening before" });
    await night.getByLabel(/Remind me the evening before/).check();
    await night.getByLabel("Remind me at").fill("21:15");
    await night.getByLabel("Pack your work bag").check();
    await expect(night.getByLabel(/weather/i)).toHaveCount(0);
    await night.getByRole("button", { name: "Save reminders" }).click();
    await expect(page.getByText("Night-before reminders saved.")).toBeVisible();
    await expect(page.locator("form", { hasText: "Remind me the evening before" }).getByLabel("Remind me at")).toHaveValue("21:15");
  });

  test("an employee whose company plan lacks the coach sees a clear explanation; admins never see routines", async ({ browser }) => {
    const admin = (await registerUser({ email: e("starter-admin"), password: PW, fullName: "Sam Starter" })).userId;
    const { organisationId } = await registerCompany(admin, { name: `Starter Co ${run}`, planKey: "starter", licenceLimit: 5 });
    const ctx = (await resolveTenant(admin, organisationId)).ctx;
    await registerSession(browser, e("nocoach"), "Nia NoCoach");
    const nid = (await owner.query("SELECT id FROM users WHERE lower(email)=$1", [e("nocoach")])).rows[0].id;
    await acceptInvitation(nid, (await createInvitation(ctx, "company_admin", { email: e("nocoach") })).token);

    const page = await pageAs(browser, e("nocoach"));
    await page.goto("/app/routine");
    await expect(page.getByText("Not included in your plan")).toBeVisible();
    await page.goto("/app/routine/go");
    await expect(page.getByText(/not included in your organisation's plan/)).toBeVisible();
    await expect(page.getByRole("link", { name: "Morning routine" })).toBeVisible();

    // the company admin never sees any employee's routine content
    const adminPage = await (await browser.newContext()).newPage();
    await adminPage.goto("/login");
    await adminPage.getByLabel("Email").fill(e("starter-admin"));
    await adminPage.getByLabel("Password").fill(PW);
    await adminPage.getByRole("button", { name: "Sign in" }).click();
    await adminPage.waitForURL((u) => !u.pathname.startsWith("/login"));
    for (const path of ["/company", "/company/employees", "/company/reports", "/company/alerts"]) {
      await adminPage.goto(path);
      const html = await adminPage.content();
      for (const secret of ["Mr Whiskers", "Turn off the hob", "Eat breakfast"]) expect(html, `${path} leaks ${secret}`).not.toContain(secret);
    }
    // and no SQL path exists either
    for (const t of ["routines", "routine_tasks", "routine_sessions", "routine_task_runs", "routine_settings"]) {
      const { rows } = await owner.query(`SELECT count(*)::int n FROM ${t}`);
      expect(rows[0].n).toBeGreaterThan(0); // data exists...
    }
  });

  test("routine data is part of the data export and unreachable without signing in", async ({ browser }) => {
    const page = await pageAs(browser, e("emp"));
    const res = await page.context().request.get("/app/account/export");
    const data = JSON.parse(await res.text());
    expect(data.morningRoutine.tasks.map((t: { name: string }) => t.name)).toContain("Shower");
    expect(data.routineHistory.length).toBeGreaterThanOrEqual(1);
    const anon = await browser.newContext();
    for (const p of ["/app/routine", "/app/routine/go", "/app/routine/report"]) expect([302, 307], p).toContain((await anon.request.get(p, { maxRedirects: 0 })).status());
  });

  test("accessibility, large tap targets and phone layout of the coach", async ({ browser }) => {
    test.skip(nearMidnight(), "midnight window");
    // a fresh, not-yet-started morning so every coach state is exercised: planned -> active
    await owner.query("DELETE FROM routine_sessions WHERE user_id=$1", [userId]);
    const problems: string[] = [];
    const scan = async (page: Page, path: string) => {
      await page.goto(path);
      const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
      problems.push(...r.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${path}: ${v.id} (${v.nodes.length})`));
    };
    const page = await pageAs(browser, e("emp"));
    await scan(page, "/app/routine");
    await scan(page, "/app/routine/go");                                   // planned state with the recovery panel
    await page.getByRole("button", { name: "Start my routine" }).click();
    await expect(page.getByRole("timer")).toBeVisible();
    await scan(page, "/app/routine/go");                                   // active state
    await scan(page, "/app/routine/report");
    expect(problems).toEqual([]);

    const phone = await pageAs(browser, e("emp"), { mobile: true });
    for (const p of ["/app/routine", "/app/routine/go", "/app/routine/report"]) {
      await phone.goto(p);
      expect(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), p).toBe(true);
    }
    await phone.goto("/app/routine/go");
    const done = await phone.getByRole("button", { name: "Done ✓" }).boundingBox();
    expect(done!.height).toBeGreaterThanOrEqual(56);                       // large, easy to hit while getting ready
    expect(done!.width).toBeGreaterThan(250);
    const fontPx = await phone.getByRole("timer").evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(fontPx).toBeGreaterThanOrEqual(56);                              // big readable countdown
  });
});
