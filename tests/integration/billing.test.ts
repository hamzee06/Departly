import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeAppPool } from "../../src/db/pool";
import { createPlan, extendTrial, listCompaniesAdmin, listPlansAdmin, reactivateCompany, recordManualPayment, setPriceActive, suspendCompany, updatePlan, upsertPrice, voidInvoice, listInvoicesAdmin } from "../../src/modules/admin/platform";
import { registerUser } from "../../src/modules/auth/auth";
import { addDays, addInterval } from "../../src/modules/billing/dates";
import { applyPaymentResult, cancelSubscription, changeLicences, changePlan, discardPendingChange, getBillingOverview, getInvoice, resumeSubscription, subscribe } from "../../src/modules/billing/billing";
import { runBillingLifecycle } from "../../src/modules/billing/lifecycle";
import { prorate } from "../../src/modules/billing/pricing";
import { accessFor } from "../../src/modules/billing/access";
import { previewImport } from "../../src/modules/employees/bulkInvites";
import { acceptInvitation, createInvitation } from "../../src/modules/employees/invitations";
import { createDepartment } from "../../src/modules/organisations/departments";
import { registerCompany } from "../../src/modules/organisations/registerCompany";
import { resolveTenant, withTenant, type TenantContext } from "../../src/modules/tenancy/withTenant";
import { getEntitlements } from "../../src/modules/entitlements/entitlements";

process.env.BILLING_ALLOW_MOCK = "1"; // the mock provider is refused unless explicitly enabled (and always in production)

const run = Date.now();
const PW = "correct horse battery staple";
const em = (t: string) => `${t}-${run}@example.test`;
const NOW = new Date(); // all subscribe() calls use real "now"; the lifecycle is driven with simulated future instants
let owner: pg.Client;
let SA: string;
let planA: string, planB: string; // plan keys
let planAId: string, planBId: string;

interface Org { id: string; admin: string; ctx: TenantContext }
async function makeOrg(tag: string, planKey: string, licences = 5): Promise<Org> {
  const admin = (await registerUser({ email: em(`${tag}-admin`), password: PW, fullName: `${tag} Admin` })).userId;
  const { organisationId } = await registerCompany(admin, { name: `${tag} Co`, planKey, licenceLimit: licences });
  return { id: organisationId, admin, ctx: (await resolveTenant(admin, organisationId)).ctx };
}
const sub = async (orgId: string) => (await owner.query("SELECT * FROM subscriptions WHERE organisation_id=$1", [orgId])).rows[0];
const invoices = async (orgId: string) => (await owner.query("SELECT * FROM invoices WHERE organisation_id=$1 ORDER BY created_at", [orgId])).rows;
const payments = async (invId: string) => (await owner.query("SELECT * FROM payments WHERE invoice_id=$1", [invId])).rows;
async function addEmployee(o: Org, tag: string) {
  const userId = (await registerUser({ email: em(tag), password: PW, fullName: tag })).userId;
  await acceptInvitation(userId, (await createInvitation(o.ctx, "company_admin", { email: em(tag) })).token);
  return userId;
}
/** Subscribe monthly and pay by "bank transfer" so the org is active with a known period. */
async function activate(o: Org, plan = planA, interval: "month" | "year" = "month", licences = 5) {
  const r = await subscribe(o.ctx, "company_admin", { planKey: plan, interval, licences }, NOW);
  await pay(r.invoiceId, `BANK-${o.id.slice(0, 8)}`, NOW);
  return r;
}
const useProvider = (orgId: string, provider: string, ref: string | null = null) =>
  owner.query("UPDATE subscriptions SET provider=$2, provider_customer_ref=$3 WHERE organisation_id=$1", [orgId, provider, ref]);
/** Payment references are globally unique per provider (that is the idempotency guarantee), so tests suffix the run id. */
const pay = (invoiceId: string, ref: string, at: Date) => recordManualPayment(SA, invoiceId, `${ref}-${run}`, at);
const actionsFor = async (orgs: Org[], at: Date) => runBillingLifecycle(at, undefined, { organisationIds: orgs.map((o) => o.id) });

beforeAll(async () => {
  owner = new pg.Client({ connectionString: process.env.DATABASE_OWNER_URL });
  await owner.connect();
  SA = (await registerUser({ email: em("sa"), password: PW, fullName: "Super" })).userId;
  await owner.query("UPDATE users SET platform_role='super_admin' WHERE id=$1", [SA]);
  planA = `t${run}a`;
  planB = `t${run}b`;
  planAId = (await createPlan(SA, { key: planA, name: "Plan A", features: { bulk_invites: true, office_alerts: true, multiple_offices: false } })).id;
  planBId = (await createPlan(SA, { key: planB, name: "Plan B", features: { bulk_invites: false } })).id;
  await upsertPrice(SA, { planId: planAId, currency: "GBP", interval: "month", unitAmount: 10 });
  await upsertPrice(SA, { planId: planAId, currency: "GBP", interval: "year", unitAmount: 100 });
  await upsertPrice(SA, { planId: planBId, currency: "GBP", interval: "month", unitAmount: 5 });
});
afterAll(async () => {
  await owner.end();
  await closeAppPool();
});

describe("plans and prices are data, managed only by super admins", () => {
  it("super admin can list/create/update plans; prices are stored in minor units", async () => {
    const plans = await listPlansAdmin(SA);
    const a = plans.find((p) => p.key === planA)!;
    expect(a.prices.find((p) => p.interval === "month")).toMatchObject({ currency: "GBP", unitAmountMinor: 1000, isActive: true });
    await updatePlan(SA, planBId, { name: "Plan B", description: "cheap", features: { bulk_invites: false }, isActive: true });
  });
  it("rejects unknown features, bad keys and duplicate keys", async () => {
    await expect(createPlan(SA, { key: `x${run}`, name: "X", features: { teleport: true } })).rejects.toThrow(/Unknown feature/);
    await expect(createPlan(SA, { key: "Bad Key!", name: "X", features: {} })).rejects.toThrow();
    await expect(createPlan(SA, { key: planA, name: "Dup", features: {} })).rejects.toMatchObject({ status: 409 });
  });
  it("rejects negative prices and bad currencies", async () => {
    await expect(upsertPrice(SA, { planId: planAId, currency: "GBP", interval: "month", unitAmount: -1 })).rejects.toThrow();
    await expect(upsertPrice(SA, { planId: planAId, currency: "pounds", interval: "month", unitAmount: 1 })).rejects.toThrow();
  });
  it("a non-super-admin user is refused by the DATABASE even if app code were bypassed", async () => {
    const o = await makeOrg("plan-rls", planA);
    await expect(createPlan(o.admin, { key: `evil${run}`, name: "Evil", features: {} })).rejects.toThrow(/row-level security|violates/);
    await expect(upsertPrice(o.admin, { planId: planAId, currency: "GBP", interval: "month", unitAmount: 0.01 })).rejects.toThrow();
    expect((await listPlansAdmin(SA)).find((p) => p.key === planA)!.prices.find((p) => p.interval === "month")!.unitAmountMinor).toBe(1000);
  });
});

describe("subscribe (manual / invoice provider)", () => {
  it("refuses a plan with no price, too few licences, and unknown plans", async () => {
    const o = await makeOrg("sub-err", planA, 5);
    await expect(subscribe(o.ctx, "company_admin", { planKey: planB, interval: "year", licences: 5 }, NOW)).rejects.toMatchObject({ status: 422 }); // B has no yearly price
    await expect(subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5, currency: "USD" }, NOW)).rejects.toMatchObject({ status: 422 });
    await addEmployee(o, "sub-err-e1");
    await addEmployee(o, "sub-err-e2"); // 3 active members
    await expect(subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 2 }, NOW)).rejects.toMatchObject({ status: 422 });
    await expect(subscribe(o.ctx, "company_admin", { planKey: "nope", interval: "month", licences: 5 }, NOW)).rejects.toMatchObject({ status: 404 });
    await expect(subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 0 }, NOW)).rejects.toThrow();
    await expect(subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 1.5 }, NOW)).rejects.toThrow();
  });

  it("employees cannot subscribe or view billing", async () => {
    const o = await makeOrg("sub-rbac", planA);
    const e = await addEmployee(o, "sub-rbac-e");
    const ectx = (await resolveTenant(e, o.id)).ctx;
    await expect(subscribe(ectx, "employee", { planKey: planA, interval: "month", licences: 5 }, NOW)).rejects.toMatchObject({ status: 403 });
    await expect(getBillingOverview(ectx, "employee")).rejects.toMatchObject({ status: 403 });
  });

  it("monthly: creates an open invoice for licences x unit price, stays on trial until paid, then activates", async () => {
    const o = await makeOrg("sub-month", planA, 5);
    const r = await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    expect(r.status).toBe("pending");
    expect(r.invoiceNumber).toMatch(/^LB-\d{6}$/);
    let [inv] = await invoices(o.id);
    expect(inv).toMatchObject({ kind: "subscription", status: "open", currency: "GBP" });
    expect(Number(inv.total_minor)).toBe(5000);
    expect((await sub(o.id)).status).toBe("trial"); // not paid => no change

    expect((await pay(r.invoiceId, "BANK-REF-1", NOW)).duplicate).toBe(false);
    [inv] = await invoices(o.id);
    const s = await sub(o.id);
    expect(inv.status).toBe("paid");
    expect(s).toMatchObject({ status: "active", licence_limit: 5, billing_interval: "month" });
    expect(new Date(s.current_period_end).toISOString()).toBe(addInterval(NOW, "month").toISOString());
    expect(s.pending_invoice_id).toBeNull();
  });

  it("payments are idempotent: the same reference twice never double-applies", async () => {
    const o = await makeOrg("sub-idem", planA);
    const r = await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    await pay(r.invoiceId, "REF-IDEM", NOW);
    const end1 = (await sub(o.id)).current_period_end;
    expect((await pay(r.invoiceId, "REF-IDEM", NOW)).duplicate).toBe(true);
    expect((await payments(r.invoiceId))).toHaveLength(1);
    expect((await sub(o.id)).current_period_end).toEqual(end1);
  });

  it("reusing a payment reference for a DIFFERENT invoice is refused, not silently ignored (QA DEF-008)", async () => {
    const o1 = await makeOrg("sub-reuse1", planA);
    const o2 = await makeOrg("sub-reuse2", planA);
    const r1 = await subscribe(o1.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    const r2 = await subscribe(o2.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    await pay(r1.invoiceId, "SHARED-REF", NOW);
    await expect(pay(r2.invoiceId, "SHARED-REF", NOW)).rejects.toMatchObject({ status: 409 });
    expect((await invoices(o2.id))[0].status).toBe("open");
    expect((await sub(o2.id)).status).toBe("trial");
  });

  it("a second payment (different reference) for an already-paid invoice is recorded but does not extend the subscription", async () => {
    const o = await makeOrg("sub-twice", planA);
    const r = await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    await pay(r.invoiceId, "REF-A", NOW);
    const end1 = (await sub(o.id)).current_period_end;
    await pay(r.invoiceId, "REF-B", NOW);
    expect((await sub(o.id)).current_period_end).toEqual(end1);
    expect((await payments(r.invoiceId))).toHaveLength(2);
    expect((await owner.query("SELECT 1 FROM audit_logs WHERE organisation_id=$1 AND action='payment.unmatched_state'", [o.id])).rowCount).toBe(1);
  });

  it("rejects a payment whose amount does not match the invoice, rolling everything back", async () => {
    const o = await makeOrg("sub-amt", planA);
    const r = await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    await expect(withTenant({ userId: SA, organisationId: o.id }, (tx) =>
      applyPaymentResult(tx, { invoiceId: r.invoiceId, provider: "manual", providerPaymentId: `SHORT-${run}`, amountMinor: 4999, status: "succeeded" }, NOW, SA))).rejects.toMatchObject({ status: 422 });
    expect((await payments(r.invoiceId))).toHaveLength(0);
    expect((await invoices(o.id))[0].status).toBe("open");
  });

  it("annual billing uses the annual price and a one-year period", async () => {
    const o = await makeOrg("sub-year", planA, 3);
    const r = await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "year", licences: 3 }, NOW);
    expect(Number((await invoices(o.id))[0].total_minor)).toBe(30_000);
    await pay(r.invoiceId, "YEAR-1", NOW);
    expect(new Date((await sub(o.id)).current_period_end).toISOString()).toBe(addInterval(NOW, "year").toISOString());
  });

  it("re-subscribing replaces an unpaid subscription invoice (old one is voided)", async () => {
    const o = await makeOrg("sub-replace", planA);
    const r1 = await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    const r2 = await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 6 }, NOW);
    const inv = await invoices(o.id);
    expect(inv.find((i) => i.id === r1.invoiceId).status).toBe("void");
    expect(inv.find((i) => i.id === r2.invoiceId).status).toBe("open");
    await expect(pay(r1.invoiceId, "PAY-VOID", NOW)).resolves.toBeTruthy(); // recorded, but...
    expect((await sub(o.id)).status).toBe("trial"); // ...a void invoice never activates anything
  });

  it("an already-active subscription cannot subscribe again", async () => {
    const o = await makeOrg("sub-twice2", planA);
    await activate(o);
    await expect(subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW)).rejects.toMatchObject({ status: 409 });
  });
});

describe("changing licences and plans", () => {
  it("increase: prorated invoice for the remaining period; applied only when paid", async () => {
    const o = await makeOrg("lic-up", planA, 5);
    await activate(o, planA, "month", 5);
    const s0 = await sub(o.id);
    const half = new Date((s0.current_period_start.getTime() + s0.current_period_end.getTime()) / 2);
    const r = await changeLicences(o.ctx, "company_admin", 8, half);
    expect(r.effect).toBe("invoiced");
    const inv = (await invoices(o.id)).find((i) => i.kind === "licence_addition")!;
    expect(Number(inv.total_minor)).toBe(prorate(3 * 1000, s0.current_period_start, s0.current_period_end, half));
    expect(Number(inv.total_minor)).toBe(1500);
    expect((await sub(o.id)).licence_limit).toBe(5); // not yet
    await pay(inv.id, "LIC-UP-1", half);
    const s1 = await sub(o.id);
    expect(s1.licence_limit).toBe(8);
    expect(s1.current_period_end).toEqual(s0.current_period_end); // period does not move
  });

  it("cannot go below active members; a pending unpaid change blocks another; discard clears it", async () => {
    const o = await makeOrg("lic-guard", planA, 5);
    await addEmployee(o, "lic-guard-e1");
    await addEmployee(o, "lic-guard-e2"); // 3 active
    await activate(o, planA, "month", 5);
    await expect(changeLicences(o.ctx, "company_admin", 2, NOW)).rejects.toMatchObject({ status: 422 });
    await expect(changeLicences(o.ctx, "company_admin", 5, NOW)).rejects.toMatchObject({ status: 400 });
    const half = addDays(NOW, 10);
    await changeLicences(o.ctx, "company_admin", 7, half);
    await expect(changeLicences(o.ctx, "company_admin", 9, half)).rejects.toMatchObject({ status: 409 });
    await discardPendingChange(o.ctx, "company_admin");
    expect((await invoices(o.id)).find((i) => i.kind === "licence_addition").status).toBe("void");
    await expect(changeLicences(o.ctx, "company_admin", 9, half)).resolves.toBeTruthy();
  });

  it("decrease is scheduled for renewal and applied then (mock provider), never below real usage", async () => {
    const o = await makeOrg("lic-down", planA, 6);
    await addEmployee(o, "lic-down-e1"); // 2 active
    await activate(o, planA, "month", 6);
    expect((await changeLicences(o.ctx, "company_admin", 3, NOW)).effect).toBe("scheduled");
    expect((await sub(o.id)).licence_limit).toBe(6);
    expect((await sub(o.id)).scheduled_licence_limit).toBe(3);
    await useProvider(o.id, "mock");
    const end = (await sub(o.id)).current_period_end as Date;
    const acts = await actionsFor([o], addDays(end, 0));
    expect(acts.map((a) => a.action)).toEqual(["renewed"]);
    const s = await sub(o.id);
    expect(s).toMatchObject({ licence_limit: 3, status: "active", scheduled_licence_limit: null });
    expect(Number((await invoices(o.id)).find((i) => i.kind === "renewal").total_minor)).toBe(3000);
  });

  it("upgrade (higher price) is immediate with a prorated difference; downgrade is scheduled", async () => {
    const o = await makeOrg("plan-chg", planB, 4);
    const r0 = await subscribe(o.ctx, "company_admin", { planKey: planB, interval: "month", licences: 4 }, NOW);
    await pay(r0.invoiceId, "PLAN-B-1", NOW);
    const s0 = await sub(o.id);
    const half = new Date((s0.current_period_start.getTime() + s0.current_period_end.getTime()) / 2);
    const up = await changePlan(o.ctx, "company_admin", { planKey: planA }, half);
    expect(up.effect).toBe("invoiced");
    const inv = (await invoices(o.id)).find((i) => i.kind === "plan_change")!;
    expect(Number(inv.total_minor)).toBe(prorate((1000 - 500) * 4, s0.current_period_start, s0.current_period_end, half));
    await pay(inv.id, "UPGRADE-1", half);
    expect((await sub(o.id)).plan_id).toBe(planAId);
    expect((await withTenant(o.ctx, (tx) => getEntitlements(tx, half)))!.features.bulk_invites).toBe(true);

    expect((await changePlan(o.ctx, "company_admin", { planKey: planB }, half)).effect).toBe("scheduled");
    expect((await sub(o.id)).plan_id).toBe(planAId); // still A until renewal
    expect((await sub(o.id)).scheduled_plan_id).toBe(planBId);
    await expect(changePlan(o.ctx, "company_admin", { planKey: planB, interval: "year" }, half)).rejects.toMatchObject({ status: 422 }); // B has no yearly price
  });

  it("changes need an active paid subscription", async () => {
    const o = await makeOrg("chg-trial", planA);
    await expect(changeLicences(o.ctx, "company_admin", 9, NOW)).rejects.toMatchObject({ status: 409 });
    await expect(changePlan(o.ctx, "company_admin", { planKey: planB }, NOW)).rejects.toMatchObject({ status: 409 });
  });
});
describe("cancel, resume and expiry", () => {
  it("cancel keeps access until the paid period ends; the lifecycle then expires it; data is retained", async () => {
    const o = await makeOrg("cancel", planA);
    await activate(o);
    await cancelSubscription(o.ctx, "company_admin", NOW);
    const s = await sub(o.id);
    expect(s.status).toBe("cancelled");
    expect(accessFor({ status: s.status, trialEndsAt: s.trial_ends_at, currentPeriodEnd: s.current_period_end, pastDueSince: null }, NOW).level).toBe("warning");
    expect(await actionsFor([o], addDays(NOW, 5))).toEqual([]); // before period end: nothing happens
    const acts = await actionsFor([o], addDays(s.current_period_end, 1));
    expect(acts[0]!.action).toBe("expired");
    expect((await sub(o.id)).status).toBe("expired");
    expect((await owner.query("SELECT 1 FROM memberships WHERE organisation_id=$1", [o.id])).rowCount).toBe(1); // nothing deleted
    expect((await actionsFor([o], addDays(s.current_period_end, 2)))).toEqual([]); // idempotent
  });

  it("resume works before the period ends and not after", async () => {
    const o = await makeOrg("resume", planA);
    await activate(o);
    await cancelSubscription(o.ctx, "company_admin", NOW);
    await resumeSubscription(o.ctx, "company_admin", NOW);
    expect((await sub(o.id)).status).toBe("active");
    await cancelSubscription(o.ctx, "company_admin", NOW);
    await expect(resumeSubscription(o.ctx, "company_admin", addDays((await sub(o.id)).current_period_end, 1))).rejects.toMatchObject({ status: 409 });
    await expect(resumeSubscription((await makeOrg("resume2", planA)).ctx, "company_admin", NOW)).rejects.toMatchObject({ status: 409 }); // not cancelled
  });

  it("cancelling during a trial keeps the trial until it ends", async () => {
    const o = await makeOrg("cancel-trial", planA);
    await cancelSubscription(o.ctx, "company_admin", NOW);
    const s = await sub(o.id);
    expect(s.status).toBe("cancelled");
    expect(new Date(s.current_period_end).getTime()).toBe(new Date(s.trial_ends_at).getTime());
    await resumeSubscription(o.ctx, "company_admin", NOW);
    expect((await sub(o.id)).status).toBe("trial");
  });

  it("trial expiry: read-only afterwards (invitations/offices refused), but suspending members and subscribing still work", async () => {
    const o = await makeOrg("trial-exp", planA);
    const e = await addEmployee(o, "trial-exp-e1");
    await owner.query("UPDATE subscriptions SET trial_ends_at = now() - interval '1 day' WHERE organisation_id=$1", [o.id]);
    expect((await actionsFor([o], NOW))[0]!.action).toBe("trial_expired");
    expect((await sub(o.id)).status).toBe("expired");
    await expect(createInvitation(o.ctx, "company_admin", { email: em("blocked-invite") })).rejects.toMatchObject({ status: 402 });
    await expect(createDepartment(o.ctx, "company_admin", "Nope")).rejects.toMatchObject({ status: 402 });
    await expect(previewImport(o.ctx, "company_admin", "email\na@x.test")).rejects.toMatchObject({ status: 402 });
    const overview = await getBillingOverview(o.ctx, "company_admin"); // billing stays reachable
    expect(overview.access.level).toBe("read_only");
    expect(e).toBeTruthy();
    const r = await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    await pay(r.invoiceId, "REVIVE-1", NOW);
    expect((await sub(o.id)).status).toBe("active");
    await expect(createDepartment(o.ctx, "company_admin", "Now allowed")).resolves.toBeTruthy();
  });
});

describe("renewals, failed payments, grace and suspension", () => {
  it("mock provider: renewal succeeds, extends the period, and re-running is a no-op", async () => {
    const o = await makeOrg("ren-ok", planA);
    await activate(o);
    await useProvider(o.id, "mock");
    const s0 = await sub(o.id);
    expect((await actionsFor([o], s0.current_period_end))[0]!.action).toBe("renewed");
    const s1 = await sub(o.id);
    expect(new Date(s1.current_period_end).toISOString()).toBe(addInterval(s0.current_period_end, "month").toISOString());
    expect(s1.status).toBe("active");
    expect(await actionsFor([o], s0.current_period_end)).toEqual([]);
    expect((await invoices(o.id)).filter((i) => i.kind === "renewal")).toHaveLength(1);
  });

  it("not due yet => nothing happens", async () => {
    const o = await makeOrg("ren-early", planA);
    await activate(o);
    await useProvider(o.id, "mock");
    expect(await actionsFor([o], addDays(NOW, 10))).toEqual([]);
  });

  it("failed payment -> past_due with warning; daily retries; success restores active", async () => {
    const o = await makeOrg("ren-fail", planA);
    await activate(o);
    await useProvider(o.id, "mock", "fail");
    const end = (await sub(o.id)).current_period_end as Date;
    expect((await actionsFor([o], end))[0]!.action).toBe("payment_failed");
    let s = await sub(o.id);
    expect(s.status).toBe("past_due");
    expect(accessFor({ status: s.status, trialEndsAt: null, currentPeriodEnd: s.current_period_end, pastDueSince: s.past_due_since }, end).level).toBe("warning");
    expect(await actionsFor([o], addDays(end, 0.5))).toEqual([]); // less than a day since the last attempt
    expect((await actionsFor([o], addDays(end, 1.1)))[0]!.action).toBe("payment_failed"); // retried, failed again
    await useProvider(o.id, "mock", null); // customer fixed their card
    expect((await actionsFor([o], addDays(end, 2.5)))[0]!.action).toBe("retry_succeeded");
    s = await sub(o.id);
    expect(s).toMatchObject({ status: "active", past_due_since: null });
    expect(new Date(s.current_period_end).toISOString()).toBe(addInterval(end, "month").toISOString());
    const pays = await owner.query("SELECT status FROM payments WHERE organisation_id=$1 ORDER BY created_at", [o.id]);
    expect(pays.rows.map((r) => r.status).slice(-3)).toEqual(["failed", "failed", "succeeded"]);
  });

  it("grace expires -> suspended (payment_overdue) -> blocked; paying the invoice restores it", async () => {
    const o = await makeOrg("ren-susp", planA);
    await activate(o);
    await useProvider(o.id, "mock", "fail");
    const end = (await sub(o.id)).current_period_end as Date;
    await actionsFor([o], end);
    expect((await actionsFor([o], addDays(end, 8)))[0]!.action).toBe("suspended");
    const s = await sub(o.id);
    expect(s).toMatchObject({ status: "suspended", suspended_reason: "payment_overdue" });
    expect(accessFor({ status: "suspended", trialEndsAt: null, currentPeriodEnd: s.current_period_end, pastDueSince: s.past_due_since }, end).level).toBe("blocked");
    const open = (await invoices(o.id)).find((i) => i.kind === "renewal" && i.status === "open")!;
    await pay(open.id, "LATE-PAY-1", addDays(end, 9));
    expect((await sub(o.id)).status).toBe("active");
    expect(new Date((await sub(o.id)).current_period_end).toISOString()).toBe(addInterval(end, "month").toISOString());
  });

  it("an ADMIN suspension is not lifted by a late payment", async () => {
    const o = await makeOrg("ren-adminsusp", planA);
    const r = await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    await suspendCompany(SA, o.id, "abuse investigation");
    await pay(r.invoiceId, "PAY-WHILE-SUSP", NOW);
    expect((await sub(o.id)).status).toBe("suspended");
  });

  it("manual (invoice) provider: unpaid renewal -> past_due immediately; grace then suspension", async () => {
    const o = await makeOrg("ren-manual", planA);
    await activate(o);
    const end = (await sub(o.id)).current_period_end as Date;
    expect((await actionsFor([o], end))[0]!.action).toBe("renewal_invoiced_unpaid");
    expect((await sub(o.id)).status).toBe("past_due");
    expect((await invoices(o.id)).filter((i) => i.kind === "renewal" && i.status === "open")).toHaveLength(1);
    expect(await actionsFor([o], addDays(end, 3))).toEqual([]); // manual invoices are not auto-retried
    expect((await actionsFor([o], addDays(end, 8)))[0]!.action).toBe("suspended");
  });

  it("billing the renewal never goes below the real number of active members", async () => {
    const o = await makeOrg("ren-floor", planA, 6);
    for (let i = 0; i < 3; i++) await addEmployee(o, `ren-floor-e${i}`); // 4 active
    await activate(o, planA, "month", 6);
    await owner.query("UPDATE subscriptions SET scheduled_licence_limit=1 WHERE organisation_id=$1", [o.id]); // forced stale schedule
    await useProvider(o.id, "mock");
    await actionsFor([o], (await sub(o.id)).current_period_end);
    expect((await sub(o.id)).licence_limit).toBe(4);
  });

  it("a plan with its price removed cannot be renewed: subscription goes past_due with an audit trail, no crash", async () => {
    const pk = `t${run}c`;
    const pid = (await createPlan(SA, { key: pk, name: "Temp", features: {} })).id;
    await upsertPrice(SA, { planId: pid, currency: "GBP", interval: "month", unitAmount: 3 });
    const o = await makeOrg("ren-noprice", pk);
    await activate(o, pk);
    const priceId = (await listPlansAdmin(SA)).find((p) => p.key === pk)!.prices[0]!.id;
    await setPriceActive(SA, priceId, false);
    await useProvider(o.id, "mock");
    expect((await actionsFor([o], (await sub(o.id)).current_period_end))[0]!.action).toBe("renewal_blocked_no_price");
    expect((await sub(o.id)).status).toBe("past_due");
    expect((await owner.query("SELECT 1 FROM audit_logs WHERE organisation_id=$1 AND action='subscription.renewal_no_price'", [o.id])).rowCount).toBe(1);
  });

  it("concurrent lifecycle runs create exactly one renewal invoice and one charge", async () => {
    const o = await makeOrg("ren-race", planA);
    await activate(o);
    await useProvider(o.id, "mock");
    const end = (await sub(o.id)).current_period_end as Date;
    await Promise.all([actionsFor([o], end), actionsFor([o], end), actionsFor([o], end)]);
    expect((await invoices(o.id)).filter((i) => i.kind === "renewal" && i.status !== "void")).toHaveLength(1);
    expect((await owner.query("SELECT count(*)::int n FROM payments WHERE organisation_id=$1 AND status='succeeded' AND provider='mock'", [o.id])).rows[0].n).toBe(1);
    expect(new Date((await sub(o.id)).current_period_end).toISOString()).toBe(addInterval(end, "month").toISOString());
  });

  it("one broken tenant never stops the others, and its error is logged once per day (QA DEF-007)", async () => {
    const bad = await makeOrg("ren-bad", planA);
    const good = await makeOrg("ren-good", planA);
    await activate(bad);
    await activate(good);
    await useProvider(bad.id, "does-not-exist"); // unknown provider => processing throws for this tenant only
    await useProvider(good.id, "mock");
    const end = (await sub(bad.id)).current_period_end as Date;
    const acts1 = await actionsFor([bad, good], end);
    expect(acts1.find((a) => a.organisationId === bad.id)!.action).toBe("error");
    expect(acts1.find((a) => a.organisationId === good.id)!.action).toBe("renewed");
    await actionsFor([bad, good], end);
    await actionsFor([bad, good], end);
    const logged = await owner.query("SELECT count(*)::int n FROM audit_logs WHERE organisation_id=$1 AND action='lifecycle.error'", [bad.id]);
    expect(logged.rows[0].n).toBe(1);
  });

  it("the mock provider is refused unless explicitly enabled", async () => {
    const { getProvider } = await import("../../src/modules/billing/providers");
    const saved = process.env.BILLING_ALLOW_MOCK;
    delete process.env.BILLING_ALLOW_MOCK;
    expect(() => getProvider("mock")).toThrow(/only available in tests/);
    expect(() => getProvider("stripe")).toThrow(/Unknown billing provider/);
    process.env.BILLING_ALLOW_MOCK = saved;
  });
});

describe("super admin: companies, trials, invoices", () => {
  it("suspend blocks entry for the whole company; reactivate restores the right state", async () => {
    const o = await makeOrg("adm-susp", planA);
    await activate(o);
    await suspendCompany(SA, o.id, "contract dispute");
    await expect(resolveTenant(o.admin, o.id)).rejects.toThrow(/Not an active member/);
    expect((await sub(o.id)).status).toBe("suspended");
    await expect(suspendCompany(SA, o.id, "x")).rejects.toThrow(); // reason too short
    await reactivateCompany(SA, o.id, NOW);
    expect((await sub(o.id)).status).toBe("active");
    expect((await resolveTenant(o.admin, o.id)).membership.role).toBe("company_admin");
    expect((await owner.query("SELECT 1 FROM audit_logs WHERE organisation_id=$1 AND action IN ('company.suspended','company.reactivated')", [o.id])).rowCount).toBe(2);
  });

  it("extend trial: only for trials/never-paid companies; resets an expired trial to trial", async () => {
    const o = await makeOrg("adm-trial", planA);
    await owner.query("UPDATE subscriptions SET status='expired', trial_ends_at = now() - interval '2 days' WHERE organisation_id=$1", [o.id]);
    await extendTrial(SA, o.id, 10, NOW);
    const s = await sub(o.id);
    expect(s.status).toBe("trial");
    expect(new Date(s.trial_ends_at).getTime()).toBeGreaterThan(addDays(NOW, 9).getTime());
    await expect(extendTrial(SA, o.id, 0, NOW)).rejects.toThrow();
    const paid = await makeOrg("adm-trial-paid", planA);
    await activate(paid);
    await expect(extendTrial(SA, paid.id, 5, NOW)).rejects.toMatchObject({ status: 409 });
  });

  it("lists companies with computed access, and invoices with filters; void works only on open invoices", async () => {
    const o = await makeOrg("adm-list", planA);
    const r = await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    const row = (await listCompaniesAdmin(SA, { q: "adm-list Co" })).rows.find((c) => c.id === o.id)!;
    expect(row).toMatchObject({ subStatus: "trial", members: 1, plan: "Plan A" });
    expect((await listInvoicesAdmin(SA, "open")).rows.some((i) => i.id === r.invoiceId)).toBe(true);
    await voidInvoice(SA, r.invoiceId);
    await expect(voidInvoice(SA, r.invoiceId)).rejects.toMatchObject({ status: 409 });
    expect((await listInvoicesAdmin(SA, "open")).rows.some((i) => i.id === r.invoiceId)).toBe(false);
  });
});

describe("admin lists: pagination and search (QA DEF-006)", () => {
  it("pages are bounded, stable and non-overlapping; totals are correct", async () => {
    const p1 = await listCompaniesAdmin(SA, { page: 1 });
    expect(p1.rows.length).toBeLessThanOrEqual(25);
    expect(p1.total).toBeGreaterThan(25); // this suite alone creates dozens of companies
    expect(p1.pages).toBe(Math.ceil(p1.total / 25));
    const p2 = await listCompaniesAdmin(SA, { page: 2 });
    expect(p2.rows.some((r) => p1.rows.some((x) => x.id === r.id))).toBe(false);
    expect((await listCompaniesAdmin(SA, { page: 99_999 })).rows).toEqual([]);
    expect((await listCompaniesAdmin(SA, { page: -5 })).page).toBe(1);
  });
  it("search is case-insensitive and treats % and _ literally (no wildcard injection)", async () => {
    const o = await makeOrg("srch", planA);
    expect((await listCompaniesAdmin(SA, { q: "SRCH co" })).rows.map((r) => r.id)).toContain(o.id);
    expect((await listCompaniesAdmin(SA, { q: "%" })).total).toBe(0); // no company name contains a literal %
    expect((await listCompaniesAdmin(SA, { q: "_" })).total).toBe(0);
    expect((await listCompaniesAdmin(SA, { q: "x'; DROP TABLE organisations;--" })).total).toBe(0);
    expect((await owner.query("SELECT to_regclass('public.organisations') t")).rows[0].t).toBe("organisations");
  });
  it("overview counts match the data", async () => {
    const { companyCounts } = await import("../../src/modules/admin/platform");
    const c = await companyCounts(SA);
    expect(c.total).toBe((await owner.query("SELECT count(*)::int n FROM organisations")).rows[0].n);
    expect(Object.values(c.byStatus).reduce((a, b) => a + b, 0)).toBe(c.total);
  });
});

describe("tenant isolation and tamper-resistance for money", () => {
  it("a company admin sees only their own invoices and cannot fetch another company's", async () => {
    const a = await makeOrg("iso-a", planA);
    const b = await makeOrg("iso-b", planA);
    const ra = await subscribe(a.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    const rb = await subscribe(b.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    expect((await getBillingOverview(a.ctx, "company_admin")).invoices.map((i) => i.id)).toEqual([ra.invoiceId]);
    await expect(getInvoice(a.ctx, "company_admin", rb.invoiceId)).rejects.toMatchObject({ status: 404 });
    expect((await getInvoice(a.ctx, "company_admin", ra.invoiceId)).number).toBe(ra.invoiceNumber);
  });

  it("an admin context (not system) cannot write invoices/payments/subscription billing fields, and nobody can DELETE financial rows", async () => {
    const o = await makeOrg("iso-write", planA);
    const r = await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    // each expected failure runs in its own transaction (PostgreSQL aborts the rest of a transaction after an error)
    await withTenant(o.ctx, async (tx) => {
      expect((await tx.query("UPDATE invoices SET status='paid' WHERE id=$1", [r.invoiceId])).rowCount).toBe(0);
    });
    await expect(withTenant(o.ctx, (tx) => tx.query("INSERT INTO payments (organisation_id, invoice_id, amount_minor, currency, status, provider, provider_payment_id) VALUES ($1,$2,5000,'GBP','succeeded','manual','forged')", [o.id, r.invoiceId]))).rejects.toThrow(/row-level security/);
    await expect(withTenant(o.ctx, (tx) => tx.query("DELETE FROM invoices WHERE id=$1", [r.invoiceId]))).rejects.toThrow(/permission denied/);
    await expect(withTenant(o.ctx, (tx) => tx.query("DELETE FROM payments"))).rejects.toThrow(/permission denied/);
    expect((await invoices(o.id))[0].status).toBe("open");
  });

  it("employees see no invoices or subscriptions at all; the lifecycle enumerator refuses non-system callers", async () => {
    const o = await makeOrg("iso-emp", planA);
    await subscribe(o.ctx, "company_admin", { planKey: planA, interval: "month", licences: 5 }, NOW);
    const e = await addEmployee(o, "iso-emp-e");
    const ectx = (await resolveTenant(e, o.id)).ctx;
    await withTenant(ectx, async (tx) => {
      expect((await tx.query("SELECT 1 FROM invoices")).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM payments")).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM subscriptions")).rowCount).toBe(0);
    });
    await expect(withTenant(o.ctx, (tx) => tx.query("SELECT * FROM billing_due_subscriptions(now())"))).rejects.toThrow(/forbidden/);
    await withTenant(o.ctx, async (tx) => {
      expect((await tx.query("SELECT 1 FROM billing_events")).rowCount).toBe(0);
    });
  });

  it("invoice numbers are unique and increasing", async () => {
    const all = (await owner.query("SELECT number FROM invoices ORDER BY created_at")).rows.map((r) => r.number as string);
    expect(new Set(all).size).toBe(all.length);
    const n = all.map((x) => Number(x.slice(3)));
    expect(n.every((v, i) => i === 0 || v > n[i - 1]!)).toBe(true);
  });

  it("no commute/profile table is reachable by the platform billing views", async () => {
    await withTenant({ userId: SA, organisationId: null }, async (tx) => {
      expect((await tx.query("SELECT 1 FROM commute_profiles")).rowCount).toBe(0);
    });
  });
});
