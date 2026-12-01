import { istInstant, istNow, shiftDayKey, toMinuteOfDay, weekdayOf } from './time.js';

/**
 * The single definition of "the rider's next call". The close line ("kal
 * subah 8 baje") and the dispatcher both use it, so what Sakshi promises is
 * what happens: a schedule set at 07:05 for 07:00 or 07:08 starts tomorrow.
 */
export const SAME_DAY_LEAD_MINUTES = 5;

export function nextCallOffset(activeDays: number[], callTime: string, now: Date): { daysAhead: number; weekday: number } {
  const local = istNow(now);
  const callMin = toMinuteOfDay(callTime);
  for (let d = 0; d <= 7; d++) {
    const weekday = (local.weekday + d) % 7;
    if (!activeDays.includes(weekday)) continue;
    if (d === 0 && callMin <= local.minuteOfDay + SAME_DAY_LEAD_MINUTES) continue;
    return { daysAhead: d, weekday };
  }
  return { daysAhead: 1, weekday: (local.weekday + 1) % 7 };
}

/** Earliest instant the dispatcher may call after a schedule change. */
export function firstCallInstant(activeDays: number[], callTime: string, now: Date): Date {
  const { daysAhead } = nextCallOffset(activeDays, callTime, now);
  return new Date(istInstant(shiftDayKey(istNow(now).dayKey, daysAhead), callTime).getTime() - 60_000);
}

/**
 * The exact instant of the rider's next call (IST wall clock → UTC): the
 * first `callTime` on an active day that is at or after `notBefore` and not
 * on `skipDayKey` (a day already dispatched). Null when no weekday is set.
 * This is what the `schedules` collection stores as `nextCallAt`.
 */
export function upcomingCallInstant(opts: {
  activeDays: number[];
  callTime: string;
  notBefore: Date;
  skipDayKey?: string | null;
}): Date | null {
  if (!opts.activeDays.length) return null;
  const startDay = istNow(opts.notBefore).dayKey;
  for (let d = 0; d <= 8; d++) {
    const dayKey = shiftDayKey(startDay, d);
    if (dayKey === opts.skipDayKey || !opts.activeDays.includes(weekdayOf(dayKey))) continue;
    const at = istInstant(dayKey, opts.callTime);
    if (at >= opts.notBefore) return at;
  }
  return null;
}
