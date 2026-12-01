import { Injectable, Logger } from '@nestjs/common';
import type { Types } from 'mongoose';
import { maskPhone } from '../common/phone.js';
import { RidersService } from '../riders/riders.service.js';
import type { RiderLocation } from '../riders/schemas/rider.schema.js';
import { SchedulesService } from '../schedules/schedules.service.js';
import { OpenMeteoProvider } from '../weather/open-meteo.provider.js';
import { MapplsRouteClient } from './mappls-route.client.js';
import { OrsClient, ORS_PROFILE } from '../geocoding/ors.client.js';
import { ROUTE_CONFIG, type Issue, type RouteConfig } from './route.config.js';
import { approximateRoute, fastestRoute, haversineM, samplePoints, timedVertices, type MapplsRoute } from './route-sampler.js';
import { combineHours, departureDayKey, forecastHourFor, harshIssues, mergeSegments, spokenSegments } from './route-weather.js';
import type { FixedRoute, PointReport, RoutePoint, Segment, WeatherOverride } from './route.types.js';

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
  provider: FixedRoute['provider'];
  departureDay: string;
  leavingTime: string;
  points: PointReport[];
  segments: Segment[];
  spoken: Segment[];
  /** Rain or a storm somewhere on the ride out (drives tomorrow's "bheege toh nahi?"). */
  carryRaincoat: boolean;
  /** Dry-run overrides for points this route does not have. */
  ignoredOverrides?: number[];
}

export type RoutePrepResult = { ok: true; report: RouteReport } | { ok: false; reason: string };

/** "Koramangala, Bengaluru" → "Koramangala": the name the rider confirmed. */
const areaOf = (loc: RiderLocation) => loc.label.split(',')[0].trim() || loc.label;

type LatLon = { latitude: number; longitude: number };
const coordsOf = (l: LatLon): LatLon => ({ latitude: l.latitude, longitude: l.longitude });
const near = (a: LatLon | null | undefined, b: LatLon | null | undefined, cfg: RouteConfig) =>
  Boolean(a && b && haversineM([a.latitude, a.longitude], [b.latitude, b.longitude]) <= cfg.staleAfterMeters);

/** Runs `fn` over `items` with at most `limit` in flight. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = Array.from<R>({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * v1 route weather. The route is fixed ONCE (at opt-in, or when the rider's
 * start or destination changes), never daily, and is never mentioned to the
 * rider. Mappls gives the two-wheeler road route; wherever Mappls fails,
 * openrouteservice gives a road route, and failing both a straight-line
 * approximation keeps route weather working (weather is Open-Meteo either
 * way). A repair job retries Mappls later. Before each daily
 * call, one Open-Meteo request fetches every point's hourly weather. Any
 * problem returns a reason and the call falls back to location-only advice.
 */
@Injectable()
export class RouteService {
  private readonly logger = new Logger(RouteService.name);
  private readonly cfg: RouteConfig = ROUTE_CONFIG;

  constructor(
    private readonly mappls: MapplsRouteClient,
    private readonly ors: OrsClient,
    private readonly weather: OpenMeteoProvider,
    private readonly schedules: SchedulesService,
    private readonly riders: RidersService,
  ) {}

  /**
   * Fixes and stores the rider's route. Never throws. Provider chain: Mappls
   * (two-wheeler road route) → openrouteservice (road route) wherever Mappls
   * fails → straight-line approximation. A no-op when a Mappls route for the
   * same start and destination exists (unless `force`). A failed attempt never
   * replaces a working route for the same ends: a Mappls retry that fails keeps
   * the ORS route and only schedules the next retry.
   */
  async fixRoute(rider: RouteRider, opts: { force?: boolean; now?: Date } = {}): Promise<FixedRoute | null> {
    if (!rider.location || !rider.destination) return null;
    const now = opts.now ?? new Date();
    const cfg = this.cfg;
    const who = maskPhone(rider.phone);
    const home = rider.location;
    const office = rider.destination;
    const existing = (await this.schedules.findByRider(rider._id).catch(() => null))?.route ?? null;
    const sameEnds = Boolean(existing && near(existing.from, home, cfg) && near(existing.to, office, cfg));
    const working = sameEnds && existing?.status === 'ok' ? existing : null;
    if (working?.provider === 'mappls' && !opts.force) return working;

    this.logger.log(
      `Fixing route for ${who}: home "${home.formattedAddress}" (${home.latitude},${home.longitude}) → office "${office.formattedAddress}" (${office.latitude},${office.longitude})`,
    );
    const base = {
      from: coordsOf(home),
      to: coordsOf(office),
      polylinePrecision: 5,
      departureTime: rider.leavingTime,
      sampleIntervalMin: cfg.sampleIntervalMin,
      computedAt: now,
    };

    // 1. Mappls.
    let mapplsError: string;
    try {
      const best = fastestRoute(await this.mappls.routes(home, office));
      if (!best) throw new Error('Mappls returned no route with a duration');
      const route = await this.build(best, 'mappls', base, home, office, { mapplsAttempts: 0, nextRetryAt: null, error: null });
      if (route.status === 'failed' && working?.provider === 'ors') {
        // Mappls answered, but its two-wheeler route is over the limit: keep the working ORS route
        // and stop retrying Mappls (it would answer the same until the destination changes).
        this.logger.warn(`Mappls route for ${who} not used (${route.error}); keeping the openrouteservice route`);
        return this.store(rider, { ...working, nextRetryAt: null, error: `mappls: ${route.error}`, computedAt: now }, who);
      }
      this.logger.log(`Route fixed for ${who} (Mappls): ${this.describe(route)}`);
      return this.store(rider, route, who);
    } catch (err) {
      mapplsError = err instanceof Error ? err.message.slice(0, 300) : 'Mappls route failed';
    }
    if (working?.provider === 'mappls') {
      this.logger.warn(`Route re-fix for ${who} failed (${mapplsError}); keeping the existing Mappls route`);
      return working;
    }
    const mapplsAttempts = (sameEnds && existing ? (existing.mapplsAttempts ?? 0) : 0) + 1;
    const nextRetryAt = new Date(now.getTime() + Math.min(cfg.repair.firstRetryMin * 2 ** (mapplsAttempts - 1), cfg.repair.maxRetryMin) * 60_000);
    const retry = { mapplsAttempts, nextRetryAt, error: `mappls: ${mapplsError}` };
    const retryNote = `Mappls retry #${mapplsAttempts + 1} after ${nextRetryAt.toISOString()}`;

    // A working openrouteservice route for the same ends stays; only the next Mappls retry moves.
    if (working?.provider === 'ors' && !opts.force) {
      this.logger.warn(`Mappls still failing for ${who} (${mapplsError}); keeping the openrouteservice route. ${retryNote}`);
      return this.store(rider, { ...working, ...retry, computedAt: now }, who);
    }

    // 2. openrouteservice, wherever Mappls fails.
    let orsError = 'OPENROUTESERVICE_API_KEY is not set';
    if (this.ors.configured) {
      try {
        const best = fastestRoute(await this.ors.routes(home, office));
        if (!best) throw new Error('openrouteservice returned no route with a duration');
        const route = await this.build(best, 'ors', base, home, office, retry);
        this.logger.error(
          `Mappls route failed for ${who} (home "${home.formattedAddress}" → office "${office.formattedAddress}"): ${mapplsError}. ` +
            `Using the openrouteservice route (${this.describe(route)}); ${retryNote}`,
        );
        return this.store(rider, route, who);
      } catch (err) {
        orsError = err instanceof Error ? err.message.slice(0, 300) : 'openrouteservice route failed';
      }
    }

    // 3. Straight line: weather along it still comes from Open-Meteo.
    const route = await this.build(approximateRoute(home, office, cfg), 'approximate', base, home, office, {
      ...retry,
      error: `mappls: ${mapplsError}; ors: ${orsError}`,
    });
    this.logger.error(
      `No road route for ${who} (home "${home.formattedAddress}" → office "${office.formattedAddress}"): mappls: ${mapplsError}; ors: ${orsError}. ` +
        `Using an approximate straight-line route (${this.describe(route)}); ${retryNote}`,
    );
    await this.riders.flag(rider._id, 'route_approximate').catch(() => undefined);
    return this.store(rider, route, who);
  }

  /**
   * A stored route from a provider route: sampled, size-checked, with place
   * names. A road route over `maxRouteMin` means a mis-heard destination and
   * is not retried until the destination changes; an over-long straight-line
   * estimate keeps its retry (the real road route may be shorter).
   */
  private async build(
    r: MapplsRoute,
    provider: FixedRoute['provider'],
    base: Pick<FixedRoute, 'from' | 'to' | 'polylinePrecision' | 'departureTime' | 'sampleIntervalMin' | 'computedAt'>,
    home: RiderLocation,
    office: RiderLocation,
    retry: Pick<FixedRoute, 'mapplsAttempts' | 'nextRetryAt' | 'error'>,
  ): Promise<FixedRoute> {
    const cfg = this.cfg;
    const profile =
      provider === 'mappls'
        ? this.mapplsProfile()
        : provider === 'ors'
          ? `openrouteservice/${ORS_PROFILE}`
          : `straight-line (${cfg.approximate.speedKmh} km/h × ${cfg.approximate.roadFactor})`;
    const tooLong = this.checkSize(r);
    if (tooLong) {
      return {
        ...base,
        ...retry,
        ...this.failed(retry.error ? `${retry.error}; ${tooLong}` : tooLong),
        provider,
        profile,
        nextRetryAt: provider === 'approximate' ? retry.nextRetryAt : null,
      };
    }
    const order: Array<'mappls' | 'ors'> = provider === 'mappls' ? ['mappls', 'ors'] : ['ors'];
    return {
      ...base,
      ...retry,
      status: 'ok',
      provider,
      profile,
      encodedPolyline: r.geometry ?? null,
      durationSec: Math.round(r.duration),
      distanceMeters: Math.round(r.distance),
      points: await this.withLocalities(samplePoints(timedVertices(r, 5), cfg), home, office, order),
    };
  }

  private async store(rider: RouteRider, route: FixedRoute, who: string): Promise<FixedRoute> {
    const stored = await this.schedules.setRoute(rider._id, route).catch((err: unknown) => {
      this.logger.error(`Could not store route for ${who}: ${err instanceof Error ? err.message : err}`);
      return false;
    });
    if (!stored) this.logger.warn(`Route for ${who} not stored (no schedule yet, or a newer route exists)`);
    return route;
  }

  /** Same as fixRoute, without waiting (a call must never wait for Mappls). */
  fixRouteInBackground(rider: RouteRider, opts: { force?: boolean } = {}) {
    void this.fixRoute(rider, opts).catch((err: unknown) => this.logger.error(`fixRoute crashed: ${err instanceof Error ? err.stack : err}`));
  }

  /**
   * Repair job: fixes routes that are missing (e.g. a restart right after
   * opt-in), failed, or approximate and due a Mappls retry. Called by the
   * dispatcher every `repair.everyMin`.
   */
  async repairRoutes(now: Date = new Date()): Promise<number> {
    const due = await this.schedules.findNeedingRoute(now, this.cfg.repair.batch);
    let repaired = 0;
    for (const s of due) {
      try {
        const rider = await this.riders.getById(s.riderId);
        const route = await this.fixRoute(rider, { now });
        if (route?.status === 'ok' && route.provider === 'mappls') repaired++;
      } catch (err) {
        this.logger.warn(`Route repair skipped for schedule ${String(s._id)}: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (due.length) this.logger.log(`Route repair: ${repaired}/${due.length} now on a Mappls route`);
    return repaired;
  }

  /**
   * Weather at every route point for this call. `callDayKey` is the IST day of
   * the call; a departure after midnight is handled. `overrides` replace
   * fetched values (dry-run testing only).
   */
  async prepare(
    rider: RouteRider,
    route: FixedRoute | null | undefined,
    callDayKey: string,
    overrides: WeatherOverride[] = [],
  ): Promise<RoutePrepResult> {
    if (!rider.destination || !rider.location) return { ok: false, reason: 'no_destination' };
    if (!route) return { ok: false, reason: 'no_route' };
    // Checked before the status: a corrected start or destination must re-fix even a failed route.
    if (!near(route.from, rider.location, this.cfg) || !near(route.to, rider.destination, this.cfg)) {
      this.fixRouteInBackground(rider);
      return { ok: false, reason: 'route_stale' };
    }
    if (route.status !== 'ok' || !route.points?.length) return { ok: false, reason: `route_${route.status}${route.error ? `: ${route.error}` : ''}` };
    if (!rider.leavingTime) return { ok: false, reason: 'no_leaving_time' };

    const departureDay = departureDayKey(callDayKey, rider.callTime, rider.leavingTime);
    let hourly: Awaited<ReturnType<OpenMeteoProvider['fetchPoints']>>;
    try {
      hourly = await this.weather.fetchPoints(route.points, this.cfg.dialWeather);
    } catch (err) {
      const reason = `weather_failed: ${err instanceof Error ? err.message.slice(0, 200) : err}`;
      this.logger.warn(`Route weather failed for ${maskPhone(rider.phone)}: ${reason}`);
      return { ok: false, reason };
    }

    const points: PointReport[] = route.points.map((point, index) => {
      const { hourKey, periodKey, arrivalTime } = forecastHourFor(departureDay, rider.leavingTime!, point.offsetMin, this.cfg);
      const fetched = combineHours(hourly[index]?.get(hourKey) ?? null, hourly[index]?.get(periodKey) ?? null);
      const override = overrides.find((o) => o.point === index);
      // Only the fields actually given replace the forecast (a DTO carries unset fields as undefined).
      const fake = Object.fromEntries(Object.entries(override ?? {}).filter(([k, v]) => k !== 'point' && v !== undefined && v !== null));
      const weather = fetched || override ? { ...emptyWeather(), ...fetched, ...fake } : null;
      return { index, point, forecastHour: hourKey, periodHour: periodKey, arrivalTime, weather, overridden: Boolean(override), issues: harshIssues(weather, this.cfg) };
    });
    // Never call a route "clear" on missing data: any point without rain data → location-only advice.
    const missing = points.filter((p) => !p.weather || (p.weather.precipitationProbability === null && p.weather.precipitationMm === null));
    if (missing.length) return { ok: false, reason: `weather_incomplete: ${missing.length}/${points.length} points` };

    const segments = mergeSegments(points);
    const spoken = spokenSegments(segments, this.cfg.maxSegmentsSpoken);
    const rainy = (i: Issue) => i === 'rain' || i === 'storm';
    const ignored = overrides.map((o) => o.point).filter((i) => i >= points.length);
    return {
      ok: true,
      report: {
        ...(ignored.length ? { ignoredOverrides: ignored } : {}),
        provider: route.provider,
        departureDay,
        leavingTime: rider.leavingTime,
        points,
        segments,
        spoken,
        carryRaincoat: spoken.some((s) => rainy(s.issue)),
      },
    };
  }

  private mapplsProfile() {
    return `${this.cfg.mappls.resource}/${this.cfg.mappls.profile}`;
  }

  /** Null when the route is usable; else why not (a far-off route usually means a mis-heard destination). */
  private checkSize(r: MapplsRoute): string | null {
    const min = r.duration / 60;
    if (min > this.cfg.maxRouteMin) return `route is ${Math.round(min)} min (max ${this.cfg.maxRouteMin}); destination probably mis-heard`;
    return null;
  }

  private failed(error: string) {
    return { status: 'failed' as const, encodedPolyline: null, durationSec: null, distanceMeters: null, points: [], error };
  }

  /**
   * Start/destination use the names the rider confirmed; via points are
   * reverse-geocoded by the providers in `order` (the next one wherever the
   * previous has no name), with bounded concurrency.
   */
  private async withLocalities(points: RoutePoint[], home: RiderLocation, office: RiderLocation, order: Array<'mappls' | 'ors'>): Promise<RoutePoint[]> {
    const capped = points.length > this.cfg.maxPoints ? thin(points, this.cfg.maxPoints) : points;
    const lookup = async (p: RoutePoint) => {
      for (const source of order) {
        const name = source === 'mappls' ? await this.mappls.locality(p) : await this.ors.locality(p);
        if (name) return name;
      }
      return null;
    };
    return mapLimit(capped, this.cfg.reverseGeocodeConcurrency, async (p) => ({
      ...p,
      locality: p.kind === 'start' ? areaOf(home) : p.kind === 'destination' ? areaOf(office) : await lookup(p),
    }));
  }

  private describe(r: FixedRoute): string {
    if (r.status !== 'ok') return `failed: ${r.error}`;
    return (
      `${Math.round((r.durationSec ?? 0) / 60)} min, ${((r.distanceMeters ?? 0) / 1000).toFixed(1)} km, ${r.points.length} points: ` +
      r.points.map((p) => `${p.locality ?? '?'} (+${p.offsetMin}m)`).join(' → ')
    );
  }
}

/** Keeps start, destination and evenly spaced points in between. */
function thin(points: RoutePoint[], max: number): RoutePoint[] {
  const inner = points.slice(1, -1);
  const keep = max - 2;
  const picked = Array.from({ length: keep }, (_, i) => inner[Math.round((i * (inner.length - 1)) / Math.max(1, keep - 1))]);
  return [points[0], ...picked, points[points.length - 1]];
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
