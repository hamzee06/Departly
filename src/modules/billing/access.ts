import { addDays } from "./dates";

export type SubscriptionStatus = "trial" | "active" | "past_due" | "cancelled" | "suspended" | "expired";
/**
 * full       normal access
 * warning    full access, but show a billing notice (trial ending, payment overdue within grace, cancelled until period end)
 * read_only  data visible, changes that add people/cost are refused (expired grace, overdue beyond grace)
 * blocked    admin area restricted to billing only (suspended, or long expired)
 */
export type AccessLevel = "full" | "warning" | "read_only" | "blocked";

export interface AccessInput {
  status: SubscriptionStatus;
  trialEndsAt: Date | null;
  currentPeriodEnd: Date | null;
  pastDueSince: Date | null;
}
export interface AccessConfig {
  /** Days of full access with warnings after a payment fails. */
  graceDays: number;
  /** Days of read-only access after a subscription ends, before access is restricted. Data is NEVER deleted. */
  readOnlyDays: number;
}
export const DEFAULT_ACCESS_CONFIG: AccessConfig = { graceDays: 7, readOnlyDays: 30 };

export interface Access {
  level: AccessLevel;
  message: string | null;
  /** When the current state ends or the next state starts, if known. */
  until: Date | null;
}

const fmt = (d: Date) => d.toLocaleDateString("en-GB", { timeZone: "UTC" });

/** Pure function: the single source of truth for what each subscription state allows. */
export function accessFor(s: AccessInput, now: Date, cfg: AccessConfig = DEFAULT_ACCESS_CONFIG): Access {
  const afterEnd = (end: Date | null, what: string): Access => {
    if (!end) return { level: "read_only", message: `Your ${what} has ended. Subscribe to continue.`, until: null };
    const blockAt = addDays(end, cfg.readOnlyDays);
    return now < blockAt
      ? { level: "read_only", message: `Your ${what} ended on ${fmt(end)}. Your data is safe and read-only until ${fmt(blockAt)}. Subscribe to restore full access.`, until: blockAt }
      : { level: "blocked", message: `Your ${what} ended on ${fmt(end)}. Subscribe to restore access. Your data is retained.`, until: null };
  };

  switch (s.status) {
    case "trial": {
      if (!s.trialEndsAt) return { level: "full", message: null, until: null };
      if (now >= s.trialEndsAt) return afterEnd(s.trialEndsAt, "trial");
      const days = Math.ceil((s.trialEndsAt.getTime() - now.getTime()) / 86_400_000);
      return days <= 3
        ? { level: "warning", message: `Your trial ends in ${days} day${days === 1 ? "" : "s"} (${fmt(s.trialEndsAt)}).`, until: s.trialEndsAt }
        : { level: "full", message: null, until: s.trialEndsAt };
    }
    case "active":
      return { level: "full", message: null, until: s.currentPeriodEnd };
    case "past_due": {
      const since = s.pastDueSince ?? now;
      const graceEnds = addDays(since, cfg.graceDays);
      return now < graceEnds
        ? { level: "warning", message: `Your last payment failed. Please pay by ${fmt(graceEnds)} to avoid restrictions.`, until: graceEnds }
        : { level: "read_only", message: "Your payment is overdue. Access is read-only until the invoice is paid.", until: null };
    }
    case "cancelled": {
      if (s.currentPeriodEnd && now < s.currentPeriodEnd) {
        return { level: "warning", message: `Your subscription is cancelled. You keep access until ${fmt(s.currentPeriodEnd)}.`, until: s.currentPeriodEnd };
      }
      return afterEnd(s.currentPeriodEnd, "subscription");
    }
    case "suspended":
      return { level: "blocked", message: "This account is suspended. Contact support or settle any outstanding invoice.", until: null };
    case "expired":
      return afterEnd(s.currentPeriodEnd ?? s.trialEndsAt, s.currentPeriodEnd ? "subscription" : "trial");
  }
}

export const allowsChanges = (a: Access): boolean => a.level === "full" || a.level === "warning";
