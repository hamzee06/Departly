/** Calendar-aware period arithmetic in UTC. Jan 31 + 1 month = Feb 28/29 (day is clamped, never rolled into March). */
export function addMonths(d: Date, months: number): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const targetYear = y + Math.floor(m / 12);
  const targetMonth = ((m % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return new Date(Date.UTC(
    targetYear, targetMonth, Math.min(d.getUTCDate(), lastDay),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds(),
  ));
}

export type Interval = "month" | "year";

export function addInterval(d: Date, interval: Interval): Date {
  return addMonths(d, interval === "year" ? 12 : 1);
}

export const addDays = (d: Date, days: number): Date => new Date(d.getTime() + days * 86_400_000);
