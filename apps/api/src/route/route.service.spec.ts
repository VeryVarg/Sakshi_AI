import { Types } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';
import type { RiderLocation } from '../riders/schemas/rider.schema.js';
import type { RouteHourWeather } from '../weather/open-meteo.provider.js';
import { straightRoute } from '../../test/route-fixtures.js';
import { RouteService, type RouteRider } from './route.service.js';
import type { FixedRoute } from './route.types.js';

const home: RiderLocation = { label: 'Koramangala, Bengaluru', formattedAddress: 'Koramangala, Bengaluru, Karnataka', latitude: 12.9352, longitude: 77.6245, city: 'Bengaluru' };
const office: RiderLocation = { label: 'Marathahalli, Bengaluru', formattedAddress: 'Marathahalli, Bengaluru, Karnataka', latitude: 12.9352, longitude: 77.7045, city: 'Bengaluru' };
const rider: RouteRider = { _id: new Types.ObjectId(), phone: '+919000000001', location: home, destination: office, leavingTime: '08:30', callTime: '08:00' };

const calm: RouteHourWeather = {
  precipitationProbability: 5, precipitationMm: 0, weatherCode: 1, temperatureC: 26, apparentTemperatureC: 27,
  windGustsKmh: 10, visibilityM: 20_000, uvIndex: 3,
};

function hours(day: string, w: RouteHourWeather = calm) {
  return new Map(Array.from({ length: 24 }, (_, h) => [`${day}T${String(h).padStart(2, '0')}:00`, w] as const));
}

function make(opts: { routes?: () => Promise<unknown>; fetchPoints?: (pts: unknown[]) => Promise<unknown> } = {}) {
  const mappls = {
    routes: vi.fn(opts.routes ?? (async () => [straightRoute(40), straightRoute(35)])),
    locality: vi.fn(async () => 'Bellandur'),
  };
  const weather = { fetchPoints: vi.fn(opts.fetchPoints ?? (async (pts: unknown[]) => pts.map(() => hours('2026-12-02')))) };
  const stored: FixedRoute[] = [];
  const schedules = { setRoute: vi.fn(async (_id: unknown, r: FixedRoute) => (stored.push(r), true)) };
  const service = new RouteService(mappls as never, weather as never, schedules as never);
  return { service, mappls, weather, schedules, stored };
}

describe('fixing the route (once)', () => {
  it('stores the fastest two-wheeler route, sampled, with localities', async () => {
    const { service, stored, mappls } = make();
    const route = await service.fixRoute(rider, new Date('2026-12-01T12:00:00Z'));
    expect(route?.status).toBe('ok');
    expect(route?.durationSec).toBe(35 * 60);
    expect(route?.profile).toBe('route_adv/biking');
    expect(route?.points.map((p) => [p.kind, p.offsetMin, p.locality])).toEqual([
      ['start', 0, 'Koramangala'],
      ['via', 10, 'Bellandur'],
      ['via', 20, 'Bellandur'],
      ['via', 30, 'Bellandur'],
      ['destination', 35, 'Marathahalli'],
    ]);
    expect(mappls.locality).toHaveBeenCalledTimes(3); // only the via points
    expect(stored).toHaveLength(1);
  });

  it('route failure is stored and logged, never thrown', async () => {
    const { service, stored } = make({ routes: async () => { throw new Error('Mappls route_adv/biking HTTP 401: IP/Domain validation failed'); } });
    const route = await service.fixRoute(rider);
    expect(route).toMatchObject({ status: 'failed', points: [], error: expect.stringContaining('401') });
    expect(stored[0].status).toBe('failed');
  });

  it('no destination: nothing to fix', async () => {
    const { service, mappls } = make();
    expect(await service.fixRoute({ ...rider, destination: null })).toBeNull();
    expect(mappls.routes).not.toHaveBeenCalled();
  });
});

describe('daily preparation and fallbacks', () => {
  async function fixed() {
    const { service } = make();
    return (await service.fixRoute(rider))!;
  }

  it('one weather request for all points; each point reads departure + offset', async () => {
    const route = await fixed();
    const { service, weather } = make();
    const res = await service.prepare(rider, route, '2026-12-02');
    expect(weather.fetchPoints).toHaveBeenCalledTimes(1);
    expect(weather.fetchPoints.mock.calls[0][0]).toHaveLength(5);
    if (!res.ok) throw new Error(res.reason);
    expect(res.report.points.map((p) => [p.forecastHour, p.arrivalTime])).toEqual([
      ['2026-12-02T09:00', '08:30'],
      ['2026-12-02T09:00', '08:40'],
      ['2026-12-02T09:00', '08:50'],
      ['2026-12-02T09:00', '09:00'],
      ['2026-12-02T09:00', '09:05'],
    ]);
    expect(res.report.segments).toEqual([]);
    expect(res.report.carryRaincoat).toBe(false);
  });

  it('override forces heavy rain at point 3 (dry-run testing)', async () => {
    const route = await fixed();
    const { service } = make();
    const res = await service.prepare(rider, route, '2026-12-02', [{ point: 3, precipitationMm: 8, precipitationProbability: 95 }]);
    if (!res.ok) throw new Error(res.reason);
    expect(res.report.points[3]).toMatchObject({ overridden: true, issues: ['rain'] });
    expect(res.report.points[3].weather?.precipitationMm).toBe(8);
    expect(res.report.points[3].weather?.temperatureC).toBe(26); // the rest is the real forecast
    expect(res.report.spoken).toHaveLength(1);
    expect(res.report.carryRaincoat).toBe(true);
  });

  it('an override from the HTTP DTO (unset fields are undefined) keeps the real forecast for the other fields', async () => {
    const route = await fixed();
    const { service } = make();
    const dto = { point: 2, visibilityM: 600, precipitationMm: undefined, uvIndex: undefined, apparentTemperatureC: undefined };
    const res = await service.prepare(rider, route, '2026-12-02', [dto]);
    if (!res.ok) throw new Error(res.reason);
    expect(res.report.points[2].weather).toEqual({ ...calm, visibilityM: 600 });
    expect(res.report.points[2].issues).toEqual(['fog']);
  });

  it.each([
    ['no destination', { ...rider, destination: null }, 'ok', 'no_destination'],
    ['no route stored', rider, null, 'no_route'],
  ] as const)('%s → falls back', async (_n, r, routeKind, reason) => {
    const { service } = make();
    const route = routeKind === 'ok' ? await fixed() : null;
    expect(await service.prepare(r, route, '2026-12-02')).toEqual({ ok: false, reason });
  });

  it('a failed route → falls back with the reason', async () => {
    const { service } = make({ routes: async () => { throw new Error('boom'); } });
    const route = await service.fixRoute(rider);
    expect(await service.prepare(rider, route, '2026-12-02')).toEqual({ ok: false, reason: 'route_failed: boom' });
  });

  it('weather request fails → falls back', async () => {
    const route = await fixed();
    const { service } = make({ fetchPoints: async () => { throw new Error('Open-Meteo 502'); } });
    const res = await service.prepare(rider, route, '2026-12-02');
    expect(res).toEqual({ ok: false, reason: 'weather_failed: Open-Meteo 502' });
  });

  it('forecast has none of the route hours → falls back', async () => {
    const route = await fixed();
    const { service } = make({ fetchPoints: async (pts) => pts.map(() => hours('2026-11-20')) });
    expect(await service.prepare(rider, route, '2026-12-02')).toEqual({ ok: false, reason: 'weather_missing_for_route_hours' });
  });

  it('a night ride crossing midnight reads the next day', async () => {
    const route = await fixed();
    const { service } = make({ fetchPoints: async (pts) => pts.map(() => new Map([...hours('2026-12-02'), ...hours('2026-12-03')])) });
    const res = await service.prepare({ ...rider, leavingTime: '23:50', callTime: '23:20' }, route, '2026-12-02');
    if (!res.ok) throw new Error(res.reason);
    expect(res.report.points.map((p) => p.forecastHour)).toEqual([
      '2026-12-03T00:00', '2026-12-03T00:00', '2026-12-03T00:00', '2026-12-03T00:00', '2026-12-03T00:00',
    ]);
    expect(res.report.points.at(-1)?.arrivalTime).toBe('00:25');
  });
});
