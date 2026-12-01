import type { RouteHourWeather } from '../weather/open-meteo.provider.js';
import type { Issue } from './route.config.js';

/** One weather point on the fixed route. */
export interface RoutePoint {
  latitude: number;
  longitude: number;
  /** Minutes of travel from departure to this point. */
  offsetMin: number;
  /** Spoken place name: sublocality, else locality/area, else road. */
  locality: string | null;
  kind: 'start' | 'via' | 'destination';
}

/** The rider's route, fixed once at set-up and stored on the schedule. */
export interface FixedRoute {
  status: 'ok' | 'failed';
  /** mappls: two-wheeler road route. ors: openrouteservice road route (Mappls failed). approximate: straight line (both failed). */
  provider: 'mappls' | 'ors' | 'approximate';
  /** Home and office coordinates the route was built for; a mismatch means the route is stale. */
  from: { latitude: number; longitude: number } | null;
  to: { latitude: number; longitude: number } | null;
  /** Consecutive failed Mappls attempts, and when the repair job may try again. */
  mapplsAttempts: number;
  nextRetryAt: Date | null;
  /** e.g. "route_adv/biking". */
  profile: string;
  encodedPolyline: string | null;
  polylinePrecision: number;
  durationSec: number | null;
  distanceMeters: number | null;
  /** The rider's leaving time when the route was fixed (route_adv is not time-dependent). */
  departureTime: string | null;
  sampleIntervalMin: number;
  points: RoutePoint[];
  computedAt: Date;
  error: string | null;
}

/** Hourly weather at a point (Open-Meteo units: km/h wind, m visibility). */
export type PointWeather = RouteHourWeather;

export interface PointReport {
  index: number;
  point: RoutePoint;
  /** "YYYY-MM-DDTHH:00" IST: the hour read for instant fields (temperature, feels-like, visibility). */
  forecastHour: string;
  /** The hour read for preceding-hour fields (rain, rain probability, gusts, UV, weather code). */
  periodHour: string;
  /** When the rider reaches the point, "HH:mm" IST. */
  arrivalTime: string;
  weather: PointWeather | null;
  overridden: boolean;
  issues: Issue[];
}

export interface Segment {
  issue: Issue;
  fromIndex: number;
  toIndex: number;
  fromLocality: string | null;
  toLocality: string | null;
  /** "HH:mm" IST when the rider enters / leaves the segment. */
  fromTime: string;
  toTime: string;
}

export type WeatherOverride = { point: number } & Partial<PointWeather>;
