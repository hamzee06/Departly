import { accessFor, allowsChanges, type Access, type SubscriptionStatus } from "../billing/access";
import { AppError } from "../errors";
import type { Tx } from "../tenancy/withTenant";

/** The catalogue of features the CODE knows how to gate. Which plan includes which feature is DATA (Super Admin). */
export const FEATURES = {
  office_alerts: "Office-wide disruption alerts",
  morning_coach: "Morning routine coach",
  bulk_invites: "Bulk invitations",
  advanced_reports: "Advanced commute reports",
  multiple_offices: "Multiple offices",
  hr_integrations: "HR integrations",
} as const;
export type Feature = keyof typeof FEATURES;
export const FEATURE_KEYS = Object.keys(FEATURES) as Feature[];

export interface Entitlements {
  planKey: string;
  planName: string;
  status: SubscriptionStatus;
  licenceLimit: number;
  features: Partial<Record<Feature, boolean>>;
  access: Access;
}

/** Latest subscription for the tenant (any status) + plan features + the access level it implies right now. */
export async function getEntitlements(tx: Tx, now: Date = new Date()): Promise<Entitlements | null> {
  const r = await tx.query(
    `SELECT p.key, p.name, p.features, s.status, s.licence_limit, s.trial_ends_at, s.current_period_end, s.past_due_since
     FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
     ORDER BY s.created_at DESC LIMIT 1`,
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    planKey: row.key,
    planName: row.name,
    status: row.status,
    licenceLimit: row.licence_limit,
    features: row.features,
    access: accessFor(
      { status: row.status, trialEndsAt: row.trial_ends_at, currentPeriodEnd: row.current_period_end, pastDueSince: row.past_due_since },
      now,
    ),
  };
}

/** Refuses changes that add people or cost when the subscription is read-only, blocked or missing. */
export async function assertWritable(tx: Tx, now: Date = new Date()): Promise<Entitlements> {
  const e = await getEntitlements(tx, now);
  if (!e) throw new AppError("This organisation has no subscription.", 402);
  if (!allowsChanges(e.access)) throw new AppError(e.access.message ?? "Your subscription does not allow changes right now.", 402);
  return e;
}

export async function requireFeature(tx: Tx, feature: Feature, label: string, now: Date = new Date()): Promise<Entitlements> {
  const e = await assertWritable(tx, now);
  if (!e.features[feature]) throw new AppError(`${label} is not included in your current plan.`, 402);
  return e;
}
