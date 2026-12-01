import { describe, expect, it } from 'vitest';
import type { RainWindow } from '../advice/advice.engine.js';
import { ROUTE_CONFIG } from './route.config.js';
import { combineHours, composeRouteBody, departureDayKey, forecastHourFor, harshIssues, mergeSegments, spokenSegments } from './route-weather.js';
import type { PointReport, PointWeather, Segment } from './route.types.js';

const calm: PointWeather = {
  precipitationProbability: 5,
  precipitationMm: 0,
  weatherCode: 1,
  temperatureC: 26,
  apparentTemperatureC: 27,
  windGustsKmh: 12,
  visibilityM: 20_000,
  uvIndex: 2,
};

function report(index: number, locality: string, arrivalTime: string, issues: PointReport['issues']): PointReport {
  return {
    index,
    point: { latitude: 0, longitude: 0, offsetMin: index * 10, locality, kind: 'via' },
    forecastHour: '2026-12-02T08:00',
    periodHour: '2026-12-02T09:00',
    arrivalTime,
    weather: calm,
    overridden: false,
    issues,
  };
}

describe('departure day', () => {
  it('is the call day normally', () => expect(departureDayKey('2026-12-02', '08:00', '08:30')).toBe('2026-12-02'));
  it('is the next day when the call is before midnight and departure after', () =>
    expect(departureDayKey('2026-12-02', '23:50', '00:20')).toBe('2026-12-03'));
  it('works without a call time', () => expect(departureDayKey('2026-12-02', null, '00:20')).toBe('2026-12-02'));
});

describe('offset → forecast hour', () => {
  // hourKey: instant fields (nearest hour). periodKey: preceding-hour fields, the hour being ridden through, labelled by its end.
  it.each([
    ['08:00', 0, '2026-12-02T08:00', '2026-12-02T09:00', '08:00'],
    ['08:00', 29, '2026-12-02T08:00', '2026-12-02T09:00', '08:29'],
    ['08:00', 30, '2026-12-02T09:00', '2026-12-02T09:00', '08:30'], // :30 rounds up
    ['08:10', 44, '2026-12-02T09:00', '2026-12-02T09:00', '08:54'],
    ['08:10', 50, '2026-12-02T09:00', '2026-12-02T10:00', '09:00'], // 09:00-10:00 is labelled 10:00
    ['23:20', 15, '2026-12-03T00:00', '2026-12-03T00:00', '23:35'], // rounds up across midnight
    ['23:40', 25, '2026-12-03T00:00', '2026-12-03T01:00', '00:05'], // arrives after midnight
    ['23:50', 95, '2026-12-03T01:00', '2026-12-03T02:00', '01:25'],
  ] as const)('leave %s + %i min → instant %s, period %s (arrive %s)', (leave, offset, hourKey, periodKey, arrival) => {
    expect(forecastHourFor('2026-12-02', leave, offset)).toEqual({ hourKey, periodKey, arrivalTime: arrival });
  });

  it('combines instant fields from one hour with preceding-hour fields from another', () => {
    const instant = { ...calm, apparentTemperatureC: 30, visibilityM: 500, precipitationMm: 9 };
    const period = { ...calm, precipitationMm: 2, precipitationProbability: 70, windGustsKmh: 45, uvIndex: 9, weatherCode: 61, apparentTemperatureC: 10 };
    expect(combineHours(instant, period)).toEqual({
      temperatureC: 26, apparentTemperatureC: 30, visibilityM: 500,
      precipitationProbability: 70, precipitationMm: 2, windGustsKmh: 45, uvIndex: 9, weatherCode: 61,
    });
    expect(combineHours(null, null)).toBeNull();
  });

  it('floor rounding is configurable', () => {
    expect(forecastHourFor('2026-12-02', '08:00', 59, { hourRounding: 'floor' }).hourKey).toBe('2026-12-02T08:00');
    expect(forecastHourFor('2026-12-02', '23:30', 45, { hourRounding: 'floor' }).hourKey).toBe('2026-12-03T00:00');
  });
});

describe('harsh thresholds', () => {
  const h = ROUTE_CONFIG.harsh;
  it.each([
    ['calm', {}, []],
    ['rain probability at threshold', { precipitationProbability: h.rainProbabilityPct }, ['rain']],
    ['rain probability just below', { precipitationProbability: h.rainProbabilityPct - 1 }, []],
    ['rain amount at threshold', { precipitationMm: h.rainMmPerHour }, ['rain']],
    ['rain amount just below', { precipitationMm: 0.4 }, []],
    ['thunderstorm replaces rain', { weatherCode: 95, precipitationProbability: 90 }, ['storm']],
    ['code 99 is a storm', { weatherCode: 99 }, ['storm']],
    ['code 94 is not', { weatherCode: 94 }, []],
    ['heat at threshold', { apparentTemperatureC: 38 }, ['heat']],
    ['heat just below', { apparentTemperatureC: 37.9 }, []],
    ['cold at threshold', { apparentTemperatureC: 12 }, ['cold']],
    ['cold just above', { apparentTemperatureC: 12.1 }, []],
    ['gusts at threshold', { windGustsKmh: 40 }, ['wind']],
    ['visibility below 1000 m', { visibilityM: 999 }, ['fog']],
    ['visibility at 1000 m', { visibilityM: 1000 }, []],
    ['UV at threshold', { uvIndex: 8 }, ['uv']],
    ['several at once', { precipitationMm: 3, windGustsKmh: 55, visibilityM: 400 }, ['rain', 'fog', 'wind']],
  ] as const)('%s', (_name, patch, expected) => {
    expect(harshIssues({ ...calm, ...patch })).toEqual(expected);
  });

  it('missing values are not harsh, and no weather is not harsh', () => {
    expect(harshIssues({ ...calm, precipitationProbability: null, visibilityM: null, uvIndex: null })).toEqual([]);
    expect(harshIssues(null)).toEqual([]);
  });
});

describe('segment merging', () => {
  const points = [
    report(0, 'Koramangala', '08:00', []),
    report(1, 'Silk Board', '08:10', ['rain']),
    report(2, 'HSR Layout', '08:20', ['rain', 'fog']),
    report(3, 'Bellandur', '08:30', ['fog']),
    report(4, 'Marathahalli', '08:40', ['rain']),
  ];

  it('merges neighbouring points with the same issue, and splits on a gap', () => {
    const segs = mergeSegments(points);
    expect(segs.map((s) => [s.issue, s.fromLocality, s.toLocality, s.fromTime, s.toTime])).toEqual([
      ['rain', 'Silk Board', 'HSR Layout', '08:10', '08:20'],
      ['fog', 'HSR Layout', 'Bellandur', '08:20', '08:30'],
      ['rain', 'Marathahalli', 'Marathahalli', '08:40', '08:40'],
    ]);
  });

  it('no harsh point → no segment', () => {
    expect(mergeSegments([report(0, 'A', '08:00', []), report(1, 'B', '08:10', [])])).toEqual([]);
  });

  it('speaks at most N segments, most severe first, in route order', () => {
    const many: Segment[] = [
      { issue: 'uv', fromIndex: 0, toIndex: 0, fromLocality: 'A', toLocality: 'A', fromTime: '08:00', toTime: '08:00' },
      { issue: 'rain', fromIndex: 1, toIndex: 1, fromLocality: 'B', toLocality: 'B', fromTime: '08:10', toTime: '08:10' },
      { issue: 'wind', fromIndex: 2, toIndex: 2, fromLocality: 'C', toLocality: 'C', fromTime: '08:20', toTime: '08:20' },
      { issue: 'storm', fromIndex: 3, toIndex: 3, fromLocality: 'D', toLocality: 'D', fromTime: '08:30', toTime: '08:30' },
    ];
    expect(spokenSegments(many, 3).map((s) => s.issue)).toEqual(['rain', 'wind', 'storm']);
  });
});

describe('route script', () => {
  const rainSeg: Segment = { issue: 'rain', fromIndex: 1, toIndex: 2, fromLocality: 'Silk Board', toLocality: 'Marathahalli', fromTime: '08:28', toTime: '08:40' };
  const evening: RainWindow = { startHour: 18, endHour: 20, intensity: 'light', maxMmPerHour: 1, maxProbabilityPct: 60 };

  it('clear route: one short line', () => {
    expect(composeRouteBody([], 'hinglish')).toBe('आज रास्ते में मौसम ठीक है, कुछ खास लेने की ज़रूरत नहीं।');
    expect(composeRouteBody([], 'english')).toBe('The weather on your route looks fine today, nothing special needed.');
  });

  it('clear route but rain on the way back keeps the return-ride line', () => {
    expect(composeRouteBody([], 'hinglish', evening)).toBe(
      'जाते वक़्त रास्ते में मौसम ठीक है। वापसी में शाम 6 से 8 के बीच हल्की बारिश हो सकती है, raincoat साथ रखिए।',
    );
  });

  it('harsh segment: place, approximate time, then what to carry', () => {
    expect(composeRouteBody([rainSeg], 'hinglish')).toBe(
      'Silk Board से Marathahalli के बीच, करीब साढ़े आठ बजे, बारिश हो सकती है। Raincoat और bag का rain cover साथ रखिए।',
    );
    expect(composeRouteBody([rainSeg], 'english')).toBe(
      'Between Silk Board and Marathahalli, around 8:30 a.m., it may rain. Carry a raincoat and a rain cover for your bag.',
    );
  });

  it('single-point segment says "के पास"; rain out and back does not repeat the raincoat line', () => {
    const one: Segment = { ...rainSeg, toIndex: 1, toLocality: 'Silk Board', fromTime: '08:10' };
    expect(composeRouteBody([one], 'hinglish', evening)).toBe(
      'Silk Board के पास, करीब सवा आठ बजे, बारिश हो सकती है। Raincoat और bag का rain cover साथ रखिए। वापसी में भी शाम 6 से 8 के बीच हल्की बारिश हो सकती है।',
    );
  });

  it('a storm covers the rain gear; other issues add their own line', () => {
    const storm: Segment = { ...rainSeg, issue: 'storm' };
    const fog: Segment = { ...rainSeg, issue: 'fog', fromIndex: 3, toIndex: 3, fromLocality: 'Bellandur', toLocality: 'Bellandur', fromTime: '08:50' };
    expect(composeRouteBody([storm, { ...rainSeg, fromIndex: 4, toIndex: 4 }, fog], 'hinglish')).toBe(
      [
        'Silk Board से Marathahalli के बीच, करीब साढ़े आठ बजे, तेज़ बारिश और बिजली हो सकती है।',
        'Bellandur के पास, करीब पौने नौ बजे, धुंध रहेगी, दिखाई कम देगा।',
        'Silk Board से Marathahalli के बीच, करीब साढ़े आठ बजे, बारिश हो सकती है।',
        'Raincoat और bag का rain cover साथ रखिए, और संभल के चलाइए।',
        'धीरे चलाइए और headlight on रखिए।',
      ].join(' '),
    );
  });

  it('unknown locality falls back to "रास्ते में"', () => {
    expect(composeRouteBody([{ ...rainSeg, fromLocality: null, toLocality: null }], 'hinglish')).toContain('रास्ते में, करीब');
  });
});
