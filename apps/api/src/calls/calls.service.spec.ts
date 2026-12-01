import { Types } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';
import type { Forecast } from '../weather/forecast.types.js';
import { CallsService } from './calls.service.js';

const DAY = '2026-12-02';
// 06:30 IST, before the 08:30 departure.
const NOW = new Date('2026-12-02T01:00:00Z');

const forecast: Forecast = {
  source: 'open-meteo',
  resolution: 'hourly',
  fetchedAt: NOW.toISOString(),
  latitude: 12.93,
  longitude: 77.62,
  current: null,
  hourly: Array.from({ length: 48 }, (_, i) => ({
    time: `${i < 24 ? DAY : '2026-12-03'}T${String(i % 24).padStart(2, '0')}:00`,
    temperatureC: 24,
    apparentTemperatureC: 25,
    precipitationProbability: 5,
    precipitationMm: 0,
    weatherCode: 1,
  })),
  daily: [],
};

const loc = (label: string, lat: number, lon: number) => ({ label, formattedAddress: label, latitude: lat, longitude: lon, city: 'Bengaluru' });
const rider = {
  _id: new Types.ObjectId(),
  phone: '+919000000001',
  language: 'hinglish',
  location: loc('Koramangala, Bengaluru', 12.9352, 77.6245),
  destination: loc('Marathahalli, Bengaluru', 12.9569, 77.7011),
  leavingTime: '08:30',
  callTime: '08:00',
  returnTime: null,
  answeredCallCount: 9,
  pendingApology: false,
};

const rainReport = {
  provider: 'mappls',
  departureDay: DAY,
  leavingTime: '08:30',
  points: [
    { index: 0, point: { latitude: 12.93, longitude: 77.62, offsetMin: 0, locality: 'Koramangala', kind: 'start' }, forecastHour: `${DAY}T09:00`, periodHour: `${DAY}T09:00`, arrivalTime: '08:30', weather: null, overridden: false, issues: [] },
    { index: 1, point: { latitude: 12.95, longitude: 77.68, offsetMin: 20, locality: 'Bellandur', kind: 'via' }, forecastHour: `${DAY}T09:00`, periodHour: `${DAY}T09:00`, arrivalTime: '08:50', weather: null, overridden: false, issues: ['rain'] },
  ],
  segments: [{ issue: 'rain', fromIndex: 1, toIndex: 1, fromLocality: 'Bellandur', toLocality: 'Bellandur', fromTime: '08:50', toTime: '08:50' }],
  spoken: [{ issue: 'rain', fromIndex: 1, toIndex: 1, fromLocality: 'Bellandur', toLocality: 'Bellandur', fromTime: '08:50', toTime: '08:50' }],
  carryRaincoat: true,
};

function make(prepare: () => Promise<unknown>, log?: { existing: Record<string, unknown>; updated: Record<string, unknown> }) {
  const phraser = { phrase: vi.fn(async (s: unknown) => ({ ...(s as object), phrasedBy: 'llm' })) };
  const routes = { prepare: vi.fn(prepare), fixRoute: vi.fn() };
  const schedules = { findByRider: vi.fn(async () => ({ route: { status: 'ok' } })), markDispatched: vi.fn() };
  const riders = { applyOutcome: vi.fn(async () => undefined) };
  const conversations = { markEnded: vi.fn(async () => undefined) };
  const update = vi.fn();
  const logModel = {
    findOne: () => ({ exec: async () => log?.existing ?? null }),
    findOneAndUpdate: (_f: unknown, u: unknown) => ({ exec: async () => (update(u), log?.updated ?? null) }),
  };
  const forecasts = { getForCall: async () => ({ ok: true, forecast, attempts: ['open-meteo:ok'] }) };
  const service = new CallsService(
    logModel as never, riders as never, forecasts as never, {} as never, {} as never, phraser as never,
    schedules as never, conversations as never, routes as never,
  );
  return { service, phraser, routes, riders, update, conversations };
}

describe('daily call with route weather', () => {
  it('uses the route body as a template (no LLM re-wording) and keeps no coordinates in the report', async () => {
    const { service, phraser } = make(async () => ({ ok: true, report: rainReport }));
    const res = await service.dryRun(rider as never, { now: NOW, phrase: true });
    if (!res.ok) throw new Error(res.reason);
    expect(res.script.body).toBe('Bellandur के पास, करीब पौने नौ बजे, बारिश हो सकती है। Raincoat और bag का rain cover साथ रखिए।');
    expect(res.script.fullText).toBe(`Hi. ${res.script.body} शुभ यात्रा!`);
    expect(phraser.phrase).not.toHaveBeenCalled();
    expect(res.routeReport).toMatchObject({ used: true, provider: 'mappls', carryRaincoat: true });
    expect(JSON.stringify(res.routeReport)).not.toMatch(/latitude|longitude/);
  });

  it('a route fallback keeps the old location-only advice (and its LLM wording)', async () => {
    const { service, phraser } = make(async () => ({ ok: false, reason: 'route_stale' }));
    const res = await service.dryRun(rider as never, { now: NOW, phrase: true });
    if (!res.ok) throw new Error(res.reason);
    expect(res.routeReport).toEqual({ used: false, reason: 'route_stale' });
    expect(phraser.phrase).toHaveBeenCalledTimes(1);
  });

  it('a crash in route code never costs the rider the call: location-only advice', async () => {
    const { service } = make(async () => {
      throw new RangeError('Invalid HH:mm time: undefined');
    });
    const res = await service.dryRun(rider as never, { now: NOW });
    if (!res.ok) throw new Error(res.reason);
    expect(res.routeReport).toEqual({ used: false, reason: 'route_error: Invalid HH:mm time: undefined' });
    expect(res.script.body).toBe('आज कुछ लेने की ज़रूरत नहीं। 25 degree, बारिश नहीं। आराम से निकलिए।');
  });

  it('after today\'s departure, the dry run shows tomorrow\'s call', async () => {
    const { service, routes } = make(async () => ({ ok: false, reason: 'x' }));
    await service.dryRun(rider as never, { now: new Date('2026-12-02T05:00:00Z') }); // 10:30 IST
    expect((routes.prepare.mock.calls[0] as unknown[])[2]).toBe('2026-12-03');
  });
});

describe('dry run day for a departure after midnight', () => {
  it('passes the call day (not the departure day) to route weather', async () => {
    const { service, routes } = make(async () => ({ ok: false, reason: 'x' }));
    // 22:00 IST on 1 Dec; call 23:50, departure 00:20 → departs 2 Dec, called 1 Dec.
    await service.dryRun({ ...rider, leavingTime: '00:20', callTime: '23:50' } as never, { now: new Date('2026-12-01T16:30:00Z') });
    expect((routes.prepare.mock.calls[0] as unknown[])[2]).toBe('2026-12-01');
  });
});

describe('Exotel status → outcome (1 Dec test call)', () => {
  it('an answered call with ConversationDuration 0 is not a ring-out', async () => {
    const id = new Types.ObjectId();
    const t0 = new Date('2026-12-01T17:31:10Z');
    const existing = {
      _id: id, id: String(id), purpose: 'daily', noHello: false, status: 'answered', providerCallSid: 'CA1',
      transcript: [{ role: 'rider', text: 'Hello', at: t0 }, { role: 'event', text: 'hangup', at: new Date(t0.getTime() + 12_000) }],
    };
    const { service, riders, update, conversations } = make(async () => ({ ok: false, reason: 'x' }), {
      existing,
      updated: { _id: id, riderId: rider._id, endedAt: new Date() },
    });
    await service.handleProviderStatus({ CustomField: String(id), Status: 'completed', ConversationDuration: '0', Legs: [{ OnCallDuration: 32 }] });
    expect(update.mock.calls[0][0]).toMatchObject({ $set: { outcome: 'listened', talkSeconds: 32, status: 'completed' } });
    expect(riders.applyOutcome).toHaveBeenCalledWith(rider._id, 'listened');
    expect(conversations.markEnded).toHaveBeenCalled();
  });

  it('nobody answered: still a ring-out', async () => {
    const id = new Types.ObjectId();
    const existing = { _id: id, id: String(id), purpose: 'daily', noHello: false, status: 'dialed', transcript: [] };
    const { service, riders } = make(async () => ({ ok: false, reason: 'x' }), { existing, updated: { _id: id, riderId: rider._id } });
    await service.handleProviderStatus({ CustomField: String(id), Status: 'no-answer' });
    expect(riders.applyOutcome).toHaveBeenCalledWith(rider._id, 'ring_out');
  });
});
