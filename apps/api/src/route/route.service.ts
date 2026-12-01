import { Injectable, Logger } from '@nestjs/common';
import type { Types } from 'mongoose';
import { maskPhone } from '../common/phone.js';
import type { RiderLocation } from '../riders/schemas/rider.schema.js';
import { SchedulesService } from '../schedules/schedules.service.js';
import { OpenMeteoProvider } from '../weather/open-meteo.provider.js';
import { MapplsRouteClient } from './mappls-route.client.js';
import { ROUTE_CONFIG, type Issue } from './route.config.js';
import { fastestRoute, samplePoints, timedVertices } from './route-sampler.js';
import { departureDayKey, forecastHourFor, harshIssues, mergeSegments, spokenSegments } from './route-weather.js';
import type { FixedRoute, PointReport, Segment, WeatherOverride } from './route.types.js';

/** What RouteService needs from a rider. */
export interface RouteRider {
  _id: Types.ObjectId;
  phone: string;
  location: RiderLocation | null;
  destination: RiderLocation | null;
  leavingTime: string | null;
  callTime: string | null;
}

export interface RouteReport {
  departureDay: string;
  leavingTime: string;
  points: PointReport[];
  segments: Segment[];
  spoken: Segment[];
  /** Rain or a storm somewhere on the ride out (drives tomorrow's "bheege toh nahi?"). */
  carryRaincoat: boolean;
}

export type RoutePrepResult = { ok: true; report: RouteReport } | { ok: false; reason: string };

/** "Koramangala, Bengaluru" → "Koramangala": the name the rider confirmed. */
const areaOf = (loc: RiderLocation) => loc.label.split(',')[0].trim() || loc.label;

/**
 * v1 route weather. The route is fixed ONCE (at opt-in, or when the start
 * changes), never daily, and is never mentioned to the rider. Before each
 * daily call, one Open-Meteo request fetches every route point's hourly
 * weather. Any failure returns a reason and the call falls back to the
 * location-only advice.
 */
@Injectable()
export class RouteService {
  private readonly logger = new Logger(RouteService.name);

  constructor(
    private readonly mappls: MapplsRouteClient,
    private readonly weather: OpenMeteoProvider,
    private readonly schedules: SchedulesService,
  ) {}

  /** Fixes and stores the rider's route. Never throws; a failure is stored and logged. */
  async fixRoute(rider: RouteRider, now: Date = new Date()): Promise<FixedRoute | null> {
    if (!rider.location || !rider.destination) return null;
    const who = maskPhone(rider.phone);
    const home = rider.location;
    const office = rider.destination;
    this.logger.log(
      `Fixing route for ${who}: home "${home.formattedAddress}" (${home.latitude},${home.longitude}) → office "${office.formattedAddress}" (${office.latitude},${office.longitude})`,
    );
    const base = {
      provider: 'mappls' as const,
      profile: `${ROUTE_CONFIG.mappls.resource}/${ROUTE_CONFIG.mappls.profile}`,
      polylinePrecision: 5,
      departureTime: rider.leavingTime,
      sampleIntervalMin: ROUTE_CONFIG.sampleIntervalMin,
      computedAt: now,
    };
    let route: FixedRoute;
    try {
      const best = fastestRoute(await this.mappls.routes(home, office));
      if (!best) throw new Error('No route with a duration');
      const points = samplePoints(timedVertices(best, 5));
      await Promise.all(
        points.map(async (p) => {
          p.locality = p.kind === 'start' ? areaOf(home) : p.kind === 'destination' ? areaOf(office) : await this.mappls.locality(p);
        }),
      );
      route = {
        ...base,
        status: 'ok',
        encodedPolyline: best.geometry ?? null,
        durationSec: Math.round(best.duration),
        distanceMeters: Math.round(best.distance),
        points,
        error: null,
      };
      this.logger.log(
        `Route fixed for ${who}: ${Math.round(best.duration / 60)} min, ${(best.distance / 1000).toFixed(1)} km, ` +
          `${points.length} points: ${points.map((p) => `${p.locality ?? '?'} (+${p.offsetMin}m)`).join(' → ')}`,
      );
    } catch (err) {
      const error = err instanceof Error ? err.message.slice(0, 300) : 'route failed';
      route = { ...base, status: 'failed', encodedPolyline: null, durationSec: null, distanceMeters: null, points: [], error };
      this.logger.error(`Route fix failed for ${who} (home "${home.formattedAddress}" → office "${office.formattedAddress}"): ${error}. Using location-only calls.`);
    }
    const stored = await this.schedules.setRoute(rider._id, route).catch((err: unknown) => {
      this.logger.error(`Could not store route for ${who}: ${err instanceof Error ? err.message : err}`);
      return false;
    });
    if (!stored) this.logger.warn(`No schedule for ${who} yet; route not stored`);
    return route;
  }

  /** Same as fixRoute, without waiting (the set-up call must not wait for Mappls). */
  fixRouteInBackground(rider: RouteRider) {
    void this.fixRoute(rider).catch((err: unknown) => this.logger.error(`fixRoute crashed: ${err instanceof Error ? err.stack : err}`));
  }

  /**
   * Weather at every route point for this call. `callDayKey` is the IST day
   * of the call; a departure after midnight is handled. `overrides` replace
   * fetched values (dry-run testing only).
   */
  async prepare(
    rider: RouteRider,
    route: FixedRoute | null | undefined,
    callDayKey: string,
    overrides: WeatherOverride[] = [],
  ): Promise<RoutePrepResult> {
    if (!rider.destination) return { ok: false, reason: 'no_destination' };
    if (!route) return { ok: false, reason: 'no_route' };
    if (route.status !== 'ok' || !route.points.length) return { ok: false, reason: `route_${route.status}${route.error ? `: ${route.error}` : ''}` };
    if (!rider.leavingTime) return { ok: false, reason: 'no_leaving_time' };

    const departureDay = departureDayKey(callDayKey, rider.callTime, rider.leavingTime);
    let hourly: Awaited<ReturnType<OpenMeteoProvider['fetchPoints']>>;
    try {
      hourly = await this.weather.fetchPoints(route.points);
    } catch (err) {
      const reason = `weather_failed: ${err instanceof Error ? err.message.slice(0, 200) : err}`;
      this.logger.warn(`Route weather failed for ${maskPhone(rider.phone)}: ${reason}`);
      return { ok: false, reason };
    }

    const points: PointReport[] = route.points.map((point, index) => {
      const { hourKey, arrivalTime } = forecastHourFor(departureDay, rider.leavingTime!, point.offsetMin);
      const fetched = hourly[index]?.get(hourKey) ?? null;
      const override = overrides.find((o) => o.point === index);
      // Only the fields actually given replace the forecast (a DTO carries unset fields as undefined).
      const fake = Object.fromEntries(Object.entries(override ?? {}).filter(([k, v]) => k !== 'point' && v !== undefined && v !== null));
      const weather = fetched || override ? { ...emptyWeather(), ...fetched, ...fake } : null;
      return { index, point, forecastHour: hourKey, arrivalTime, weather, overridden: Boolean(override), issues: harshIssues(weather) };
    });
    if (points.every((p) => !p.weather)) return { ok: false, reason: 'weather_missing_for_route_hours' };

    const segments = mergeSegments(points);
    const spoken = spokenSegments(segments);
    const rainy = (i: Issue) => i === 'rain' || i === 'storm';
    return {
      ok: true,
      report: {
        departureDay,
        leavingTime: rider.leavingTime,
        points,
        segments,
        spoken,
        carryRaincoat: spoken.some((s) => rainy(s.issue)),
      },
    };
  }
}

function emptyWeather() {
  return {
    precipitationProbability: null,
    precipitationMm: null,
    weatherCode: null,
    temperatureC: null,
    apparentTemperatureC: null,
    windGustsKmh: null,
    visibilityM: null,
    uvIndex: null,
  };
}
