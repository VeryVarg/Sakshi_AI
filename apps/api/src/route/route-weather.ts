import type { RainWindow } from '../advice/advice.engine.js';
import { fromMinuteOfDay, shiftDayKey, toMinuteOfDay } from '../common/time.js';
import { rainWord, span, type Language } from '../script/daily-script.js';
import { speakTime } from '../script/lines.js';
import { ISSUES, ROUTE_CONFIG, type Issue, type RouteConfig } from './route.config.js';
import type { PointReport, PointWeather, Segment } from './route.types.js';

/**
 * Pure route-weather rules (v1): which forecast hour each route point uses,
 * which points are harsh, how neighbouring harsh points merge into spoken
 * segments, and the words Sakshi says. No I/O, so every decision is
 * reproducible from the logged inputs.
 */

/**
 * IST day the rider leaves on. The daily call is at (leaving − 30 min), so a
 * 23:50 call for a 00:20 departure leaves on the next day.
 */
export function departureDayKey(callDayKey: string, callTime: string | null, leavingTime: string): string {
  return callTime && toMinuteOfDay(leavingTime) < toMinuteOfDay(callTime) ? shiftDayKey(callDayKey, 1) : callDayKey;
}

const hourLabel = (departureDay: string, hoursFromMidnight: number) => {
  const day = shiftDayKey(departureDay, Math.floor(hoursFromMidnight / 24));
  const hour = ((hoursFromMidnight % 24) + 24) % 24;
  return `${day}T${String(hour).padStart(2, '0')}:00`;
};

/**
 * departure + offset → the forecast hours to read, crossing midnight into the next day.
 * - hourKey: for instant fields; 'nearest' rounds :30 and later up (08:30 → 09:00).
 * - periodKey: for preceding-hour fields; the hour the rider rides through, labelled by
 *   its end (08:10 → 09:00, 08:00 → 09:00, 23:40 → next day 00:00).
 */
export function forecastHourFor(
  departureDay: string,
  leavingTime: string,
  offsetMin: number,
  cfg: Pick<RouteConfig, 'hourRounding'> = ROUTE_CONFIG,
): { hourKey: string; periodKey: string; arrivalTime: string } {
  const total = toMinuteOfDay(leavingTime) + Math.round(offsetMin);
  const roundedHours = cfg.hourRounding === 'nearest' ? Math.floor((total + 30) / 60) : Math.floor(total / 60);
  return {
    hourKey: hourLabel(departureDay, roundedHours),
    periodKey: hourLabel(departureDay, Math.floor(total / 60) + 1),
    arrivalTime: fromMinuteOfDay(total),
  };
}

/** Instant fields from the instant hour, preceding-hour fields from the period hour (Open-Meteo valid times). */
export function combineHours(instant: PointWeather | null, period: PointWeather | null): PointWeather | null {
  if (!instant && !period) return null;
  return {
    temperatureC: instant?.temperatureC ?? null,
    apparentTemperatureC: instant?.apparentTemperatureC ?? null,
    visibilityM: instant?.visibilityM ?? null,
    precipitationProbability: period?.precipitationProbability ?? null,
    precipitationMm: period?.precipitationMm ?? null,
    windGustsKmh: period?.windGustsKmh ?? null,
    uvIndex: period?.uvIndex ?? null,
    weatherCode: period?.weatherCode ?? null,
  };
}

/** Harsh conditions at one point. A thunderstorm replaces plain rain. */
export function harshIssues(w: PointWeather | null, cfg: RouteConfig = ROUTE_CONFIG): Issue[] {
  if (!w) return [];
  const h = cfg.harsh;
  const issues: Issue[] = [];
  const code = w.weatherCode;
  if (code !== null && code >= h.thunderstormMinCode && code <= h.thunderstormMaxCode) issues.push('storm');
  else if ((w.precipitationProbability ?? 0) >= h.rainProbabilityPct || (w.precipitationMm ?? 0) >= h.rainMmPerHour) issues.push('rain');
  if (w.visibilityM !== null && w.visibilityM < h.visibilityBelowM) issues.push('fog');
  if (w.apparentTemperatureC !== null && w.apparentTemperatureC <= h.coldFeelsLikeAtOrBelowC) issues.push('cold');
  if (w.apparentTemperatureC !== null && w.apparentTemperatureC >= h.heatFeelsLikeAtOrAboveC) issues.push('heat');
  if (w.windGustsKmh !== null && w.windGustsKmh >= h.windGustKmhAtOrAbove) issues.push('wind');
  if (w.uvIndex !== null && w.uvIndex >= h.uvIndexAtOrAbove) issues.push('uv');
  return issues;
}

/** Consecutive route points with the same issue become one segment ("Silk Board से Marathahalli के बीच"). */
export function mergeSegments(reports: PointReport[]): Segment[] {
  const ordered = [...reports].sort((a, b) => a.index - b.index);
  const segments: Segment[] = [];
  for (const issue of ISSUES) {
    let open: Segment | null = null;
    let prevIndex = -2;
    for (const r of ordered) {
      if (r.issues.includes(issue) && open && r.index === prevIndex + 1) {
        open.toIndex = r.index;
        open.toLocality = r.point.locality;
        open.toTime = r.arrivalTime;
      } else if (r.issues.includes(issue)) {
        open = {
          issue,
          fromIndex: r.index,
          toIndex: r.index,
          fromLocality: r.point.locality,
          toLocality: r.point.locality,
          fromTime: r.arrivalTime,
          toTime: r.arrivalTime,
        };
        segments.push(open);
      } else {
        open = null;
      }
      if (r.issues.includes(issue)) prevIndex = r.index;
    }
  }
  return segments.sort((a, b) => a.fromIndex - b.fromIndex || ISSUES.indexOf(a.issue) - ISSUES.indexOf(b.issue));
}

/** The segments that are spoken: most severe first, then back in route order. */
export function spokenSegments(segments: Segment[], max: number = ROUTE_CONFIG.maxSegmentsSpoken): Segment[] {
  return [...segments]
    .sort((a, b) => ISSUES.indexOf(a.issue) - ISSUES.indexOf(b.issue) || a.fromIndex - b.fromIndex)
    .slice(0, max)
    .sort((a, b) => a.fromIndex - b.fromIndex || ISSUES.indexOf(a.issue) - ISSUES.indexOf(b.issue));
}

// ------------------------------------------------------------------ words

const CONDITION: Record<Issue, [string, string]> = {
  storm: ['तेज़ बारिश और बिजली हो सकती है', 'there may be a thunderstorm'],
  rain: ['बारिश हो सकती है', 'it may rain'],
  fog: ['धुंध रहेगी, दिखाई कम देगा', 'visibility will be low'],
  cold: ['काफ़ी ठंड रहेगी', 'it will be quite cold'],
  heat: ['बहुत गर्मी रहेगी', 'it will be very hot'],
  wind: ['तेज़ हवा चलेगी', 'there will be strong wind'],
  uv: ['धूप बहुत तेज़ रहेगी', 'the sun will be very strong'],
};

/** What to carry or do for each issue (rain and storm share one line). */
const REQUIREMENT: Record<Issue, [string, string]> = {
  storm: ['Raincoat और bag का rain cover साथ रखिए, और संभल के चलाइए।', 'Carry a raincoat and a rain cover for your bag, and ride carefully.'],
  rain: ['Raincoat और bag का rain cover साथ रखिए।', 'Carry a raincoat and a rain cover for your bag.'],
  fog: ['धीरे चलाइए और headlight on रखिए।', 'Ride slowly and keep your headlight on.'],
  cold: ['Jacket और gloves पहन लीजिए।', 'Wear a jacket and gloves.'],
  heat: ['पानी की bottle और sunglasses साथ रखिए।', 'Carry water and sunglasses.'],
  wind: ['संभल के चलाइए।', 'Ride carefully.'],
  uv: ['Sunglasses और sunscreen लगा लीजिए।', 'Wear sunglasses and sunscreen.'],
};

const pickL = (l: Language, [hi, en]: [string, string]) => (l === 'hinglish' ? hi : en);

/** Arrival time rounded to 15 minutes, spoken: "साढ़े आठ बजे" / "8:30 a.m.". */
function aroundTime(hhmm: string, l: Language): string {
  const rounded = fromMinuteOfDay(Math.round(toMinuteOfDay(hhmm) / 15) * 15);
  return speakTime(rounded, l);
}

function place(s: Segment, l: Language): string {
  const from = s.fromLocality;
  const to = s.toLocality;
  if (!from && !to) return l === 'hinglish' ? 'रास्ते में' : 'on the way';
  if (!from || !to || from === to) return l === 'hinglish' ? `${from ?? to} के पास` : `near ${from ?? to}`;
  return l === 'hinglish' ? `${from} से ${to} के बीच` : `between ${from} and ${to}`;
}

export function segmentLine(s: Segment, l: Language): string {
  const when = aroundTime(s.fromTime, l);
  return l === 'hinglish'
    ? `${place(s, l)}, करीब ${when}, ${CONDITION[s.issue][0]}।`
    : `${cap(place(s, l))}, around ${when}, ${CONDITION[s.issue][1]}.`;
}

/**
 * The daily call body for a rider with a fixed route: only harsh segments
 * and what to carry, then the return-ride rain line (unchanged logic from
 * the advice engine). No harsh point and no return rain: one short line.
 */
export function composeRouteBody(segments: Segment[], l: Language, returnRain: RainWindow | null = null): string {
  const spoken = spokenSegments(segments);
  const hi = l === 'hinglish';
  const returnLine = returnRain
    ? hi
      ? `वापसी में ${span(returnRain, l)} ${rainWord(returnRain.intensity, l)} हो सकती है, raincoat साथ रखिए।`
      : `On the way back, ${rainWord(returnRain.intensity, l)} is likely ${span(returnRain, l)}, so keep a raincoat.`
    : null;

  if (!spoken.length) {
    if (returnLine) return `${hi ? 'जाते वक़्त रास्ते में मौसम ठीक है।' : 'The ride out looks fine.'} ${returnLine}`;
    return hi ? 'आज रास्ते में मौसम ठीक है, कुछ खास लेने की ज़रूरत नहीं।' : 'The weather on your route looks fine today, nothing special needed.';
  }

  const issues = new Set(spoken.map((s) => s.issue));
  // Storm already covers the rain gear.
  if (issues.has('storm')) issues.delete('rain');
  // Return rain needs the same raincoat line only if the ride out does not already ask for it.
  const needs = ISSUES.filter((i) => issues.has(i)).map((i) => pickL(l, REQUIREMENT[i]));
  const ret = returnLine && !(issues.has('rain') || issues.has('storm'))
    ? returnLine
    : returnRain
      ? hi
        ? `वापसी में भी ${span(returnRain, l)} ${rainWord(returnRain.intensity, l)} हो सकती है।`
        : `It may rain on the way back too, ${span(returnRain, l)}.`
      : null;
  return [...spoken.map((s) => segmentLine(s, l)), ...needs, ...(ret ? [ret] : [])].join(' ');
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
