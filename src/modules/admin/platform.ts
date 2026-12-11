// Super Admin operations. Authorisation = RBAC (assertCan) AND the database (policies check users.platform_role,
// a DB flag — never a client claim). No function here touches commute, routine or address data.
import { z } from "zod";
import { writeAudit } from "../audit/audit";
import { applyPaymentResult, toInvoice, type InvoiceSummary } from "../billing/billing";
import { accessFor } from "../billing/access";
import { addDays } from "../billing/dates";
import { FEATURE_KEYS, type Feature } from "../entitlements/entitlements";
import { AppError } from "../errors";
import { toCsv } from "../employees/csv";
import { assertCan } from "../rbac/permissions";
import { withTenant, type TenantContext } from "../tenancy/withTenant";

const ROLE = "super_admin" as const;
const asAdmin = (userId: string, organisationId: string | null = null): TenantContext => ({ userId, organisationId });

// ---------------------------------------------------------------------------
// Plans & prices — pricing and feature entitlements are data, editable without a deploy.
// ---------------------------------------------------------------------------
const featuresSchema = z.record(z.string(), z.boolean()).superRefine((f, ctx) => {
  for (const k of Object.keys(f)) if (!FEATURE_KEYS.includes(k as Feature)) ctx.addIssue({ code: "custom", message: `Unknown feature: ${k}` });
});
const planSchema = z.object({
  key: z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{1,39}$/, "Key: 2-40 chars, lowercase letters, digits, - or _"),
  name: z.string().trim().min(1, "Name is required").max(80),
  description: z.string().trim().max(300).optional(),
  features: featuresSchema,
});

export interface PlanAdminRow {
  id: string; key: string; name: string; description: string | null; features: Record<string, boolean>; isActive: boolean;
  prices: { id: string; currency: string; interval: "month" | "year"; unitAmountMinor: number; isActive: boolean }[];
  subscribers: number;
}

export async function listPlansAdmin(adminId: string): Promise<PlanAdminRow[]> {
  assertCan(ROLE, "platform:plans.manage");
  return withTenant(asAdmin(adminId), async (tx) => {
    const plans = (await tx.query("SELECT * FROM subscription_plans ORDER BY created_at")).rows;
    const prices = (await tx.query("SELECT * FROM plan_prices ORDER BY currency, billing_interval")).rows;
    const subs = (await tx.query("SELECT plan_id, count(*)::int n FROM subscriptions GROUP BY plan_id")).rows;
    return plans.map((p) => ({
      id: p.id, key: p.key, name: p.name, description: p.description, features: p.features, isActive: p.is_active,
      prices: prices.filter((x) => x.plan_id === p.id).map((x) => ({ id: x.id, currency: x.currency.trim(), interval: x.billing_interval, unitAmountMinor: x.unit_amount_minor, isActive: x.is_active })),
      subscribers: subs.find((x) => x.plan_id === p.id)?.n ?? 0,
    }));
  });
}

export async function createPlan(adminId: string, input: unknown): Promise<{ id: string }> {
  assertCan(ROLE, "platform:plans.manage");
  const d = planSchema.parse(input);
  return withTenant(asAdmin(adminId), async (tx) => {
    try {
      const r = await tx.query("INSERT INTO subscription_plans (key, name, description, features) VALUES ($1,$2,$3,$4) RETURNING id", [d.key, d.name, d.description ?? null, JSON.stringify(d.features)]);
      await writeAudit(tx, { organisationId: null, actorUserId: adminId, action: "plan.created", targetType: "plan", targetId: r.rows[0].id, metadata: { key: d.key } });
      return { id: r.rows[0].id as string };
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new AppError("A plan with that key already exists.", 409);
      throw e;
    }
  });
}

export async function updatePlan(adminId: string, planId: string, input: unknown): Promise<void> {
  assertCan(ROLE, "platform:plans.manage");
  const d = planSchema.omit({ key: true }).extend({ isActive: z.boolean() }).parse(input);
  await withTenant(asAdmin(adminId), async (tx) => {
    const r = await tx.query("UPDATE subscription_plans SET name=$2, description=$3, features=$4, is_active=$5 WHERE id=$1", [planId, d.name, d.description ?? null, JSON.stringify(d.features), d.isActive]);
    if (!r.rowCount) throw new AppError("Plan not found", 404);
    await writeAudit(tx, { organisationId: null, actorUserId: adminId, action: "plan.updated", targetType: "plan", targetId: planId, metadata: { isActive: d.isActive } });
  });
}

const priceSchema = z.object({
  planId: z.string().uuid(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code, e.g. GBP"),
  interval: z.enum(["month", "year"]),
  /** Entered in MAJOR units (e.g. 4.99) and stored in minor units; rounded to the nearest minor unit. */
  unitAmount: z.number().min(0, "Price cannot be negative").max(100_000),
});

export async function upsertPrice(adminId: string, input: unknown): Promise<void> {
  assertCan(ROLE, "platform:plans.manage");
  const d = priceSchema.parse(input);
  const minor = Math.round(d.unitAmount * 100);
  await withTenant(asAdmin(adminId), async (tx) => {
    if (!(await tx.query("SELECT 1 FROM subscription_plans WHERE id=$1", [d.planId])).rowCount) throw new AppError("Plan not found", 404);
    await tx.query(
      `INSERT INTO plan_prices (plan_id, currency, billing_interval, unit_amount_minor, is_active) VALUES ($1,$2,$3,$4,true)
       ON CONFLICT (plan_id, currency, billing_interval) DO UPDATE SET unit_amount_minor = EXCLUDED.unit_amount_minor, is_active = true`,
      [d.planId, d.currency, d.interval, minor],
    );
    // Existing subscribers keep their invoices; the new price applies from their next invoice.
    await writeAudit(tx, { organisationId: null, actorUserId: adminId, action: "plan.price_set", targetType: "plan", targetId: d.planId, metadata: { currency: d.currency, interval: d.interval, unitAmountMinor: minor } });
  });
}

export async function setPriceActive(adminId: string, priceId: string, active: boolean): Promise<void> {
  assertCan(ROLE, "platform:plans.manage");
  await withTenant(asAdmin(adminId), async (tx) => {
    const r = await tx.query("UPDATE plan_prices SET is_active=$2 WHERE id=$1", [priceId, active]);
    if (!r.rowCount) throw new AppError("Price not found", 404);
    await writeAudit(tx, { organisationId: null, actorUserId: adminId, action: active ? "plan.price_activated" : "plan.price_deactivated", targetType: "price", targetId: priceId });
  });
}

// ---------------------------------------------------------------------------
// Companies
// ---------------------------------------------------------------------------
export interface CompanyAdminRow {
  id: string; name: string; orgStatus: string; createdAt: Date;
  plan: string | null; subStatus: string | null; accessLevel: string | null; licenceLimit: number | null; members: number;
  trialEndsAt: Date | null; currentPeriodEnd: Date | null; provider: string | null; suspendedReason: string | null;
}

export const PAGE_SIZE = 25;
export interface Page<T> { rows: T[]; total: number; page: number; pages: number }

/** Escapes LIKE wildcards so a search for "50%" matches literally. */
const BS = String.fromCharCode(92);
const likeEscape = (q: string) => q.split(BS).join(BS + BS).replace(/%/g, BS + "%").replace(/_/g, BS + "_");

export async function listCompaniesAdmin(
  adminId: string,
  opts: { page?: number; q?: string; now?: Date } = {},
): Promise<Page<CompanyAdminRow>> {
  assertCan(ROLE, "platform:companies.manage");
  const now = opts.now ?? new Date();
  const page = Math.max(Math.floor(opts.page ?? 1), 1);
  const q = (opts.q ?? "").trim().slice(0, 80);
  const like = q ? `%${likeEscape(q)}%` : null;
  return withTenant(asAdmin(adminId), async (tx) => {
    const total = (await tx.query("SELECT count(*)::int AS n FROM organisations WHERE ($1::text IS NULL OR name ILIKE $1)", [like])).rows[0].n as number;
    const r = await tx.query(
      `SELECT o.id, o.name, o.status AS org_status, o.created_at, p.name AS plan, s.status AS sub_status, s.licence_limit,
              s.trial_ends_at, s.current_period_end, s.past_due_since, s.provider, s.suspended_reason,
              (SELECT count(*)::int FROM memberships m WHERE m.organisation_id = o.id AND m.status = 'active') AS members
       FROM organisations o
       LEFT JOIN LATERAL (SELECT * FROM subscriptions x WHERE x.organisation_id = o.id ORDER BY x.created_at DESC LIMIT 1) s ON true
       LEFT JOIN subscription_plans p ON p.id = s.plan_id
       WHERE ($1::text IS NULL OR o.name ILIKE $1)
       ORDER BY o.created_at DESC, o.id LIMIT $2 OFFSET $3`,
      [like, PAGE_SIZE, (page - 1) * PAGE_SIZE],
    );
    const rows = r.rows.map((x) => ({
      id: x.id, name: x.name, orgStatus: x.org_status, createdAt: x.created_at, plan: x.plan, subStatus: x.sub_status,
      accessLevel: x.sub_status ? accessFor({ status: x.sub_status, trialEndsAt: x.trial_ends_at, currentPeriodEnd: x.current_period_end, pastDueSince: x.past_due_since }, now).level : null,
      licenceLimit: x.licence_limit, members: x.members, trialEndsAt: x.trial_ends_at, currentPeriodEnd: x.current_period_end,
      provider: x.provider, suspendedReason: x.suspended_reason,
    }));
    return { rows, total, page, pages: Math.max(Math.ceil(total / PAGE_SIZE), 1) };
  });
}

/** Company counts by subscription state for the overview (one cheap aggregate, no row listing). */
export async function companyCounts(adminId: string): Promise<{ total: number; byStatus: Record<string, number>; suspendedOrgs: number }> {
  assertCan(ROLE, "platform:companies.manage");
  return withTenant(asAdmin(adminId), async (tx) => {
    const r = await tx.query(
      `SELECT s.status, count(*)::int AS n FROM organisations o
       LEFT JOIN LATERAL (SELECT status FROM subscriptions x WHERE x.organisation_id = o.id ORDER BY x.created_at DESC LIMIT 1) s ON true GROUP BY s.status`);
    const susp = (await tx.query("SELECT count(*)::int n FROM organisations WHERE status='suspended'")).rows[0].n as number;
    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const row of r.rows) { byStatus[row.status ?? "none"] = row.n; total += row.n; }
    return { total, byStatus, suspendedOrgs: susp };
  });
}

/** Hard stop for a whole company (e.g. abuse, contract). Their people keep their own accounts and data. */
export async function suspendCompany(adminId: string, orgId: string, reason: string): Promise<void> {
  assertCan(ROLE, "platform:company.suspend");
  const why = z.string().trim().min(3, "Please give a reason").max(200).parse(reason);
  await withTenant(asAdmin(adminId, orgId), async (tx) => {
    const o = await tx.query("UPDATE organisations SET status='suspended', updated_at=now() WHERE id=$1", [orgId]);
    if (!o.rowCount) throw new AppError("Company not found", 404);
    await tx.query("UPDATE subscriptions SET status='suspended', suspended_reason=$2, updated_at=now() WHERE organisation_id=$1", [orgId, why]);
    await writeAudit(tx, { organisationId: orgId, actorUserId: adminId, action: "company.suspended", metadata: { reason: why } });
  });
}

export async function reactivateCompany(adminId: string, orgId: string, now: Date = new Date()): Promise<void> {
  assertCan(ROLE, "platform:company.suspend");
  await withTenant(asAdmin(adminId, orgId), async (tx) => {
    const o = await tx.query("UPDATE organisations SET status='active', updated_at=now() WHERE id=$1", [orgId]);
    if (!o.rowCount) throw new AppError("Company not found", 404);
    const s = (await tx.query("SELECT * FROM subscriptions WHERE organisation_id=$1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE", [orgId])).rows[0];
    if (s?.status === "suspended") {
      // Restore to whatever the dates justify: a paid period still running, a trial still running, else expired.
      const status = s.current_period_end && s.current_period_end > now ? "active" : s.trial_ends_at && !s.current_period_start && s.trial_ends_at > now ? "trial" : "expired";
      await tx.query("UPDATE subscriptions SET status=$2, suspended_reason=NULL, past_due_since=NULL, updated_at=now() WHERE id=$1", [s.id, status]);
    }
    await writeAudit(tx, { organisationId: orgId, actorUserId: adminId, action: "company.reactivated" });
  });
}

export async function extendTrial(adminId: string, orgId: string, daysInput: unknown, now: Date = new Date()): Promise<void> {
  assertCan(ROLE, "platform:companies.manage");
  const days = z.number().int().min(1).max(90).parse(daysInput);
  await withTenant(asAdmin(adminId, orgId), async (tx) => {
    const s = (await tx.query("SELECT * FROM subscriptions WHERE organisation_id=$1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE", [orgId])).rows[0];
    if (!s) throw new AppError("Company not found", 404);
    if (s.current_period_start) throw new AppError("This company has a paid subscription; trials cannot be extended.", 409);
    if (!["trial", "expired", "cancelled"].includes(s.status)) throw new AppError("Only a trial can be extended.", 409);
    const base = s.trial_ends_at && s.trial_ends_at > now ? s.trial_ends_at : now;
    await tx.query("UPDATE subscriptions SET status='trial', trial_ends_at=$2, cancel_requested_at=NULL, updated_at=now() WHERE id=$1", [s.id, addDays(base, days)]);
    await writeAudit(tx, { organisationId: orgId, actorUserId: adminId, action: "trial.extended", metadata: { days } });
  });
}

// ---------------------------------------------------------------------------
// Invoices (platform-wide) and offline payments
// ---------------------------------------------------------------------------
export interface InvoiceAdminRow extends InvoiceSummary { organisationId: string; organisationName: string }

export async function listInvoicesAdmin(adminId: string, status?: string, pageNo = 1): Promise<Page<InvoiceAdminRow>> {
  assertCan(ROLE, "platform:billing.view");
  const page = Math.max(Math.floor(pageNo), 1);
  return withTenant(asAdmin(adminId), async (tx) => {
    const total = (await tx.query("SELECT count(*)::int AS n FROM invoices WHERE ($1::text IS NULL OR status = $1)", [status ?? null])).rows[0].n as number;
    const r = await tx.query(
      `SELECT i.*, o.name AS organisation_name FROM invoices i JOIN organisations o ON o.id = i.organisation_id
       WHERE ($1::text IS NULL OR i.status = $1) ORDER BY i.created_at DESC, i.id LIMIT $2 OFFSET $3`, [status ?? null, PAGE_SIZE, (page - 1) * PAGE_SIZE]);
    return {
      rows: r.rows.map((x) => ({ ...toInvoice(x), organisationId: x.organisation_id, organisationName: x.organisation_name })),
      total, page, pages: Math.max(Math.ceil(total / PAGE_SIZE), 1),
    };
  });
}

const refSchema = z.string().trim().min(3, "Enter the payment reference (e.g. bank transfer reference)").max(100);

/** Records a payment received outside the card provider (bank transfer). Idempotent per reference. */
export async function recordManualPayment(adminId: string, invoiceId: string, reference: unknown, now: Date = new Date()): Promise<{ duplicate: boolean }> {
  assertCan(ROLE, "platform:billing.view");
  assertCan(ROLE, "platform:companies.manage");
  const ref = refSchema.parse(reference);
  const inv = await withTenant(asAdmin(adminId), async (tx) => (await tx.query("SELECT id, organisation_id, total_minor FROM invoices WHERE id=$1", [invoiceId])).rows[0]);
  if (!inv) throw new AppError("Invoice not found", 404);
  return withTenant(asAdmin(adminId, inv.organisation_id), async (tx) => {
    const r = await applyPaymentResult(tx, { invoiceId, provider: "manual", providerPaymentId: ref, amountMinor: Number(inv.total_minor), status: "succeeded" }, now, adminId);
    return { duplicate: r.duplicate };
  });
}

export async function voidInvoice(adminId: string, invoiceId: string): Promise<void> {
  assertCan(ROLE, "platform:companies.manage");
  const inv = await withTenant(asAdmin(adminId), async (tx) => (await tx.query("SELECT id, organisation_id, status FROM invoices WHERE id=$1", [invoiceId])).rows[0]);
  if (!inv) throw new AppError("Invoice not found", 404);
  if (inv.status !== "open") throw new AppError("Only open invoices can be voided.", 409);
  await withTenant(asAdmin(adminId, inv.organisation_id), async (tx) => {
    await tx.query("UPDATE invoices SET status='void' WHERE id=$1 AND status='open'", [invoiceId]);
    await tx.query("UPDATE subscriptions SET pending_invoice_id = NULL WHERE pending_invoice_id = $1", [invoiceId]);
    await writeAudit(tx, { organisationId: inv.organisation_id, actorUserId: adminId, action: "invoice.voided", targetType: "invoice", targetId: invoiceId });
  });
}

// ---------------------------------------------------------------------------
// Audit log viewer
// ---------------------------------------------------------------------------
export interface AuditRow { id: number; at: Date; action: string; organisation: string | null; actor: string | null; targetType: string | null; targetId: string | null }

export async function listAudit(adminId: string, limit = 200): Promise<AuditRow[]> {
  assertCan(ROLE, "platform:audit.view");
  return withTenant(asAdmin(adminId), async (tx) => {
    const r = await tx.query(
      `SELECT a.id, a.created_at, a.action, o.name AS organisation, a.target_type, a.target_id
       FROM audit_logs a LEFT JOIN organisations o ON o.id = a.organisation_id
       ORDER BY a.id DESC LIMIT $1`, [Math.min(limit, 500)]);
    // actor emails are deliberately not joined: the viewer shows what happened and where, not who in personal terms
    return r.rows.map((x) => ({ id: Number(x.id), at: x.created_at, action: x.action, organisation: x.organisation, actor: null, targetType: x.target_type, targetId: x.target_id }));
  });
}

export interface PlatformOverview {
  organisations: Record<string, number>;
  subscriptions: Record<string, number>;
  licencesAssigned: number; users: number; newUsers7d: number; newOrganisations30d: number;
  commuteProfilesConfigured: number; routinesInUse: number;
  apiKeysActive: number; apiKeysUsed7d: number;
  webhookEndpointsActive: number; webhookEndpointsDisabled: number;
  webhookDeliveries24h: Record<string, number>; webhookBacklog: number;
}

/** Platform analytics for the super admin: COUNTS ONLY (enforced inside the database function). */
export async function getPlatformOverview(adminId: string, now: Date = new Date()): Promise<PlatformOverview> {
  return withTenant({ userId: adminId, organisationId: null }, async (tx) =>
    (await tx.query("SELECT platform_overview($1) AS r", [now])).rows[0].r as PlatformOverview);
}

export function platformOverviewCsv(o: PlatformOverview, now: Date): string {
  const rows: (string | number)[][] = [["generated_at", now.toISOString()]];
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === "number") rows.push([k, v]);
    else for (const [s, n] of Object.entries(v)) rows.push([`${k}.${s}`, n as number]);
  }
  return toCsv(["metric", "value"], rows);
}
