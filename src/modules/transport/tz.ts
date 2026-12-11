// Small, dependency-free time-zone helpers (Intl only). Transport providers speak LOCAL time; we store UTC.

export interface LocalParts {
  year: number; month: number; day: number; hour: number; minute: number; weekday: number; // weekday: 1=Mon .. 7=Sun
}

export function utcToLocal(d: Date, timeZone: string): LocalParts {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short",
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  const wd = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday!) + 1;
  return { year: +p.year!, month: +p.month!, day: +p.day!, hour: +p.hour!, minute: +p.minute!, weekday: wd };
}

/** Offset (ms) of `timeZone` from UTC at instant `d`. */
function offsetMs(d: Date, timeZone: string): number {
  const l = utcToLocal(d, timeZone);
  return Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute) - Math.floor(d.getTime() / 60_000) * 60_000;
}

/** Wall-clock time in `timeZone` -> absolute instant. Handles DST (a nonexistent hour resolves forward). */
export function localToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let t = guess - offsetMs(new Date(guess), timeZone);
  t = guess - offsetMs(new Date(t), timeZone); // second pass settles across a DST boundary
  return new Date(t);
}

/** Parses "2026-12-10T08:23:00" (no zone) as local time in `timeZone`. */
export function parseLocalIso(iso: string, timeZone: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!m) throw new Error(`Bad local time: ${iso}`);
  return localToUtc(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, timeZone);
}

export const isValidTimeZone = (tz: string): boolean => {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: tz }); return true; } catch { return false; }
};

/** Local calendar date key "YYYY-MM-DD" in `timeZone`. */
export function localDateKey(d: Date, timeZone: string): string {
  const l = utcToLocal(d, timeZone);
  return `${l.year}-${String(l.month).padStart(2, "0")}-${String(l.day).padStart(2, "0")}`;
}

/** "HH:MM[:SS]" (from a Postgres time column) applied to the local calendar day of `ref` -> absolute instant. */
export function timeOnLocalDay(ref: Date, hhmm: string, timeZone: string): Date {
  const l = utcToLocal(ref, timeZone);
  const [h, m] = hhmm.split(":").map(Number);
  return localToUtc(l.year, l.month, l.day, h!, m!, timeZone);
}

export const formatLocalTime = (d: Date, timeZone: string): string =>
  new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
