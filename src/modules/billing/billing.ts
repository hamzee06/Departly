import { z } from "zod";
import { writeAudit } from "../audit/audit";
import { AppError } from "../errors";
import { assertCan, type Role } from "../rbac/permissions";
import { withTenant, type TenantContext, type Tx } from "../tenancy/withTenant";
import { accessFor, type Access, type SubscriptionStatus } from "./access";
import { addInterval, type Interval } from "./dates";
import { getProvider, type BillingProvider } from "./providers";
import { prorate, subscriptionLine, sumLines, type LineItem } from "./pricing";

const INVOICE_DUE_DAYS = 14;
const intervalSchema = z.enum(["month", "year"]);
const licencesSchema = z.number().int("Licences must be a whole number").min(1, "At least 1 licence").max(100_000);

/** Runs fn in the trusted billing 'system' context for this tenant. Callers must have passed assertCan() first. */
function asSystem<T>(ctx: TenantContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!ctx.organisationId) throw new AppError("No organisation context", 400);
  return withTenant({ userId: ctx.userId, organisationId: ctx.organisationId, orgRole: "system" }, fn);
}

export interface SubRow {
  id: string;
  organisation_id: string;
  plan_id: string;
  status: SubscriptionStatus;
  billing_interval: Interval;
  licence_limit: number;
  currency: string;
  trial_ends_at: Date | null;
  current_period_start: Date | null;
  current_period_end: Date | null;
  past_due_since: Date | null;
  last_payment_attempt_at: Date | null;
  suspended_reason: string | null;
  pending_invoice_id: string | null;
  scheduled_plan_id: string | null;
  scheduled_licence_limit: number | null;
  scheduled_billing_interval: Interval | null;
  provider: string;
  provider_customer_ref: string | null;
}

export async function lockSubscription(tx: Tx): Promise<SubRow> {
  const r = await tx.query("SELECT * FROM subscriptions ORDER BY created_at DESC LIMIT 1 FOR UPDATE");
  if (!r.rows[0]) throw new AppError("This organisation has no subscription.", 404);
  return r.rows[0] as SubRow;
}
export const activeMembers = async (tx: Tx): Promise<number> =>
  (await tx.query("SELECT count(*)::int AS n FROM memberships WHERE status = 'active'")).rows[0].n as number;

export async function unitPrice(tx: Tx, planId: string, currency: string, interval: Interval): Promise<number | null> {
  const r = await tx.query(
    "SELECT unit_amount_minor FROM plan_prices WHERE plan_id=$1 AND currency=$2 AND billing_interval=$3 AND is_active",
    [planId, currency, interval],
  );
  return r.rows[0] ? (r.rows[0].unit_amount_minor as number) : null;
}

interface InvoiceInput {
  sub: SubRow;
  kind: "subscription" | "renewal" | "licence_addition" | "plan_change";
  lines: LineItem[];
  periodStart: Date;
  periodEnd: Date;
  metadata: { planId: string; interval: Interval; licenceLimit: number };
  now: Date;
}
export async function createInvoice(tx: Tx, i: InvoiceInput): Promise<{ id: string; number: string; total: number }> {
  const subtotal = sumLines(i.lines);
  const due = new Date(i.now.getTime() + INVOICE_DUE_DAYS * 86_400_000);
  const r = await tx.query(
    `INSERT INTO invoices (organisation_id, subscription_id, kind, currency, period_start, period_end, line_items, metadata,
                           subtotal_minor, tax_minor, total_minor, issued_at, due_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,$9,$10,$11) RETURNING id, number`,
    [i.sub.organisation_id, i.sub.id, i.kind, i.sub.currency, i.periodStart, i.periodEnd, JSON.stringify(i.lines), JSON.stringify(i.metadata), subtotal, i.now, due],
  );
  return { id: r.rows[0].id, number: r.rows[0].number, total: subtotal };
}

async function voidOpenInvoices(tx: Tx, subId: string, kinds: string[]) {
  await tx.query("UPDATE invoices SET status='void' WHERE subscription_id=$1 AND status='open' AND kind = ANY($2)", [subId, kinds]);
}

// ---------------------------------------------------------------------------
// Payment application — the ONE place that turns money into subscription state. Idempotent.
// Used by: the charge flow, the lifecycle job, super-admin "record payment", and (later) provider webhooks.
// ---------------------------------------------------------------------------
export interface PaymentResult {
  invoiceId: string;
  provider: string;
  providerPaymentId: string;
  amountMinor: number;
  status: "succeeded" | "failed";
  failureReason?: string;
}

export async function applyPaymentResult(tx: Tx, a: PaymentResult, now: Date, actorUserId: string | null): Promise<{ duplicate: boolean; applied: boolean }> {
  const inv = (await tx.query("SELECT * FROM invoices WHERE id = $1 FOR UPDATE", [a.invoiceId])).rows[0];
  if (!inv) throw new AppError("Invoice not found", 404);
  const org = inv.organisation_id as string;

  const ins = await tx.query(
    `INSERT INTO payments (organisation_id, invoice_id, amount_minor, currency, status, provider, provider_payment_id, failure_reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (provider, provider_payment_id) DO NOTHING RETURNING id`,
    [org, inv.id, a.amountMinor, inv.currency, a.status, a.provider, a.providerPaymentId, a.failureReason ?? null],
  );
  if (!ins.rowCount) {
    // Same provider event already processed — but if that reference belongs to a DIFFERENT invoice, a human made a
    // mistake (e.g. reused a bank reference). Refuse loudly rather than silently ignoring the second invoice (QA DEF-008).
    const prev = (await tx.query("SELECT invoice_id FROM payments WHERE provider=$1 AND provider_payment_id=$2", [a.provider, a.providerPaymentId])).rows[0];
    if (prev && prev.invoice_id !== inv.id) throw new AppError("That payment reference was already used for a different invoice.", 409);
    return { duplicate: true, applied: false };
  }

  const sub = (await tx.query("SELECT * FROM subscriptions WHERE id = $1 FOR UPDATE", [inv.subscription_id])).rows[0] as SubRow;

  if (a.status === "failed") {
    await tx.query(
      `UPDATE subscriptions SET last_payment_attempt_at = $2,
         status = CASE WHEN $3 = 'renewal' AND status = 'active' THEN 'past_due' ELSE status END,
         past_due_since = CASE WHEN $3 = 'renewal' THEN COALESCE(past_due_since, $2) ELSE past_due_since END,
         updated_at = now() WHERE id = $1`,
      [sub.id, now, inv.kind],
    );
    await writeAudit(tx, { organisationId: org, actorUserId, action: "payment.failed", targetType: "invoice", targetId: inv.id, metadata: { reason: a.failureReason ?? null } });
    return { duplicate: false, applied: false };
  }

  if (inv.status !== "open") {
    // Money arrived for an invoice that is already paid/void. Recorded for reconciliation; subscription untouched.
    await writeAudit(tx, { organisationId: org, actorUserId, action: "payment.unmatched_state", targetType: "invoice", targetId: inv.id, metadata: { invoiceStatus: inv.status } });
    return { duplicate: false, applied: false };
  }
  if (Number(inv.total_minor) !== a.amountMinor) throw new AppError("The payment amount does not match the invoice total.", 422);

  await tx.query("UPDATE invoices SET status='paid', paid_at=$2 WHERE id=$1", [inv.id, now]);
  const meta = inv.metadata as { planId?: string; interval?: Interval; licenceLimit?: number };
  const planId = meta.planId ?? sub.plan_id;
  const interval = meta.interval ?? sub.billing_interval;
  const limit = meta.licenceLimit ?? sub.licence_limit;
  // An admin-imposed suspension must survive a late payment; an automatic payment_overdue suspension is lifted by paying.
  const keepSuspended = sub.status === "suspended" && sub.suspended_reason !== "payment_overdue";

  if (inv.kind === "subscription" || inv.kind === "renewal") {
    await tx.query(
      `UPDATE subscriptions SET plan_id=$2, billing_interval=$3, licence_limit=$4,
         current_period_start=$5, current_period_end=$6,
         status = CASE WHEN $7 THEN status ELSE 'active' END,
         past_due_since = NULL, suspended_reason = CASE WHEN $7 THEN suspended_reason ELSE NULL END, cancel_requested_at = NULL,
         pending_invoice_id = NULL, last_payment_attempt_at = $8,
         scheduled_plan_id = CASE WHEN $9 = 'renewal' THEN NULL ELSE scheduled_plan_id END,
         scheduled_licence_limit = CASE WHEN $9 = 'renewal' THEN NULL ELSE scheduled_licence_limit END,
         scheduled_billing_interval = CASE WHEN $9 = 'renewal' THEN NULL ELSE scheduled_billing_interval END,
         updated_at = now()
       WHERE id=$1`,
      [sub.id, planId, interval, limit, inv.period_start, inv.period_end, keepSuspended, now, inv.kind],
    );
  } else {
    // licence_addition / plan_change: mid-period; the period itself does not move
    await tx.query(
      `UPDATE subscriptions SET plan_id=$2, licence_limit=$3, pending_invoice_id = NULL, updated_at = now() WHERE id=$1`,
      [sub.id, planId, limit],
    );
  }
  await writeAudit(tx, { organisationId: org, actorUserId, action: "payment.succeeded", targetType: "invoice", targetId: inv.id,
    metadata: { kind: inv.kind, amountMinor: a.amountMinor, provider: a.provider } });
  return { duplicate: false, applied: true };
}

/** Attempts a charge for an open invoice with the subscription provider and records the outcome. */
export async function chargeInvoice(
  ctx: TenantContext, invoiceId: string, provider: BillingProvider, customerRef: string | null, now: Date, attemptKey: string,
): Promise<"succeeded" | "failed" | "pending"> {
  const inv = await asSystem(ctx, async (tx) => (await tx.query("SELECT id, number, total_minor, currency, status FROM invoices WHERE id=$1", [invoiceId])).rows[0]);
  if (!inv || inv.status !== "open") throw new AppError("Invoice is not open.", 409);
  const res = await provider.charge({
    invoiceId, invoiceNumber: inv.number, amountMinor: Number(inv.total_minor), currency: inv.currency, customerRef,
    idempotencyKey: `${invoiceId}:${attemptKey}`,
  });
  if (res.status === "pending") return "pending";
  await asSystem(ctx, (tx) =>
    applyPaymentResult(tx, {
      invoiceId, provider: provider.name, providerPaymentId: res.providerPaymentId, amountMinor: Number(inv.total_minor),
      status: res.status, failureReason: res.status === "failed" ? res.failureReason : undefined,
    }, now, ctx.userId),
  );
  return res.status;
}

// ---------------------------------------------------------------------------
// Company-admin operations
// ---------------------------------------------------------------------------
export const subscribeSchema = z.object({
  planKey: z.string().trim().min(1).max(50),
  interval: intervalSchema,
  licences: licencesSchema,
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).default("GBP"),
});

/** Start (or restart) a paid subscription. Creates an open invoice; access changes when it is paid. */
export async function subscribe(ctx: TenantContext, role: Role, input: unknown, now: Date = new Date()): Promise<{ invoiceId: string; invoiceNumber: string; status: "succeeded" | "failed" | "pending" }> {
  assertCan(role, "org:billing.manage");
  const d = subscribeSchema.parse(input);
  const made = await asSystem(ctx, async (tx) => {
    const sub = await lockSubscription(tx);
    if (sub.status === "suspended") throw new AppError("This account is suspended. Please contact support.", 403);
    if (sub.status === "active" || sub.status === "past_due") throw new AppError("You already have a paid subscription. Use change plan or change licences.", 409);
    const plan = (await tx.query("SELECT id, name FROM subscription_plans WHERE key=$1 AND is_active", [d.planKey])).rows[0];
    if (!plan) throw new AppError("That plan is not available.", 404);
    const price = await unitPrice(tx, plan.id, d.currency, d.interval);
    if (price === null) throw new AppError("That plan has no price configured for the chosen billing period and currency.", 422);
    const used = await activeMembers(tx);
    if (d.licences < used) throw new AppError(`You have ${used} active members, so you need at least ${used} licences.`, 422);

    await voidOpenInvoices(tx, sub.id, ["subscription"]);
    const periodStart = now;
    const periodEnd = addInterval(now, d.interval);
    const inv = await createInvoice(tx, {
      sub: { ...sub, currency: d.currency }, kind: "subscription", now, periodStart, periodEnd,
      lines: [subscriptionLine(plan.name, d.interval, d.licences, price)],
      metadata: { planId: plan.id, interval: d.interval, licenceLimit: d.licences },
    });
    await tx.query("UPDATE subscriptions SET currency=$2, pending_invoice_id=$3, updated_at=now() WHERE id=$1", [sub.id, d.currency, inv.id]);
    await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId, action: "subscription.subscribe_requested", targetType: "invoice", targetId: inv.id,
      metadata: { plan: d.planKey, interval: d.interval, licences: d.licences } });
    return { inv, sub };
  });
  const status = await chargeInvoice(ctx, made.inv.id, getProvider(made.sub.provider), made.sub.provider_customer_ref, now, "initial");
  return { invoiceId: made.inv.id, invoiceNumber: made.inv.number, status };
}

async function requirePaidActive(tx: Tx): Promise<SubRow> {
  const sub = await lockSubscription(tx);
  if (sub.status !== "active") throw new AppError("This change is only available on an active paid subscription.", 409);
  if (!sub.current_period_start || !sub.current_period_end) throw new AppError("Subscription period is missing.", 500);
  if (sub.pending_invoice_id) {
    const open = await tx.query("SELECT 1 FROM invoices WHERE id=$1 AND status='open'", [sub.pending_invoice_id]);
    if (open.rowCount) throw new AppError("Pay or cancel your pending change before making another.", 409);
  }
  return sub;
}

/** Increase = immediate, prorated invoice. Decrease = scheduled for the next renewal. Never below active members. */
export async function changeLicences(ctx: TenantContext, role: Role, newLimitInput: unknown, now: Date = new Date()): Promise<{ effect: "applied" | "invoiced" | "scheduled"; invoiceId?: string; status?: "succeeded" | "failed" | "pending" }> {
  assertCan(role, "org:billing.manage");
  const newLimit = licencesSchema.parse(newLimitInput);
  const r = await asSystem(ctx, async (tx) => {
    const sub = await requirePaidActive(tx);
    if (newLimit === sub.licence_limit) throw new AppError("That is already your number of licences.", 400);
    const used = await activeMembers(tx);
    if (newLimit < used) throw new AppError(`You have ${used} active members. Suspend or remove people first, or choose at least ${used}.`, 422);

    if (newLimit < sub.licence_limit) {
      await tx.query("UPDATE subscriptions SET scheduled_licence_limit=$2, updated_at=now() WHERE id=$1", [sub.id, newLimit]);
      await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId, action: "subscription.licences_scheduled", metadata: { newLimit } });
      return { effect: "scheduled" as const };
    }
    const unit = await unitPrice(tx, sub.plan_id, sub.currency, sub.billing_interval);
    if (unit === null) throw new AppError("Your current plan has no active price; please contact support.", 422);
    const plan = (await tx.query("SELECT name FROM subscription_plans WHERE id=$1", [sub.plan_id])).rows[0];
    const added = newLimit - sub.licence_limit;
    const amount = prorate(added * unit, sub.current_period_start!, sub.current_period_end!, now);
    if (amount === 0) {
      await tx.query("UPDATE subscriptions SET licence_limit=$2, updated_at=now() WHERE id=$1", [sub.id, newLimit]);
      return { effect: "applied" as const };
    }
    const line: LineItem = { description: `${plan.name} plan — ${added} additional licence${added === 1 ? "" : "s"} (prorated to ${sub.current_period_end!.toISOString().slice(0, 10)})`, quantity: added, unitAmountMinor: unit, amountMinor: amount };
    const inv = await createInvoice(tx, { sub, kind: "licence_addition", now, periodStart: now, periodEnd: sub.current_period_end!, lines: [line],
      metadata: { planId: sub.plan_id, interval: sub.billing_interval, licenceLimit: newLimit } });
    await tx.query("UPDATE subscriptions SET pending_invoice_id=$2, scheduled_licence_limit=NULL, updated_at=now() WHERE id=$1", [sub.id, inv.id]);
    await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId, action: "subscription.licences_invoiced", targetType: "invoice", targetId: inv.id, metadata: { newLimit } });
    return { effect: "invoiced" as const, invoiceId: inv.id, sub };
  });
  if (r.effect !== "invoiced") return { effect: r.effect };
  const status = await chargeInvoice(ctx, r.invoiceId!, getProvider(r.sub!.provider), r.sub!.provider_customer_ref, now, "licences");
  return { effect: "invoiced", invoiceId: r.invoiceId, status };
}

/** Upgrade (higher unit price, same interval) = immediate + prorated difference. Anything else = next renewal. */
export async function changePlan(ctx: TenantContext, role: Role, input: unknown, now: Date = new Date()): Promise<{ effect: "applied" | "invoiced" | "scheduled"; invoiceId?: string; status?: "succeeded" | "failed" | "pending" }> {
  assertCan(role, "org:billing.manage");
  const d = z.object({ planKey: z.string().trim().min(1).max(50), interval: intervalSchema.optional() }).parse(input);
  const r = await asSystem(ctx, async (tx) => {
    const sub = await requirePaidActive(tx);
    const plan = (await tx.query("SELECT id, name FROM subscription_plans WHERE key=$1 AND is_active", [d.planKey])).rows[0];
    if (!plan) throw new AppError("That plan is not available.", 404);
    const interval = d.interval ?? sub.billing_interval;
    if (plan.id === sub.plan_id && interval === sub.billing_interval) throw new AppError("You are already on that plan.", 400);
    const newUnit = await unitPrice(tx, plan.id, sub.currency, interval);
    if (newUnit === null) throw new AppError("That plan has no price for the chosen billing period.", 422);
    const oldUnit = await unitPrice(tx, sub.plan_id, sub.currency, sub.billing_interval);
    if (oldUnit === null) throw new AppError("Your current plan has no active price; please contact support.", 422);

    const immediate = interval === sub.billing_interval && newUnit >= oldUnit;
    if (!immediate) {
      await tx.query("UPDATE subscriptions SET scheduled_plan_id=$2, scheduled_billing_interval=$3, updated_at=now() WHERE id=$1", [sub.id, plan.id, interval]);
      await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId, action: "subscription.plan_scheduled", metadata: { plan: d.planKey, interval } });
      return { effect: "scheduled" as const };
    }
    const amount = prorate((newUnit - oldUnit) * sub.licence_limit, sub.current_period_start!, sub.current_period_end!, now);
    if (amount === 0) {
      await tx.query("UPDATE subscriptions SET plan_id=$2, scheduled_plan_id=NULL, scheduled_billing_interval=NULL, updated_at=now() WHERE id=$1", [sub.id, plan.id]);
      await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId, action: "subscription.plan_changed", metadata: { plan: d.planKey } });
      return { effect: "applied" as const };
    }
    const line: LineItem = { description: `Upgrade to ${plan.name} — price difference for ${sub.licence_limit} licence${sub.licence_limit === 1 ? "" : "s"} (prorated)`, quantity: sub.licence_limit, unitAmountMinor: newUnit - oldUnit, amountMinor: amount };
    const inv = await createInvoice(tx, { sub, kind: "plan_change", now, periodStart: now, periodEnd: sub.current_period_end!, lines: [line],
      metadata: { planId: plan.id, interval: sub.billing_interval, licenceLimit: sub.licence_limit } });
    await tx.query("UPDATE subscriptions SET pending_invoice_id=$2, scheduled_plan_id=NULL, scheduled_billing_interval=NULL, updated_at=now() WHERE id=$1", [sub.id, inv.id]);
    await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId, action: "subscription.plan_upgrade_invoiced", targetType: "invoice", targetId: inv.id, metadata: { plan: d.planKey } });
    return { effect: "invoiced" as const, invoiceId: inv.id, sub };
  });
  if (r.effect !== "invoiced") return { effect: r.effect };
  const status = await chargeInvoice(ctx, r.invoiceId!, getProvider(r.sub!.provider), r.sub!.provider_customer_ref, now, "plan");
  return { effect: "invoiced", invoiceId: r.invoiceId, status };
}

/** Drops an unpaid pending change (voids its invoice) and any scheduled change. */
export async function discardPendingChange(ctx: TenantContext, role: Role): Promise<void> {
  assertCan(role, "org:billing.manage");
  await asSystem(ctx, async (tx) => {
    const sub = await lockSubscription(tx);
    if (sub.pending_invoice_id) await tx.query("UPDATE invoices SET status='void' WHERE id=$1 AND status='open' AND kind <> 'renewal'", [sub.pending_invoice_id]);
    await tx.query("UPDATE subscriptions SET pending_invoice_id=NULL, scheduled_plan_id=NULL, scheduled_licence_limit=NULL, scheduled_billing_interval=NULL, updated_at=now() WHERE id=$1", [sub.id]);
    await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId, action: "subscription.pending_discarded" });
  });
}

/** Cancel: keep access until the paid period (or trial) ends, then the lifecycle job expires it. Nothing is deleted. */
export async function cancelSubscription(ctx: TenantContext, role: Role, now: Date = new Date()): Promise<void> {
  assertCan(role, "org:billing.manage");
  await asSystem(ctx, async (tx) => {
    const sub = await lockSubscription(tx);
    if (!["trial", "active", "past_due"].includes(sub.status)) throw new AppError("There is no active subscription to cancel.", 409);
    const end = sub.status === "trial" ? sub.trial_ends_at : sub.current_period_end;
    await tx.query(
      `UPDATE subscriptions SET status='cancelled', cancel_requested_at=$2, current_period_end=COALESCE($3, current_period_end),
         scheduled_plan_id=NULL, scheduled_licence_limit=NULL, scheduled_billing_interval=NULL, pending_invoice_id=NULL, updated_at=now() WHERE id=$1`,
      [sub.id, now, end],
    );
    await tx.query("UPDATE invoices SET status='void' WHERE subscription_id=$1 AND status='open' AND kind <> 'renewal'", [sub.id]);
    await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId, action: "subscription.cancelled", metadata: { accessUntil: end?.toISOString() ?? null } });
  });
}

/** Undo a cancellation while the paid period (or trial) has not ended yet. */
export async function resumeSubscription(ctx: TenantContext, role: Role, now: Date = new Date()): Promise<void> {
  assertCan(role, "org:billing.manage");
  await asSystem(ctx, async (tx) => {
    const sub = await lockSubscription(tx);
    if (sub.status !== "cancelled") throw new AppError("Only a cancelled subscription can be resumed.", 409);
    const wasTrial = !sub.current_period_start; // never had a paid period
    const end = wasTrial ? sub.trial_ends_at : sub.current_period_end;
    if (!end || end <= now) throw new AppError("The period has ended. Please subscribe again.", 409);
    await tx.query("UPDATE subscriptions SET status=$2, cancel_requested_at=NULL, updated_at=now() WHERE id=$1", [sub.id, wasTrial ? "trial" : "active"]);
    await writeAudit(tx, { organisationId: ctx.organisationId, actorUserId: ctx.userId, action: "subscription.resumed" });
  });
}

// ---------------------------------------------------------------------------
// Read model for the billing page
// ---------------------------------------------------------------------------
export interface PlanOffer {
  key: string; name: string; description: string | null; features: Record<string, boolean>;
  prices: { currency: string; interval: Interval; unitAmountMinor: number }[];
}
export interface InvoiceSummary {
  id: string; number: string; kind: string; status: string; currency: string; totalMinor: number;
  issuedAt: Date; dueAt: Date; paidAt: Date | null; periodStart: Date; periodEnd: Date;
}
export interface BillingOverview {
  subscription: SubRow & { planKey: string; planName: string; scheduledPlanName: string | null };
  access: Access;
  activeMembers: number;
  unitPriceMinor: number | null;
  plans: PlanOffer[];
  invoices: InvoiceSummary[];
  pendingInvoice: InvoiceSummary | null;
}

export async function getBillingOverview(ctx: TenantContext, role: Role, now: Date = new Date()): Promise<BillingOverview> {
  assertCan(role, "org:billing.manage");
  return asSystem(ctx, async (tx) => {
    const s = (await tx.query(
      `SELECT s.*, p.key AS plan_key, p.name AS plan_name, sp.name AS scheduled_plan_name
       FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id LEFT JOIN subscription_plans sp ON sp.id = s.scheduled_plan_id
       ORDER BY s.created_at DESC LIMIT 1`)).rows[0];
    if (!s) throw new AppError("This organisation has no subscription.", 404);
    const plans = (await tx.query(
      `SELECT p.key, p.name, p.description, p.features,
              COALESCE(json_agg(json_build_object('currency', x.currency, 'interval', x.billing_interval, 'unitAmountMinor', x.unit_amount_minor)
                ORDER BY x.currency, x.billing_interval) FILTER (WHERE x.id IS NOT NULL), '[]') AS prices
       FROM subscription_plans p LEFT JOIN plan_prices x ON x.plan_id = p.id AND x.is_active
       WHERE p.is_active GROUP BY p.id ORDER BY p.name`)).rows as PlanOffer[];
    const inv = (await tx.query("SELECT * FROM invoices ORDER BY created_at DESC LIMIT 36")).rows.map(toInvoice);
    return {
      subscription: { ...(s as SubRow), planKey: s.plan_key, planName: s.plan_name, scheduledPlanName: s.scheduled_plan_name },
      access: accessFor({ status: s.status, trialEndsAt: s.trial_ends_at, currentPeriodEnd: s.current_period_end, pastDueSince: s.past_due_since }, now),
      activeMembers: await activeMembers(tx),
      unitPriceMinor: await unitPrice(tx, s.plan_id, s.currency, s.billing_interval),
      plans,
      invoices: inv,
      pendingInvoice: inv.find((i) => i.id === s.pending_invoice_id && i.status === "open") ?? inv.find((i) => i.status === "open" && i.kind === "renewal") ?? null,
    };
  });
}

export function toInvoice(x: Record<string, unknown>): InvoiceSummary {
  return {
    id: x.id as string, number: x.number as string, kind: x.kind as string, status: x.status as string, currency: (x.currency as string).trim(),
    totalMinor: Number(x.total_minor), issuedAt: x.issued_at as Date, dueAt: x.due_at as Date, paidAt: (x.paid_at as Date) ?? null,
    periodStart: x.period_start as Date, periodEnd: x.period_end as Date,
  };
}

export async function getInvoice(ctx: TenantContext, role: Role, id: string) {
  assertCan(role, "org:billing.manage");
  return asSystem(ctx, async (tx) => {
    const r = await tx.query(
      `SELECT i.*, o.name AS organisation_name FROM invoices i JOIN organisations o ON o.id = i.organisation_id WHERE i.id = $1`, [id]);
    if (!r.rows[0]) throw new AppError("Invoice not found", 404);
    return { ...toInvoice(r.rows[0]), lines: r.rows[0].line_items as LineItem[], organisationName: r.rows[0].organisation_name as string, subtotalMinor: Number(r.rows[0].subtotal_minor), taxMinor: Number(r.rows[0].tax_minor) };
  });
}
