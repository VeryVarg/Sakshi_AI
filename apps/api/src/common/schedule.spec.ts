import { describe, expect, it } from 'vitest';
import { upcomingCallInstant } from './schedule.js';

// 2026-12-01 is a Tuesday (weekday 2).
const ist = (dayKey: string, hhmm: string) => new Date(`${dayKey}T${hhmm}:00.000+05:30`);
const WEEKDAYS = [1, 2, 3, 4, 5];

describe('upcomingCallInstant (schedules.nextCallAt)', () => {
  it('is today when the call time is still ahead', () => {
    expect(upcomingCallInstant({ activeDays: WEEKDAYS, callTime: '09:30', notBefore: ist('2026-12-01', '08:00') })).toEqual(ist('2026-12-01', '09:30'));
  });

  it('moves to the next active day once today is past or already dispatched', () => {
    expect(upcomingCallInstant({ activeDays: WEEKDAYS, callTime: '09:30', notBefore: ist('2026-12-01', '09:31') })).toEqual(ist('2026-12-02', '09:30'));
    expect(
      upcomingCallInstant({ activeDays: WEEKDAYS, callTime: '09:30', notBefore: ist('2026-12-01', '08:00'), skipDayKey: '2026-12-01' }),
    ).toEqual(ist('2026-12-02', '09:30'));
  });

  it('skips non-active days (Friday evening → Monday)', () => {
    expect(upcomingCallInstant({ activeDays: WEEKDAYS, callTime: '07:00', notBefore: ist('2026-12-04', '20:00') })).toEqual(ist('2026-12-07', '07:00'));
  });

  it('is null with no active days', () => {
    expect(upcomingCallInstant({ activeDays: [], callTime: '07:00', notBefore: ist('2026-12-01', '06:00') })).toBeNull();
  });
});
