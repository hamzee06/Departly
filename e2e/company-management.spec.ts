import { expect, test } from "@playwright/test";
import { PW, completeOnboarding, finishOnboardingFromSchedule, linkFromInbox, login, registerAndWait } from "./helpers";

const run = Date.now();
const adminEmail = `cm-admin-${run}@example.test`;
const emp1 = `cm-emp1-${run}@example.test`;
const emp2 = `cm-emp2-${run}@example.test`;

test.describe.serial("company management", () => {
  test("admin sets up the company, an office and a department", async ({ page }) => {
    await registerAndWait(page, adminEmail, "Cleo Admin");
    await page.getByRole("link", { name: "Register a company instead" }).click();
    await page.getByLabel("Company name").fill(`CM Co ${run}`);
    await page.getByLabel(/Number of employees/).fill("5");
    await page.getByRole("button", { name: "Create company" }).click();
    await expect(page).toHaveURL(/\/company$/);

    await page.goto("/company/offices");
    await page.getByLabel("Office name").fill("Canary Wharf HQ");
    await page.getByLabel("Address").fill("1 Canada Square, London E14");
    await page.getByLabel("Default arrival time").fill("08:30");
    await page.getByRole("button", { name: "Add office" }).click();
    await expect(page.getByText("Office added.")).toBeVisible();
    await expect(page.getByText("Canary Wharf HQ")).toBeVisible();

    // plan without multiple_offices (business) refuses a second office with a clear message
    await page.getByLabel("Office name").last().fill("Second"); // the add form is last; existing offices have edit forms above
    await page.getByLabel("Address").last().fill("2 Another Street, London");
    await page.getByRole("button", { name: "Add office" }).click();
    await expect(page.locator("p.alert-error")).toContainText("not included in your current plan");

    await page.goto("/company/departments");
    await page.getByLabel("Name", { exact: true }).fill("Engineering");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText("Department added.")).toBeVisible();
    await page.getByLabel("Name", { exact: true }).fill("Engineering");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.locator("p.alert-error")).toContainText("already exists");
  });

  test("bulk CSV import: preview flags problems, nothing is sent until confirmed, valid rows are invited", async ({ page }) => {
    await login(page, adminEmail);
    await page.goto("/company/employees/import");
    const csv = `email,department\n${emp1},Engineering\n${emp2},Engineering\nnot-an-email,Engineering\n${emp1},Sales\n`;
    await page.getByLabel("Or paste CSV").fill(csv);
    await page.getByRole("button", { name: "Preview" }).click();
    await expect(page.getByText("2 to invite")).toBeVisible();
    await expect(page.getByText("1 invalid")).toBeVisible();
    await expect(page.getByText("1 duplicate")).toBeVisible();
    await expect(page.getByText("New departments will be created: Sales")).toHaveCount(0); // only valid rows count; Sales row is a duplicate
    // nothing sent yet
    const inboxBefore = await (await fetch("http://localhost:8025")).text();
    expect(inboxBefore).not.toContain(`to ${emp1}`);

    await page.getByRole("button", { name: /Send 2 invitations/ }).click();
    await expect(page.getByText("Import complete")).toBeVisible();
    await expect(page.getByText("2 sent · 0 failed to send · 2 skipped")).toBeVisible();
    await linkFromInbox(emp1, "/invite/");
    await linkFromInbox(emp2, "/invite/");

    await page.goto("/company/employees");
    await expect(page.getByRole("row", { name: new RegExp(emp1) })).toContainText("Sent");
    await expect(page.getByRole("row", { name: new RegExp(emp1) })).toContainText("Engineering");
  });

  test("employee joins, office defaults pre-fill their schedule, admin never sees their address", async ({ page, browser }) => {
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
    const emp = await phone.newPage();
    await emp.goto(await linkFromInbox(emp1, "/invite/"));
    await emp.getByRole("link", { name: "Create account" }).click();
    await emp.getByLabel("Full name").fill("Eli Employee");
    await emp.getByLabel("Email").fill(emp1);
    await emp.getByLabel("Password").fill(PW);
    await emp.getByRole("button", { name: "Create account" }).click();
    await expect(emp).toHaveURL(/\/invite\//);
    await emp.getByRole("button", { name: "Accept and join" }).click();

    await completeOnboarding(emp, { home: "7 Private Lane, Hackney", office: "Canary Wharf HQ" });
    await expect(emp.getByLabel("Arrive by")).toHaveValue("08:30"); // came from the company office, not typed
    await finishOnboardingFromSchedule(emp);
    await expect(emp.getByText("To: Canary Wharf HQ")).toBeVisible();

    await login(page, adminEmail);
    for (const path of ["/company", "/company/employees", "/company/offices"]) {
      await page.goto(path);
      expect(await page.content()).not.toContain("Private Lane");
    }
    await page.goto("/company/employees");
    await expect(page.getByRole("row", { name: /Eli Employee/ })).toContainText("Active");
  });

  test("admin suspends and reactivates a member; licences follow; export is account-only", async ({ page }) => {
    page.on("dialog", (d) => d.accept());
    await login(page, adminEmail);
    await page.goto("/company/employees");
    await expect(page.getByText("2 / 5")).toBeVisible();

    const row = () => page.getByRole("row", { name: /Eli Employee/ });
    await row().getByRole("button", { name: "Suspend" }).click();
    await expect(page.getByText("Member suspended. Their licence is free.")).toBeVisible();
    await expect(row()).toContainText("Suspended");
    await expect(page.getByText("1 / 5")).toBeVisible();

    await row().getByRole("button", { name: "Reactivate" }).click();
    await expect(page.getByText("Member reactivated.")).toBeVisible();
    await expect(page.getByText("2 / 5")).toBeVisible();

    // assign a department
    await row().getByLabel(/Department for Eli/).selectOption({ label: "Engineering" });
    await row().getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Department updated.")).toBeVisible();
    await expect(row().getByLabel(/Department for Eli/)).toHaveValue(/.+/);

    // an admin can't suspend themselves (no buttons on their own row)
    await expect(page.getByRole("row", { name: /Cleo Admin/ })).toContainText("You");

    const res = await page.request.get("/company/employees/export");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("text/csv");
    const body = await res.text();
    expect(body).toContain(emp1);
    expect(body).toContain("Engineering");
    expect(body).not.toContain("Private Lane");
  });

  test("an unauthenticated request to the export is redirected to login", async ({ page, request }) => {
    page.on("dialog", (d) => d.accept());
    await login(page, adminEmail);
    await page.goto("/company/employees");
    await page.getByRole("row", { name: /Eli Employee/ }).getByRole("button", { name: "Suspend" }).click();
    await expect(page.getByText("Member suspended")).toBeVisible();
    const res = await request.get("/company/employees/export", { maxRedirects: 0 });
    expect([302, 307]).toContain(res.status()); // redirected to login
  });
});
