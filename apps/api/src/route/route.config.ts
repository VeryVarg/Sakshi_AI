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
   * departure + offset → forecast hour. 'nearest': 08:29 → 08:00, 08:30 → 09:00.
   * Open-Meteo hourly values are labelled by the hour they describe.
   */
  hourRounding: 'nearest' as 'nearest' | 'floor',
  /** At most this many harsh segments are spoken; the rest are dropped by severity. */
  maxSegmentsSpoken: 3,
  /** Mappls routing: the two-wheeler profile is only available on route_adv (no live traffic). */
  mappls: { resource: 'route_adv', profile: 'biking', timeoutMs: 6000 },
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
