import { istInstant, istNow, shiftDayKey, toMinuteOfDay } from './time.js';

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
