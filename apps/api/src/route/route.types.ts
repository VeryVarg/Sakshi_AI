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
  provider: 'mappls';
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
  /** "YYYY-MM-DDTHH:00" IST: the forecast hour used for this point. */
  forecastHour: string;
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
