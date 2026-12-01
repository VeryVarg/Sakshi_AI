import { Types } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';
import { straightRoute } from '../../test/route-fixtures.js';
import type { RiderLocation } from '../riders/schemas/rider.schema.js';
import type { RouteHourWeather } from '../weather/open-meteo.provider.js';
import { RouteService, type RouteRider } from './route.service.js';
import type { FixedRoute } from './route.types.js';

const home: RiderLocation = { label: 'Koramangala, Bengaluru', formattedAddress: 'Koramangala, Bengaluru, Karnataka', latitude: 12.9352, longitude: 77.6245, city: 'Bengaluru' };
const office: RiderLocation = { label: 'Marathahalli, Bengaluru', formattedAddress: 'Marathahalli, Bengaluru, Karnataka', latitude: 12.9352, longitude: 77.7045, city: 'Bengaluru' };
const rider: RouteRider = { _id: new Types.ObjectId(), phone: '+919000000001', location: home, destination: office, leavingTime: '08:30', callTime: '08:00' };
const NOW = new Date('2026-12-01T12:00:00Z');

const calm: RouteHourWeather = {
  precipitationProbability: 5, precipitationMm: 0, weatherCode: 1, temperatureC: 26, apparentTemperatureC: 27,
  windGustsKmh: 10, visibilityM: 20_000, uvIndex: 3,
};

function hours(day: string, special: Record<number, Partial<RouteHourWeather>> = {}) {
  return new Map(Array.from({ length: 24 }, (_, h) => [`${day}T${String(h).padStart(2, '0')}:00`, { ...calm, ...special[h] }] as const));
}

function make(
  opts: {
    routes?: () => Promise<unknown>;
    orsRoutes?: () => Promise<unknown>;
    orsLocality?: () => Promise<string | null>;
    fetchPoints?: (pts: unknown[], budget?: unknown) => Promise<unknown>;
    stored?: FixedRoute | null;
  } = {},
) {
  let stored: FixedRoute | null = opts.stored ?? null;
  const mappls = {
    configured: true,
    routes: vi.fn(opts.routes ?? (async () => [straightRoute(40), straightRoute(35)])),
    locality: vi.fn(async () => 'Bellandur'),
  };
  // openrouteservice: down unless a test says otherwise.
  const ors = {
    configured: true,
    routes: vi.fn(opts.orsRoutes ?? (async () => { throw new Error('openrouteservice driving-car HTTP 503: down'); })),
    locality: vi.fn(opts.orsLocality ?? (async () => null)),
  };
  const weather = { fetchPoints: vi.fn(opts.fetchPoints ?? (async (pts: unknown[], _budget?: unknown) => pts.map(() => hours("2026-12-02")))) };
  const schedules = {
    findByRider: vi.fn(async () => ({ route: stored })),
    setRoute: vi.fn(async (_id: unknown, r: FixedRoute) => ((stored = r), true)),
    findNeedingRoute: vi.fn(async () => [{ _id: new Types.ObjectId(), riderId: rider._id }]),
  };
  const riders = { flag: vi.fn(async () => undefined), getById: vi.fn(async () => rider) };
  const service = new RouteService(mappls as never, ors as never, weather as never, schedules as never, riders as never);
  return { service, mappls, ors, weather, schedules, riders, stored: () => stored };
}

async function mapplsRoute() {
  return (await make().service.fixRoute(rider, { now: NOW }))!;
}

describe('fixing the route (once)', () => {
  it('stores the fastest Mappls two-wheeler route, sampled, with localities and its ends', async () => {
    const { service, mappls, stored } = make();
    const route = await service.fixRoute(rider, { now: NOW });
    expect(route).toMatchObject({ status: 'ok', provider: 'mappls', profile: 'route_adv/biking', durationSec: 35 * 60, mapplsAttempts: 0, nextRetryAt: null });
    expect(route?.from).toEqual({ latitude: home.latitude, longitude: home.longitude });
    expect(route?.points.map((p) => [p.kind, p.offsetMin, p.locality])).toEqual([
      ['start', 0, 'Koramangala'],
      ['via', 10, 'Bellandur'],
      ['via', 20, 'Bellandur'],
      ['via', 30, 'Bellandur'],
      ['destination', 35, 'Marathahalli'],
    ]);
    expect(mappls.locality).toHaveBeenCalledTimes(3);
    expect(stored()).toBe(route);
  });

  it('is a no-op when a Mappls route for the same ends exists (resume, repeated opt-in), unless forced', async () => {
    const existing = await mapplsRoute();
    const { service, mappls } = make({ stored: existing });
    expect(await service.fixRoute(rider, { now: NOW })).toBe(existing);
    expect(mappls.routes).not.toHaveBeenCalled();
    await service.fixRoute(rider, { now: NOW, force: true });
    expect(mappls.routes).toHaveBeenCalledTimes(1);
  });

  it('Mappls down → openrouteservice road route; place names from ORS; Mappls retry scheduled', async () => {
    const { service, ors, mappls, riders } = make({
      routes: async () => { throw new Error('Mappls route_adv/biking HTTP 401: IP/Domain validation failed'); },
      orsRoutes: async () => [straightRoute(38), straightRoute(33)],
      orsLocality: async () => 'Agara',
    });
    const route = await service.fixRoute(rider, { now: NOW });
    expect(route).toMatchObject({ status: 'ok', provider: 'ors', profile: 'openrouteservice/driving-car', durationSec: 33 * 60, mapplsAttempts: 1 });
    expect(route?.error).toMatch(/^mappls: .*IP\/Domain/);
    expect(route?.nextRetryAt?.toISOString()).toBe('2026-12-01T12:30:00.000Z');
    // 33 min: samples at 0, 10, 20 and the destination (30 is within 3 min of it and dropped).
    expect(route?.points.map((p) => [p.offsetMin, p.locality])).toEqual([[0, 'Koramangala'], [10, 'Agara'], [20, 'Agara'], [33, 'Marathahalli']]);
    expect(ors.locality).toHaveBeenCalledTimes(2);
    expect(mappls.locality).not.toHaveBeenCalled(); // Mappls is failing: ORS names first
    expect(riders.flag).not.toHaveBeenCalled();
  });

  it('a Mappls retry that fails again keeps the ORS route (no new ORS call) and backs off; a working Mappls upgrades it', async () => {
    const down = async () => { throw new Error('IP/Domain validation failed'); };
    const orsRoute = await make({ routes: down, orsRoutes: async () => [straightRoute(33)] }).service.fixRoute(rider, { now: NOW });
    const again = make({ routes: down, stored: orsRoute, orsRoutes: async () => [straightRoute(30)] });
    const kept = await again.service.fixRoute(rider, { now: NOW });
    expect(again.ors.routes).not.toHaveBeenCalled();
    expect(kept).toMatchObject({ provider: 'ors', durationSec: 33 * 60, mapplsAttempts: 2 });
    expect(kept?.nextRetryAt?.toISOString()).toBe('2026-12-01T13:00:00.000Z');
    const upgraded = await make({ stored: kept }).service.fixRoute(rider, { now: NOW });
    expect(upgraded).toMatchObject({ provider: 'mappls', mapplsAttempts: 0, nextRetryAt: null, error: null });
  });

  it('review round 4: a Mappls route over the limit never replaces a working ORS route', async () => {
    const orsRoute = await make({ routes: async () => { throw new Error('down'); }, orsRoutes: async () => [straightRoute(170)] }).service.fixRoute(rider, { now: NOW });
    expect(orsRoute).toMatchObject({ provider: 'ors', status: 'ok' });
    const { service, stored } = make({ stored: orsRoute, routes: async () => [straightRoute(185)] });
    const kept = await service.fixRoute(rider, { now: NOW });
    expect(kept).toMatchObject({ provider: 'ors', status: 'ok', nextRetryAt: null, error: expect.stringContaining('mis-heard') });
    expect(stored()?.status).toBe('ok');
  });

  it('Mappls and ORS down → approximate straight-line route (weather still works), retry scheduled, rider flagged', async () => {
    const { service, riders, stored } = make({ routes: async () => { throw new Error('Mappls route_adv/biking HTTP 401: IP/Domain validation failed'); } });
    const route = await service.fixRoute(rider, { now: NOW });
    expect(route).toMatchObject({ status: 'ok', provider: 'approximate', mapplsAttempts: 1 });
    expect(route?.error).toMatch(/^mappls: .*IP\/Domain.*; ors: .*503/);
    expect(route?.nextRetryAt?.toISOString()).toBe('2026-12-01T12:30:00.000Z');
    // ~8.7 km × 1.3 at 22 km/h ≈ 31 min; via points have no name when no provider answers.
    expect(route?.durationSec).toBeGreaterThan(25 * 60);
    expect(route?.points[0].locality).toBe('Koramangala');
    expect(route?.points.at(-1)?.locality).toBe('Marathahalli');
    expect(route?.points.slice(1, -1).every((p) => p.locality === null)).toBe(true);
    expect(riders.flag).toHaveBeenCalledWith(rider._id, 'route_approximate');
    expect(stored()?.provider).toBe('approximate');
  });

  it('retries back off exponentially', async () => {
    const first = await make({ routes: async () => { throw new Error('down'); } }).service.fixRoute(rider, { now: NOW });
    const { service } = make({ stored: first, routes: async () => { throw new Error('down'); } });
    const second = await service.fixRoute(rider, { now: NOW });
    expect(second?.mapplsAttempts).toBe(2);
    expect(second?.nextRetryAt?.toISOString()).toBe('2026-12-01T13:00:00.000Z');
  });

  it('a failed re-fix never replaces a working Mappls route for the same ends', async () => {
    const existing = await mapplsRoute();
    const { service, schedules } = make({ stored: existing, routes: async () => { throw new Error('timeout'); } });
    expect(await service.fixRoute(rider, { now: NOW, force: true })).toBe(existing);
    expect(schedules.setRoute).not.toHaveBeenCalled();
  });

  it('a far-off route (mis-heard destination) is not used', async () => {
    const { service } = make({ routes: async () => [straightRoute(600)] });
    const route = await service.fixRoute(rider, { now: NOW });
    expect(route).toMatchObject({ status: 'failed', points: [], error: expect.stringContaining('mis-heard') });
  });

  it('no destination: nothing to fix', async () => {
    const { service, mappls } = make();
    expect(await service.fixRoute({ ...rider, destination: null })).toBeNull();
    expect(mappls.routes).not.toHaveBeenCalled();
  });

  it('repair job upgrades routes that are missing or approximate', async () => {
    const { service, mappls } = make();
    expect(await service.repairRoutes(NOW)).toBe(1);
    expect(mappls.routes).toHaveBeenCalledTimes(1);
  });

  it('repair job runs without Mappls too (ORS / straight line for a missing route)', async () => {
    const { service, mappls, stored } = make({ orsRoutes: async () => [straightRoute(33)] });
    mappls.configured = false;
    mappls.routes.mockRejectedValue(new Error('Mappls is not configured'));
    await service.repairRoutes(NOW);
    expect(stored()?.provider).toBe('ors');
  });

  it('a v1 route without its ends (e.g. failed under v1) is stale: re-fixed, never stuck', async () => {
    const v1 = { ...(await mapplsRoute()), status: 'failed' as const, points: [], from: undefined, to: undefined } as unknown as FixedRoute;
    const { service, mappls } = make({ stored: v1 });
    expect(await service.prepare(rider, v1, '2026-12-02')).toEqual({ ok: false, reason: 'route_stale' });
    await vi.waitFor(() => expect(mappls.routes).toHaveBeenCalled());
  });
});

describe('daily preparation', () => {
  it('one weather request; instant fields at the nearest hour, rain/gusts/UV from the hour being ridden through', async () => {
    const route = await mapplsRoute();
    // Arrivals 08:30, 08:40, 08:50, 09:00, 09:05. Rain labelled 10:00 (= 09:00-10:00) and heat AT 10:00.
    const { service, weather } = make({
      fetchPoints: async (pts) => pts.map(() => hours('2026-12-02', { 10: { precipitationMm: 4, precipitationProbability: 90, apparentTemperatureC: 41 } })),
    });
    const res = await service.prepare(rider, route, '2026-12-02');
    if (!res.ok) throw new Error(res.reason);
    expect(weather.fetchPoints).toHaveBeenCalledTimes(1);
    expect(weather.fetchPoints.mock.calls[0][0]).toHaveLength(5);
    expect(res.report.points.map((p) => [p.arrivalTime, p.forecastHour.slice(11), p.periodHour.slice(11), p.issues.join(',')])).toEqual([
      ['08:30', '09:00', '09:00', ''],
      ['08:40', '09:00', '09:00', ''],
      ['08:50', '09:00', '09:00', ''],
      ['09:00', '09:00', '10:00', 'rain'], // riding 09:00-10:00: that hour's rain; heat is AT 10:00, not now
      ['09:05', '09:00', '10:00', 'rain'],
    ]);
    expect(res.report.provider).toBe('mappls');
    expect(res.report.carryRaincoat).toBe(true);
  });

  it('override forces heavy rain at point 3 and keeps the real values for the rest', async () => {
    const route = await mapplsRoute();
    const res = await make().service.prepare(rider, route, '2026-12-02', [{ point: 3, precipitationMm: 8, precipitationProbability: 95 }]);
    if (!res.ok) throw new Error(res.reason);
    expect(res.report.points[3]).toMatchObject({ overridden: true, issues: ['rain'] });
    expect(res.report.points[3].weather?.temperatureC).toBe(26);
    expect(res.report.spoken).toHaveLength(1);
    expect(res.report.ignoredOverrides).toBeUndefined();
    const extra = await make().service.prepare(rider, route, '2026-12-02', [{ point: 9, precipitationMm: 8 }]);
    expect(extra.ok && extra.report.ignoredOverrides).toEqual([9]);
  });

  it('an override from the HTTP DTO (unset fields are undefined) keeps the real forecast for the other fields', async () => {
    const route = await mapplsRoute();
    const dto = { point: 2, visibilityM: 600, precipitationMm: undefined, uvIndex: undefined, apparentTemperatureC: undefined };
    const res = await make().service.prepare(rider, route, '2026-12-02', [dto]);
    if (!res.ok) throw new Error(res.reason);
    expect(res.report.points[2].weather).toEqual({ ...calm, visibilityM: 600 });
    expect(res.report.points[2].issues).toEqual(['fog']);
  });

  it('an approximate route is used too (provider recorded)', async () => {
    const approx = await make({ routes: async () => { throw new Error('down'); } }).service.fixRoute(rider, { now: NOW });
    const res = await make().service.prepare(rider, approx, '2026-12-02');
    expect(res.ok && res.report.provider).toBe('approximate');
  });

  it('a route for an old home is stale: location-only today, and re-fixed', async () => {
    const route = await mapplsRoute();
    const { service, mappls } = make();
    const moved = { ...rider, location: { ...home, latitude: 13.05 } };
    expect(await service.prepare(moved, route, '2026-12-02')).toEqual({ ok: false, reason: 'route_stale' });
    await vi.waitFor(() => expect(mappls.routes).toHaveBeenCalled());
  });

  it('missing rain data at any point is not "clear": falls back', async () => {
    const route = await mapplsRoute();
    const { service } = make({
      fetchPoints: async (pts) => pts.map((_, i) => hours('2026-12-02', i === 2 ? { 9: { precipitationMm: null, precipitationProbability: null } } : {})),
    });
    expect(await service.prepare(rider, route, '2026-12-02')).toEqual({ ok: false, reason: 'weather_incomplete: 1/5 points' });
  });

  it.each([
    ['no destination', { ...rider, destination: null }, true, 'no_destination'],
    ['no route stored', rider, false, 'no_route'],
  ] as const)('%s → falls back', async (_n, r, withRoute, reason) => {
    const route = withRoute ? await mapplsRoute() : null;
    expect(await make().service.prepare(r, route, '2026-12-02')).toEqual({ ok: false, reason });
  });

  it('a failed route → falls back with the reason', async () => {
    const route = await make({ routes: async () => [straightRoute(600)] }).service.fixRoute(rider, { now: NOW });
    const res = await make().service.prepare(rider, route, '2026-12-02');
    expect(res.ok).toBe(false);
    expect(!res.ok && res.reason).toMatch(/^route_failed: route is 600 min/);
  });

  it('weather request fails → falls back, within the dial-time budget', async () => {
    const route = await mapplsRoute();
    const { service, weather } = make({ fetchPoints: async () => { throw new Error('Open-Meteo 502'); } });
    expect(await service.prepare(rider, route, '2026-12-02')).toEqual({ ok: false, reason: 'weather_failed: Open-Meteo 502' });
    expect(weather.fetchPoints.mock.calls[0][1]).toEqual({ timeoutMs: 3000, retries: 1 });
  });

  it('forecast has none of the route hours → falls back', async () => {
    const route = await mapplsRoute();
    const { service } = make({ fetchPoints: async (pts) => pts.map(() => hours('2026-11-20')) });
    expect(await service.prepare(rider, route, '2026-12-02')).toEqual({ ok: false, reason: 'weather_incomplete: 5/5 points' });
  });

  it('a night ride crossing midnight reads the next day', async () => {
    const route = await mapplsRoute();
    const { service } = make({ fetchPoints: async (pts) => pts.map(() => new Map([...hours('2026-12-02'), ...hours('2026-12-03')])) });
    const res = await service.prepare({ ...rider, leavingTime: '23:50', callTime: '23:20' }, route, '2026-12-02');
    if (!res.ok) throw new Error(res.reason);
    expect(res.report.points.map((p) => [p.arrivalTime, p.forecastHour, p.periodHour])).toEqual([
      ['23:50', '2026-12-03T00:00', '2026-12-03T00:00'],
      ['00:00', '2026-12-03T00:00', '2026-12-03T01:00'],
      ['00:10', '2026-12-03T00:00', '2026-12-03T01:00'],
      ['00:20', '2026-12-03T00:00', '2026-12-03T01:00'],
      ['00:25', '2026-12-03T00:00', '2026-12-03T01:00'],
    ]);
  });
});
