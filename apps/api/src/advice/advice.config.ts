/**
 * Advice thresholds. These are starting numbers for the 30-rider pilot, kept
 * in one place so the day-2 feedback review (H4) can tune them without
 * touching logic.
 *
 * "Lean cautious" (PRD §5): an hour counts as wet at a moderate probability,
 * but a trace of rain with low probability does not, or riders learn to
 * ignore the warning.
 */
export const ADVICE_CONFIG = {
  /** An hour is wet at or above this precipitation probability (%). */
  rainProbabilityPct: 40,
  /** ...or at or above this many mm of rain in the hour. */
  rainMmPerHour: 0.2,
  /** Hourly intensity bands (mm/h), per common meteorological practice. */
  lightMaxMmPerHour: 2.5,
  heavyMinMmPerHour: 7.6,
  /** Ride-out window: from this many minutes before leaving... */
  rideOutStartOffsetMin: -30,
  /** ...to this many minutes after leaving. */
  rideOutEndOffsetMin: 120,
  /** Default return window when the rider has not volunteered a time (PRD: 5 to 9 pm). */
  eveningWindow: { start: '17:00', end: '21:00' },
  /** Window around a volunteered return time. */
  returnWindowBeforeMin: 60,
  returnWindowAfterMin: 90,
  /** Feels-like temperature at or below which a jacket is advised (°C). */
  jacketAtOrBelowC: 16,
  /** ...and a warm jacket. */
  warmJacketAtOrBelowC: 10,
} as const;

export type AdviceConfig = typeof ADVICE_CONFIG;
