/**
 * Time helpers. Every rider in the pilot is in India, so wall-clock maths is
 * done in Asia/Kolkata (UTC+05:30, no DST). Times of day are stored as
 * "HH:mm" strings and as minute-of-day integers for range queries.
 */

export const IST_TIME_ZONE = 'Asia/Kolkata';
const IST_OFFSET_MINUTES = 330;

export interface LocalNow {
  /** YYYY-MM-DD in IST, used as the idempotency key for daily calls. */
  dayKey: string;
  /** 0 = Sunday ... 6 = Saturday. */
  weekday: number;
  /** Minutes since IST midnight. */
  minuteOfDay: number;
}

export function istNow(date: Date = new Date()): LocalNow {
  const shifted = new Date(date.getTime() + IST_OFFSET_MINUTES * 60_000);
  return {
    dayKey: shifted.toISOString().slice(0, 10),
    weekday: shifted.getUTCDay(),
    minuteOfDay: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isHhMm(value: unknown): value is string {
  return typeof value === 'string' && HHMM.test(value);
}

export function toMinuteOfDay(hhmm: string): number {
  const match = HHMM.exec(hhmm);
  if (!match) throw new RangeError(`Invalid HH:mm time: ${hhmm}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

export function fromMinuteOfDay(minutes: number): string {
  const wrapped = ((minutes % 1440) + 1440) % 1440;
  const h = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function addMinutes(hhmm: string, delta: number): string {
  return fromMinuteOfDay(toMinuteOfDay(hhmm) + delta);
}

/** Adds whole days to a YYYY-MM-DD key. */
export function shiftDayKey(dayKey: string, days: number): string {
  const d = new Date(`${dayKey}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function weekdayOf(dayKey: string): number {
  return new Date(`${dayKey}T00:00:00.000Z`).getUTCDay();
}

/** Converts an IST wall-clock day + HH:mm to an absolute instant. */
export function istInstant(dayKey: string, hhmm: string): Date {
  const utcMs =
    Date.parse(`${dayKey}T00:00:00.000Z`) +
    (toMinuteOfDay(hhmm) - IST_OFFSET_MINUTES) * 60_000;
  return new Date(utcMs);
}

/** Whole days between two YYYY-MM-DD keys (b - a). */
export function daysBetween(a: string, b: string): number {
  return Math.round(
    (Date.parse(`${b}T00:00:00.000Z`) - Date.parse(`${a}T00:00:00.000Z`)) /
      86_400_000,
  );
}
