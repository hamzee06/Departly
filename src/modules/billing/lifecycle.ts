// Subscription lifecycle job. Run on a schedule (scripts/billing-run.ts; becomes a worker job in Phase 7).
// Idempotent: running it twice for the same instant changes nothing the second time (guards: status checks,
// unique renewal invoice per period, unique provider payment ids). Never performs network I/O inside a DB transaction.
import { SYSTEM_USER_ID, writeAudit } from "../audit/audit";
import { withTenant, type TenantContext } from "../tenancy/withTenant";
import { addDays, addInterval } from "./dates";
import { DEFAULT_ACCESS_CONFIG, type AccessConfig } from "./access";
import { activeMembers, chargeInvoice, createInvoice, lockSubscription, unitPrice, type SubRow } from "./billing";
import { getProvider } from "./providers";
import { subscriptionLine } from "./pricing";

const sys = (organisationId: string | null): TenantContext => ({ userId: SYSTEM_USER_ID, organisationId, orgRole: "system" });
const RETRY_EVERY_MS = 24 * 3_600_000;

export interface LifecycleAction {
  organisationId: string;
  subscriptionId: string;
  action: string;
}

export async function runBillingLifecycle(
  now: Date = new Date(),
  cfg: AccessConfig = DEFAULT_ACCESS_CONFIG,
  opts: { organisationIds?: string[] } = {},
): Promise<LifecycleAction[]> {
  const due = await withTenant(sys(null), async (tx) =>
    (await tx.query("SELECT organisation_id, subscription_id FROM billing_due_subscriptions($1)", [now])).rows as { organisation_id: string; subscription_id: string }[],
  );
  const actions: LifecycleAction[] = [];
  const only = opts.organisationIds ? new Set(opts.organisationIds) : null;
  for (const d of due) {
    if (only && !only.has(d.organisation_id)) continue;
    try {
      const a = await processOne(d.organisation_id, d.subscription_id, now, cfg);
      if (a) actions.push({ organisationId: d.organisation_id, subscriptionId: d.subscription_id, action: a });
    } catch (e) {
      // One tenant failing must never stop the others. Recorded for the operator, but the same error is logged at
      // most once per day per tenant so a stuck subscription cannot flood the audit log (QA DEF-007).
      const msg = String((e as Error).message).slice(0, 200);
      await withTenant(sys(d.organisation_id), async (tx) => {
        const seen = await tx.query(
          `SELECT 1 FROM audit_logs WHERE organisation_id=$1 AND action='lifecycle.error' AND metadata->>'message'=$2 AND created_at > $3 LIMIT 1`,
          [d.organisation_id, msg, new Date(Date.now() - 24 * 3_600_000)],
        );
        if (!seen.rowCount) await writeAudit(tx, { organisationId: d.organisation_id, actorUserId: null, action: "lifecycle.error", metadata: { message: msg } });
      }).catch(() => {});
      actions.push({ organisationId: d.organisation_id, subscriptionId: d.subscription_id, action: "error" });
    }
  }
  return actions;
}

type Step =
  | { kind: "done"; action: string | null }
  | { kind: "charge"; mode: "renewal" | "retry"; invoiceId: string; sub: SubRow };

async function processOne(orgId: string, subId: string, now: Date, cfg: AccessConfig): Promise<string | null> {
  const ctx = sys(orgId);
  const step: Step = await withTenant(ctx, async (tx): Promise<Step> => {
    const sub = await lockSubscription(tx);
    if (sub.id !== subId) return { kind: "done", action: null };

    if (sub.status === "trial" && sub.trial_ends_at && sub.trial_ends_at <= now) {
      await tx.query("UPDATE subscriptions SET status='expired', updated_at=now() WHERE id=$1", [sub.id]);
      await writeAudit(tx, { organisationId: orgId, actorUserId: null, action: "subscription.trial_expired" });
      return { kind: "done", action: "trial_expired" };
    }
    if (sub.status === "cancelled" && sub.current_period_end && sub.current_period_end <= now) {
      await tx.query("UPDATE subscriptions SET status='expired', updated_at=now() WHERE id=$1", [sub.id]);
      await writeAudit(tx, { organisationId: orgId, actorUserId: null, action: "subscription.expired_after_cancellation" });
      return { kind: "done", action: "expired" };
    }
    if (sub.status === "past_due") {
      const since = sub.past_due_since ?? now;
      if (now >= addDays(since, cfg.graceDays)) {
        await tx.query("UPDATE subscriptions SET status='suspended', suspended_reason='payment_overdue', updated_at=now() WHERE id=$1", [sub.id]);
        await writeAudit(tx, { organisationId: orgId, actorUserId: null, action: "subscription.suspended_payment_overdue" });
        return { kind: "done", action: "suspended" };
      }
      // Retry only providers that can charge without a human, at most once per day.
      if (!getProvider(sub.provider).automatic) return { kind: "done", action: null };
      const last = sub.last_payment_attempt_at;
      if (last && now.getTime() - last.getTime() < RETRY_EVERY_MS) return { kind: "done", action: null };
      const inv = (await tx.query("SELECT id FROM invoices WHERE subscription_id=$1 AND status='open' AND kind='renewal' ORDER BY created_at DESC LIMIT 1", [sub.id])).rows[0];
      return inv ? { kind: "charge", mode: "retry", invoiceId: inv.id as string, sub } : { kind: "done", action: null };
    }
    if (sub.status === "active" && sub.current_period_end && sub.current_period_end <= now) {
      const r = await prepareRenewal(tx, sub, now);
      return "blocked" in r ? { kind: "done", action: "renewal_blocked_no_price" } : { kind: "charge", mode: "renewal", invoiceId: r.invoiceId, sub: r.sub };
    }
    return { kind: "done", action: null };
  });

  if (step.kind === "done") return step.action;

  // Network I/O happens here, outside any DB transaction.
  const provider = getProvider(step.sub.provider);
  const bucket = Math.floor(now.getTime() / RETRY_EVERY_MS);
  const outcome = await chargeInvoice(ctx, step.invoiceId, provider, step.sub.provider_customer_ref, now, `${step.mode}:${bucket}`);

  if (outcome === "pending") {
    // Waiting on a human (invoice / bank transfer): the period passed without payment, so start the grace clock.
    await withTenant(ctx, async (tx) => {
      await tx.query(
        `UPDATE subscriptions SET status = CASE WHEN status = 'active' THEN 'past_due' ELSE status END,
           past_due_since = COALESCE(past_due_since, $2), last_payment_attempt_at = $2, updated_at = now() WHERE id = $1`,
        [subId, now],
      );
      await writeAudit(tx, { organisationId: orgId, actorUserId: null, action: "subscription.renewal_invoice_unpaid" });
    });
    return "renewal_invoiced_unpaid";
  }
  if (outcome === "failed") return "payment_failed";
  return step.mode === "renewal" ? "renewed" : "retry_succeeded";
}

/** Creates (or finds) the renewal invoice for the next period. Returns what to charge, or marks the sub past_due if it cannot be priced. */
async function prepareRenewal(tx: import("../tenancy/withTenant").Tx, sub: SubRow, now: Date): Promise<{ invoiceId: string; sub: SubRow } | { blocked: true }> {
  const planId = sub.scheduled_plan_id ?? sub.plan_id;
  const interval = sub.scheduled_billing_interval ?? sub.billing_interval;
  const used = await activeMembers(tx);
  const licences = Math.max(sub.scheduled_licence_limit ?? sub.licence_limit, used); // never bill below real usage
  const price = await unitPrice(tx, planId, sub.currency, interval);
  if (price === null) {
    await tx.query("UPDATE subscriptions SET status='past_due', past_due_since=COALESCE(past_due_since,$2), updated_at=now() WHERE id=$1", [sub.id, now]);
    await writeAudit(tx, { organisationId: sub.organisation_id, actorUserId: null, action: "subscription.renewal_no_price", metadata: { planId, interval } });
    return { blocked: true };
  }
  const plan = (await tx.query("SELECT name FROM subscription_plans WHERE id=$1", [planId])).rows[0];
  const periodStart = sub.current_period_end!;
  const periodEnd = addInterval(periodStart, interval);

  const existing = (await tx.query("SELECT id FROM invoices WHERE subscription_id=$1 AND kind='renewal' AND period_start=$2 AND status='open'", [sub.id, periodStart])).rows[0];
  if (existing) return { invoiceId: existing.id as string, sub };

  const inv = await createInvoice(tx, {
    sub, kind: "renewal", now, periodStart, periodEnd,
    lines: [subscriptionLine(plan.name, interval, licences, price)],
    metadata: { planId, interval, licenceLimit: licences },
  });
  await tx.query("UPDATE subscriptions SET pending_invoice_id=$2, updated_at=now() WHERE id=$1", [sub.id, inv.id]);
  await writeAudit(tx, { organisationId: sub.organisation_id, actorUserId: null, action: "subscription.renewal_invoiced", targetType: "invoice", targetId: inv.id });
  return { invoiceId: inv.id, sub };
}
