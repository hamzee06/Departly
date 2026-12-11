// Pure money maths. All amounts are integers in MINOR units (pence/cents). No floats are ever stored.

export interface LineItem {
  description: string;
  quantity: number;
  unitAmountMinor: number;
  amountMinor: number;
}

export function subscriptionLine(planName: string, interval: "month" | "year", licences: number, unitAmountMinor: number): LineItem {
  return {
    description: `${planName} plan — ${licences} licence${licences === 1 ? "" : "s"} × 1 ${interval}`,
    quantity: licences,
    unitAmountMinor,
    amountMinor: licences * unitAmountMinor,
  };
}

/**
 * Fraction of the current period still remaining at `now`, clamped to [0,1].
 * Computed from timestamps (not day counts) so it is exact and monotonic.
 */
export function remainingFraction(periodStart: Date, periodEnd: Date, now: Date): number {
  const total = periodEnd.getTime() - periodStart.getTime();
  if (total <= 0) return 0;
  return Math.min(Math.max((periodEnd.getTime() - now.getTime()) / total, 0), 1);
}

/** Prorates a per-period amount for the remaining part of the period. Rounds half up to a whole minor unit. */
export function prorate(amountPerPeriodMinor: number, periodStart: Date, periodEnd: Date, now: Date): number {
  return Math.round(amountPerPeriodMinor * remainingFraction(periodStart, periodEnd, now));
}

export function sumLines(lines: LineItem[]): number {
  return lines.reduce((t, l) => t + l.amountMinor, 0);
}

export function formatMoney(minor: number, currency: string, locale = "en-GB"): string {
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(minor / 100);
}
