import { addMinutes, toMinuteOfDay } from '../common/time.js';
import type { Forecast, HourlyPoint } from '../weather/forecast.types.js';
import { ADVICE_CONFIG, type AdviceConfig } from './advice.config.js';

/**
 * PRD §5 "Rules decide, language phrases": this module is the only place
 * that decides what a rider should wear or carry. It is a pure function of
 * the forecast and the rider's times, so every advice line is reproducible
 * from the logged inputs and unit-testable.
 */

export type RainIntensity = 'light' | 'moderate' | 'heavy';

export interface RainWindow {
  /** Hour the rain starts, 0-23. */
  startHour: number;
  /** Hour the rain ends (exclusive), 1-24. */
  endHour: number;
  intensity: RainIntensity;
  maxMmPerHour: number;
  maxProbabilityPct: number | null;
}

export type AdviceKind =
  | 'clear'
  | 'rain_ride_out'
  | 'rain_return'
  | 'rain_both'
  | 'rain_day_unknown_time'
  | 'no_data';

export interface Advice {
  kind: AdviceKind;
  carryRaincoat: boolean;
  wearJacket: 'none' | 'jacket' | 'warm_jacket';
  suggestSandals: boolean;
  /** Feels-like temperature at leaving time, rounded. */
  temperatureC: number | null;
  rideOutRain: RainWindow | null;
  returnRain: RainWindow | null;
  /** True when the return window came from the rider's own return time. */
  usesRiderReturnTime: boolean;
  /** Advice is non-trivial, so the next day's call asks for feedback (PRD §8). */
  isNonTrivial: boolean;
}

export interface AdviceInput {
  forecast: Forecast;
  dayKey: string;
  leavingTime: string;
  returnTime?: string | null;
  config?: AdviceConfig;
}

function hourOf(point: HourlyPoint): number {
  return Number(point.time.slice(11, 13));
}

function isWet(point: HourlyPoint, cfg: AdviceConfig): boolean {
  return (
    point.precipitationMm >= cfg.rainMmPerHour ||
    (point.precipitationProbability ?? 0) >= cfg.rainProbabilityPct
  );
}

function intensityOf(mm: number, cfg: AdviceConfig): RainIntensity {
  if (mm >= cfg.heavyMinMmPerHour) return 'heavy';
  if (mm >= cfg.lightMaxMmPerHour) return 'moderate';
  return 'light';
}

/**
 * Open-Meteo valid times: rain amount and rain probability are for the
 * PRECEDING hour (the 09:00 value is 08:00-09:00); temperatures are instant.
 */
/** Hours whose rain period (label − 1 h → label) overlaps [startMin, endMin). */
function rainHoursInWindow(points: HourlyPoint[], startMin: number, endMin: number): HourlyPoint[] {
  return points.filter((p) => {
    const end = hourOf(p) * 60;
    return end > startMin && end - 60 < endMin;
  });
}

/** Hours whose instant falls in [startMin, endMin]. */
function instantHoursInWindow(points: HourlyPoint[], startMin: number, endMin: number): HourlyPoint[] {
  return points.filter((p) => {
    const at = hourOf(p) * 60;
    return at >= startMin && at <= endMin;
  });
}

export function rainWindow(points: HourlyPoint[], cfg: AdviceConfig = ADVICE_CONFIG): RainWindow | null {
  const wet = points.filter((p) => isWet(p, cfg));
  if (wet.length === 0) return null;
  const maxMm = Math.max(...wet.map((p) => p.precipitationMm));
  const probs = wet.map((p) => p.precipitationProbability).filter((v): v is number => v !== null);
  return {
    // Each wet value covers the hour before its label.
    startHour: Math.max(0, Math.min(...wet.map(hourOf)) - 1),
    endHour: Math.max(...wet.map(hourOf)),
    intensity: intensityOf(maxMm, cfg),
    maxMmPerHour: Math.round(maxMm * 10) / 10,
    maxProbabilityPct: probs.length ? Math.max(...probs) : null,
  };
}

export function decideAdvice(input: AdviceInput): Advice {
  const cfg = input.config ?? ADVICE_CONFIG;
  const { forecast, dayKey, leavingTime } = input;
  const base: Advice = {
    kind: 'no_data',
    carryRaincoat: false,
    wearJacket: 'none',
    suggestSandals: false,
    temperatureC: null,
    rideOutRain: null,
    returnRain: null,
    usesRiderReturnTime: false,
    isNonTrivial: false,
  };

  const today = forecast.hourly.filter((p) => p.time.startsWith(dayKey));

  if (forecast.resolution === 'daily' || today.length === 0) {
    const day = forecast.daily.find((d) => d.date === dayKey);
    if (!day) return base;
    const cold = day.minTemperatureC !== null && day.minTemperatureC <= cfg.jacketAtOrBelowC;
    return {
      ...base,
      kind: day.rainLikely ? 'rain_day_unknown_time' : 'clear',
      carryRaincoat: day.rainLikely,
      wearJacket: cold ? (day.minTemperatureC! <= cfg.warmJacketAtOrBelowC ? 'warm_jacket' : 'jacket') : 'none',
      temperatureC: day.minTemperatureC === null ? null : Math.round(day.minTemperatureC),
      isNonTrivial: day.rainLikely || cold,
    };
  }

  const leaveMin = toMinuteOfDay(leavingTime);
  const [outStart, outEnd] = [leaveMin + cfg.rideOutStartOffsetMin, leaveMin + cfg.rideOutEndOffsetMin];
  const rideOut = rainHoursInWindow(today, outStart, outEnd);

  const usesRiderReturnTime = Boolean(input.returnTime);
  // The default evening return window only fits riders who leave earlier in the day. For an
  // afternoon/night departure (ride out still going at 5 pm) it would sit before they leave, so
  // there is no return window unless the rider told us their return time.
  const defaultReturnFits = leaveMin + cfg.rideOutEndOffsetMin <= toMinuteOfDay(cfg.eveningWindow.start);
  const [retStart, retEnd] = input.returnTime
    ? [
        toMinuteOfDay(addMinutes(input.returnTime, -cfg.returnWindowBeforeMin)),
        toMinuteOfDay(input.returnTime) + cfg.returnWindowAfterMin,
      ]
    : defaultReturnFits
      ? [toMinuteOfDay(cfg.eveningWindow.start), toMinuteOfDay(cfg.eveningWindow.end)]
      : [0, 0];
  const ret = rainHoursInWindow(today, retStart, retEnd);

  const rideOutRain = rainWindow(rideOut, cfg);
  const returnRain = rainWindow(ret, cfg);

  // Temperatures are instant: the nearest hour to leaving, and the coldest moment of either ride.
  const leavingPoint =
    today.find((p) => hourOf(p) === Math.min(23, Math.floor((leaveMin + 30) / 60))) ?? rideOut[0] ?? today[0];
  const felt = [...instantHoursInWindow(today, outStart, outEnd), ...instantHoursInWindow(today, retStart, retEnd)];
  const coldest = Math.min(...(felt.length ? felt : [leavingPoint]).map((p) => p.apparentTemperatureC));
  const wearJacket =
    coldest <= cfg.warmJacketAtOrBelowC ? 'warm_jacket' : coldest <= cfg.jacketAtOrBelowC ? 'jacket' : 'none';

  const kind: AdviceKind =
    rideOutRain && returnRain ? 'rain_both' : rideOutRain ? 'rain_ride_out' : returnRain ? 'rain_return' : 'clear';

  return {
    kind,
    carryRaincoat: kind !== 'clear',
    wearJacket,
    suggestSandals: rideOutRain !== null,
    temperatureC: Math.round(leavingPoint.apparentTemperatureC),
    rideOutRain,
    returnRain,
    usesRiderReturnTime,
    isNonTrivial: kind !== 'clear' || wearJacket !== 'none',
  };
}

/**
 * What it probably feels like outside right now, for call 1 step 3
 * ("Waha toh abhi ___ ho rahi hogi na"): a felt word, not the raw number.
 */
export type FeltCondition = 'baarish' | 'dhoop' | 'garmi' | 'thand' | 'badal' | 'mausam_accha';

export function feltCondition(forecast: Forecast): FeltCondition | null {
  const c = forecast.current;
  if (!c) return null;
  const code = c.weatherCode ?? 0;
  // WMO codes: 51-67 drizzle/rain, 80-82 showers, 95-99 thunderstorm.
  if (c.precipitationMm > 0 || (code >= 51 && code <= 67) || (code >= 80 && code <= 99)) return 'baarish';
  if (c.temperatureC >= 33) return 'garmi';
  if (c.temperatureC <= 15) return 'thand';
  if (code >= 2 && code <= 48) return 'badal';
  if (c.isDay) return 'dhoop';
  return 'mausam_accha';
}
