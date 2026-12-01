/**
 * Route weather (v1 scope change): the daily call speaks only about the
 * stretches of the rider's fixed route where the weather is harsh. Every
 * tunable number lives here.
 */
export const ROUTE_CONFIG = {
  /** A weather point every this many minutes of travel time, plus start and destination. */
  sampleIntervalMin: 10,
  /** A sample this close to the destination is dropped (the destination point covers it). */
  minGapToDestinationMin: 3,
  /**
   * departure + offset → forecast hour for INSTANT fields (temperature, feels-like,
   * visibility). 'nearest': 08:29 → 08:00, 08:30 → 09:00. Open-Meteo's
   * preceding-hour fields (rain, rain probability, gusts, UV, weather code) are
   * always read from the hour the rider is riding through, which Open-Meteo labels
   * by its END: 08:10 → the 09:00 value (08:00-09:00).
   */
  hourRounding: 'nearest' as 'nearest' | 'floor',
  /** At most this many harsh segments are spoken; the rest are dropped by severity. */
  maxSegmentsSpoken: 3,
  /** A longer route is treated as a mis-heard destination and not used (also bounds API calls). */
  maxRouteMin: 180,
  maxPoints: 20,
  /** Parallel Mappls reverse-geocode calls while fixing a route. */
  reverseGeocodeConcurrency: 4,
  /** Mappls routing: the two-wheeler profile is only available on route_adv (no live traffic). */
  mappls: { resource: 'route_adv', profile: 'biking', timeoutMs: 6000 },
  /**
   * When Mappls is unavailable: a straight home → office line, travel time =
   * distance × roadFactor ÷ speed. Weather still comes from Open-Meteo; the
   * route is upgraded to a Mappls route by the repair job once Mappls works.
   */
  approximate: { speedKmh: 22, roadFactor: 1.3 },
  /** Repair job: retry routes that are missing, failed or approximate. */
  repair: { everyMin: 15, firstRetryMin: 30, maxRetryMin: 24 * 60, batch: 5 },
  /** A stored route whose ends moved more than this from the rider's places is stale. */
  staleAfterMeters: 300,
  /** Route weather at dial time must not hold up the call. */
  dialWeather: { timeoutMs: 3000, retries: 1 },
  harsh: {
    rainProbabilityPct: 40,
    rainMmPerHour: 0.5,
    /** WMO weather codes 95-99: thunderstorm. */
    thunderstormMinCode: 95,
    thunderstormMaxCode: 99,
    heatFeelsLikeAtOrAboveC: 38,
    coldFeelsLikeAtOrBelowC: 12,
    windGustKmhAtOrAbove: 40,
    visibilityBelowM: 1000,
    uvIndexAtOrAbove: 8,
  },
} as const;

export type RouteConfig = typeof ROUTE_CONFIG;

/** Harsh conditions, most severe first (used to pick which segments are spoken). */
export const ISSUES = ['storm', 'rain', 'fog', 'cold', 'heat', 'wind', 'uv'] as const;
export type Issue = (typeof ISSUES)[number];
