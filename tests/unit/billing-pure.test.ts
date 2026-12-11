import { describe, expect, it } from "vitest";
import { accessFor, allowsChanges, type AccessInput } from "../../src/modules/billing/access";
import { addDays, addInterval, addMonths } from "../../src/modules/billing/dates";
import { formatMoney, prorate, remainingFraction, subscriptionLine, sumLines } from "../../src/modules/billing/pricing";

const d = (s: string) => new Date(s);

describe("dates", () => {
  it("clamps month-end instead of rolling over", () => {
    expect(addMonths(d("2026-01-31T10:00:00Z"), 1).toISOString()).toBe("2026-02-28T10:00:00.000Z");
    expect(addMonths(d("2028-01-31T00:00:00Z"), 1).toISOString()).toBe("2028-02-29T00:00:00.000Z"); // leap year
    expect(addMonths(d("2026-03-31T00:00:00Z"), 1).toISOString()).toBe("2026-04-30T00:00:00.000Z");
  });
  it("crosses year boundaries and handles year intervals", () => {
    expect(addMonths(d("2026-12-15T00:00:00Z"), 1).toISOString()).toBe("2027-01-15T00:00:00.000Z");
    expect(addInterval(d("2026-02-28T00:00:00Z"), "year").toISOString()).toBe("2027-02-28T00:00:00.000Z");
    expect(addInterval(d("2028-02-29T00:00:00Z"), "year").toISOString()).toBe("2029-02-28T00:00:00.000Z");
    expect(addMonths(d("2026-01-15T00:00:00Z"), -2).toISOString()).toBe("2025-11-15T00:00:00.000Z");
  });
  it("adds days exactly", () => {
    expect(addDays(d("2026-01-01T00:00:00Z"), 7).toISOString()).toBe("2026-01-08T00:00:00.000Z");
  });
});

describe("pricing", () => {
  it("line totals are integers: licences x unit price", () => {
    const l = subscriptionLine("Business", "month", 25, 499);
    expect(l).toMatchObject({ quantity: 25, unitAmountMinor: 499, amountMinor: 12_475 });
    expect(sumLines([l, subscriptionLine("Starter", "year", 1, 100)])).toBe(12_575);
  });
  it("remaining fraction is clamped and exact", () => {
    const s = d("2026-01-01T00:00:00Z"), e = d("2026-01-31T00:00:00Z");
    expect(remainingFraction(s, e, d("2025-12-01T00:00:00Z"))).toBe(1);
    expect(remainingFraction(s, e, d("2026-01-16T00:00:00Z"))).toBe(0.5);
    expect(remainingFraction(s, e, d("2026-03-01T00:00:00Z"))).toBe(0);
    expect(remainingFraction(e, s, d("2026-01-10T00:00:00Z"))).toBe(0); // inverted period is safe
  });
  it("prorates half-way to half the amount, rounding to a whole minor unit", () => {
    const s = d("2026-01-01T00:00:00Z"), e = d("2026-01-31T00:00:00Z");
    expect(prorate(10_000, s, e, d("2026-01-16T00:00:00Z"))).toBe(5_000);
    expect(prorate(999, s, e, d("2026-01-16T00:00:00Z"))).toBe(500); // 499.5 rounds half up
    expect(prorate(10_000, s, e, e)).toBe(0);
    expect(prorate(10_000, s, e, s)).toBe(10_000);
  });
  it("formats currency", () => {
    expect(formatMoney(12_475, "GBP")).toBe("£124.75");
  });
});

describe("accessFor: state x time matrix", () => {
  const now = d("2026-06-15T12:00:00Z");
  const base: AccessInput = { status: "active", trialEndsAt: null, currentPeriodEnd: d("2026-07-01T00:00:00Z"), pastDueSince: null };
  const lvl = (o: Partial<AccessInput>, at = now) => accessFor({ ...base, ...o }, at).level;

  it("trial: full, warning in the last 3 days, then read-only, then blocked", () => {
    const t = (days: number) => ({ status: "trial" as const, trialEndsAt: addDays(now, days), currentPeriodEnd: null });
    expect(lvl(t(14))).toBe("full");
    expect(lvl(t(3))).toBe("warning");
    expect(lvl(t(1))).toBe("warning");
    expect(lvl(t(-1))).toBe("read_only");
    expect(lvl(t(-29))).toBe("read_only");
    expect(lvl(t(-31))).toBe("blocked");
  });
  it("active is full", () => expect(lvl({})).toBe("full"));
  it("past_due: warning inside the grace period, read-only after", () => {
    expect(lvl({ status: "past_due", pastDueSince: addDays(now, -3) })).toBe("warning");
    expect(lvl({ status: "past_due", pastDueSince: addDays(now, -7) })).toBe("read_only");
    expect(lvl({ status: "past_due", pastDueSince: addDays(now, -20) })).toBe("read_only");
    expect(lvl({ status: "past_due", pastDueSince: null })).toBe("warning");
  });
  it("cancelled: access (with notice) until the paid period ends, then read-only, then blocked", () => {
    expect(lvl({ status: "cancelled" })).toBe("warning");
    expect(lvl({ status: "cancelled" }, d("2026-07-02T00:00:00Z"))).toBe("read_only");
    expect(lvl({ status: "cancelled" }, d("2026-09-01T00:00:00Z"))).toBe("blocked");
  });
  it("suspended is always blocked", () => {
    expect(lvl({ status: "suspended" })).toBe("blocked");
    expect(lvl({ status: "suspended", currentPeriodEnd: addDays(now, 300) })).toBe("blocked");
  });
  it("expired: read-only grace then blocked; without any end date it is read-only", () => {
    expect(lvl({ status: "expired", currentPeriodEnd: addDays(now, -5) })).toBe("read_only");
    expect(lvl({ status: "expired", currentPeriodEnd: addDays(now, -45) })).toBe("blocked");
    expect(lvl({ status: "expired", currentPeriodEnd: null, trialEndsAt: null })).toBe("read_only");
  });
  it("only full/warning allow changes; messages are present when restricted", () => {
    expect(allowsChanges(accessFor(base, now))).toBe(true);
    const ro = accessFor({ ...base, status: "expired", currentPeriodEnd: addDays(now, -5) }, now);
    expect(allowsChanges(ro)).toBe(false);
    expect(ro.message).toMatch(/read-only/);
    expect(accessFor({ ...base, status: "suspended" }, now).message).toMatch(/suspended/);
  });
});
