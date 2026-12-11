import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acceptInvitation, createInvitation } from "../../src/modules/employees/invitations";
import { registerUser } from "../../src/modules/auth/auth";
import { closeAppPool } from "../../src/db/pool";
import { getOnboarding, saveStep } from "../../src/modules/onboarding/profile";
import { createOffice, listOffices } from "../../src/modules/organisations/offices";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import { resolveTenant } from "../../src/modules/tenancy/withTenant";

const run = Date.now();
const PW = "correct horse battery staple";
const em = (t: string) => `${t}-${run}@example.test`;
let owner: pg.Client;
let employee: string, individual: string, officeId: string, foreignOfficeId: string;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  const adminA = (await registerUser({ email: em("ob-adminA"), password: PW, fullName: "A" })).userId;
  const adminB = (await registerUser({ email: em("ob-adminB"), password: PW, fullName: "B" })).userId;
  const orgA = (await registerCompany(adminA, { name: "OB A", planKey: "business", licenceLimit: 5 })).organisationId;
  const orgB = (await registerCompany(adminB, { name: "OB B", planKey: "business", licenceLimit: 5 })).organisationId;
  const ctxA = (await resolveTenant(adminA, orgA)).ctx;
  const ctxB = (await resolveTenant(adminB, orgB)).ctx;
  officeId = (await createOffice(ctxA, "company_admin", { name: "HQ", address: "10 Downing Street, London", defaultArrivalTime: "08:30", workingDays: [1, 2, 3, 4] })).id;
  foreignOfficeId = (await createOffice(ctxB, "company_admin", { name: "Other HQ", address: "1 Elsewhere Road" })).id;
  employee = (await registerUser({ email: em("ob-emp"), password: PW, fullName: "Eve Employee" })).userId;
  await acceptInvitation(employee, (await createInvitation(ctxA, "company_admin", { email: em("ob-emp") })).token);
  individual = (await registerUser({ email: em("ob-ind"), password: PW, fullName: "Ivy Individual" })).userId;
  expect((await listOffices(ctxA)).length).toBe(1);
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

describe("employee onboarding (with a company)", () => {
  it("starts at step 1 with the company offices available and nothing stored", async () => {
    const s = await getOnboarding(employee);
    expect(s).toMatchObject({ step: 1, completed: false });
    expect(s.organisation?.name).toBe("OB A");
    expect(s.organisation?.offices.map((o) => o.name)).toEqual(["HQ"]);
  });

  it("cannot finish before the essentials are filled in", async () => {
    await expect(saveStep(employee, "finish", {})).rejects.toMatchObject({ status: 409 });
  });

  it("selecting the office pre-fills arrival time and working days from the company defaults", async () => {
    await saveStep(employee, "home", { homeAddress: "221B Baker Street, London" });
    await saveStep(employee, "workplace", { officeId });
    const s = await getOnboarding(employee);
    expect(s.profile).toMatchObject({ officeId, arrivalTime: "08:30", workingDays: [1, 2, 3, 4] });
  });

  it("rejects an office from another organisation", async () => {
    await expect(saveStep(employee, "workplace", { officeId: foreignOfficeId })).rejects.toMatchObject({ status: 404 });
  });

  it("validates transport and schedule input", async () => {
    await expect(saveStep(employee, "transport", { modes: [] })).rejects.toThrow();
    await expect(saveStep(employee, "transport", { modes: ["teleport"] })).rejects.toThrow();
    await expect(saveStep(employee, "schedule", { workingDays: [1], arrivalTime: "9am", maxWalkMinutes: 10, bufferMinutes: 5 })).rejects.toThrow();
    await expect(saveStep(employee, "schedule", { workingDays: [9], arrivalTime: "09:00", maxWalkMinutes: 10, bufferMinutes: 5 })).rejects.toThrow();
    await saveStep(employee, "transport", { modes: ["rail", "walk"] });
    await saveStep(employee, "schedule", { workingDays: [1, 2, 3, 3, 5], arrivalTime: "09:15", maxWalkMinutes: 20, bufferMinutes: 10 });
    expect((await getOnboarding(employee)).profile).toMatchObject({ modes: ["rail", "walk"], workingDays: [1, 2, 3, 5], arrivalTime: "09:15", maxWalkMinutes: 20 });
  });

  it("WhatsApp needs a valid number AND explicit consent; workplace alerts are opt-in and default off", async () => {
    expect((await getOnboarding(employee)).prefs.workplaceAlerts).toBe(false);
    const base = { inapp: true, email: true, whatsapp: true, whatsappNumber: "+447700900123", whatsappConsent: false, workplaceAlerts: false };
    await expect(saveStep(employee, "notifications", base)).rejects.toThrow(/WhatsApp/);
    await expect(saveStep(employee, "notifications", { ...base, whatsappConsent: true, whatsappNumber: "07700 900123" })).rejects.toThrow();
    await saveStep(employee, "notifications", { ...base, whatsappConsent: true, workplaceAlerts: true });
    const r = await owner.query("SELECT channel_whatsapp, whatsapp_number, whatsapp_consent_at, workplace_alerts FROM notification_preferences WHERE user_id=$1", [employee]);
    expect(r.rows[0]).toMatchObject({ channel_whatsapp: true, whatsapp_number: "+447700900123", workplace_alerts: true });
    expect(r.rows[0].whatsapp_consent_at).not.toBeNull();
  });

  it("turning WhatsApp off erases the number and the consent timestamp", async () => {
    await saveStep(employee, "notifications", { inapp: true, email: true, whatsapp: false, whatsappConsent: false, workplaceAlerts: false });
    const r = await owner.query("SELECT whatsapp_number, whatsapp_consent_at FROM notification_preferences WHERE user_id=$1", [employee]);
    expect(r.rows[0]).toEqual({ whatsapp_number: null, whatsapp_consent_at: null });
  });

  it("finishing works once the essentials exist and the step counter only moves forward", async () => {
    await saveStep(employee, "finish", {});
    const s = await getOnboarding(employee);
    expect(s.completed).toBe(true);
    await saveStep(employee, "home", { homeAddress: "New address, London" });
    expect((await getOnboarding(employee)).step).toBeGreaterThanOrEqual(s.step);
  });
});

describe("individual subscriber onboarding (no company)", () => {
  it("has no organisation and uses a free-text work address", async () => {
    expect((await getOnboarding(individual)).organisation).toBeNull();
    await saveStep(individual, "home", { homeAddress: "5 High Street, Leeds" });
    await expect(saveStep(individual, "workplace", { officeId })).rejects.toBeTruthy(); // no org => no office access
    await saveStep(individual, "workplace", { workAddress: "1 Whitehall Place, Leeds" });
    await saveStep(individual, "transport", { modes: ["bus"] });
    await saveStep(individual, "schedule", { workingDays: [1, 2, 3, 4, 5], arrivalTime: "09:00", maxWalkMinutes: 10, bufferMinutes: 15 });
    await saveStep(individual, "finish", {});
    expect((await getOnboarding(individual)).completed).toBe(true);
  });
});
