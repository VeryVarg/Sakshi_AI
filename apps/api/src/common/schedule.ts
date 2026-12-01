import { istInstant, istNow, shiftDayKey, weekdayOf } from './time.js';

/**
 * The single definition of "the rider's next call". The close line ("aaj
 * raat 10:40" / "kal subah 8 baje") and the dispatcher both use it, so what
 * Sakshi promises is what happens.
 *
 * The schedule starts today whenever today's call time is still at least
 * SAME_DAY_LEAD_MINUTES away: enough for the set-up call to say bye and hang
 * up before the first daily call rings. Opting in at 22:35 for 22:40 starts
 * today; at 07:05 for 07:06 (or 07:00) it starts tomorrow.
 */
export const SAME_DAY_LEAD_MINUTES = 2;

export function nextCallOffset(activeDays: number[], callTime: string, now: Date): { daysAhead: number; weekday: number } {
  const local = istNow(now);
  const todayAt = istInstant(local.dayKey, callTime).getTime();
  for (let d = 0; d <= 7; d++) {
    const weekday = (local.weekday + d) % 7;
    if (!activeDays.includes(weekday)) continue;
    if (d === 0 && todayAt - now.getTime() < SAME_DAY_LEAD_MINUTES * 60_000) continue;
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
