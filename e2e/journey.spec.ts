import { expect, test } from "@playwright/test";
import { PW, completeOnboarding, finishOnboardingFromSchedule, linkFromInbox, login, registerAndWait } from "./helpers";

const run = Date.now();
const adminEmail = `e2e-admin-${run}@example.test`;
const staffEmail = `e2e-staff-${run}@example.test`;

test.describe.serial("company onboarding journey", () => {
  test("admin registers a company and lands on the dashboard", async ({ page }) => {
    await registerAndWait(page, adminEmail, "Ada Admin");
    await page.getByRole("link", { name: "Register a company instead" }).click();
    await page.getByLabel("Company name").fill(`E2E Co ${run}`);
    await page.getByLabel(/Number of employees/).fill("3");
    await page.getByRole("button", { name: "Create company" }).click();
    await expect(page).toHaveURL(/\/company$/);
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await expect(page.getByText("1 of 3 used")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Commute snapshot" })).toBeVisible();
  });

  test("admin invites an employee; email arrives; employee joins and completes onboarding on a phone", async ({ page, browser }) => {
    await login(page, adminEmail);
    await expect(page).toHaveURL(/\/company$/);
    await page.goto("/company/employees");
    await page.getByLabel("Work email").fill(staffEmail);
    await page.getByRole("button", { name: "Send invitation" }).click();
    await expect(page.getByText(`Invitation sent to ${staffEmail}.`)).toBeVisible();

    const link = await linkFromInbox(staffEmail, "/invite/");
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
    const staff = await phone.newPage();
    await staff.goto(link);
    await staff.getByRole("link", { name: "Create account" }).click();
    await staff.getByLabel("Full name").fill("Sam Staff");
    await staff.getByLabel("Email").fill(staffEmail);
    await staff.getByLabel("Password").fill(PW);
    await staff.getByRole("button", { name: "Create account" }).click();
    await expect(staff).toHaveURL(/\/invite\//); // returned to the invitation after signup
    await staff.getByRole("button", { name: "Accept and join" }).click();

    await completeOnboarding(staff, { home: "221B Baker Street, London", workAddress: "1 Canada Square, London" });
    await finishOnboardingFromSchedule(staff);
    await expect(staff.getByText(`E2E Co ${run}`)).toBeVisible();
    await expect(staff.getByRole("listitem").getByText("Employee", { exact: true })).toBeVisible();
    // no horizontal scrolling on a phone-sized screen
    expect(await staff.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // privacy: employee is not an admin, so company/admin areas do not exist for them
    expect((await staff.goto("/company"))?.status()).toBe(404);
    expect((await staff.goto("/admin"))?.status()).toBe(404);
    expect((await staff.request.get("/company/employees/export")).status()).toBe(404);

    // privacy: the admin pages never contain the employee's private details
    await page.goto("/company/employees");
    await expect(page.getByText(staffEmail, { exact: true }).first()).toBeVisible();
    for (const path of ["/company", "/company/employees", "/company/offices", "/company/departments"]) {
      await page.goto(path);
      const html = await page.content();
      expect(html).not.toContain("Baker Street");
      expect(html).not.toContain("Canada Square");
    }
    await page.goto("/company");
    await expect(page.getByText("2 of 3 used")).toBeVisible();
  });

  test("employee with the wrong email cannot use someone else's invitation", async ({ page, browser }) => {
    await login(page, adminEmail);
    await page.goto("/company/employees");
    const target = `e2e-target-${run}@example.test`;
    await page.getByLabel("Work email").fill(target);
    await page.getByRole("button", { name: "Send invitation" }).click();
    await expect(page.getByText(`Invitation sent to ${target}.`)).toBeVisible();
    const link = await linkFromInbox(target, "/invite/");

    const thief = await (await browser.newContext()).newPage();
    await registerAndWait(thief, `e2e-thief-${run}@example.test`, "Thief");
    await thief.goto(link);
    await thief.getByRole("button", { name: "Accept and join" }).click();
    await expect(thief.locator("p.alert-error")).toContainText("different email address");
  });

  test("forgot password: email arrives, reset works, old password stops working", async ({ page }) => {
    await page.goto("/forgot-password");
    await page.getByLabel("Email").fill(staffEmail);
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(page.getByText("If an account exists for that email")).toBeVisible();

    await page.goto(await linkFromInbox(staffEmail, "/reset-password/"));
    await page.getByLabel("New password").fill("a brand new passphrase 987");
    await page.getByRole("button", { name: "Update password" }).click();
    await expect(page).toHaveURL(/\/login\?reset=1/);

    await page.getByLabel("Email").fill(staffEmail);
    await page.getByLabel("Password").fill(PW);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("p.alert-error")).toContainText("Invalid email or password");
    await page.getByLabel("Password").fill("a brand new passphrase 987");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/app$/);
  });
});
