import { afterEach, describe, expect, it, vi } from 'vitest';
import { UpstreamError } from '../common/http.js';
import { decodePolyline, encodePolyline, samplePoints, timedVertices } from '../route/route-sampler.js';
import { OrsClient, orsReason, pickPelias, toMapplsShape } from './ors.client.js';

const config = (env: Record<string, string>) => ({ get: (k: string) => env[k] }) as never;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function stubFetch(handler: (url: URL, init: RequestInit) => Response) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return handler(url, init);
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

// Pelias answer for "Koramangala, Bengaluru" (HeiGIT, 2 Dec 2026): the village ranks first.
const KORAMANGALA = [
  { geometry: { coordinates: [77.7516, 13.29284] }, properties: { name: 'Koramangala', label: 'Koramangala, KA, India', layer: 'locality', confidence: 0.6, locality: 'Koramangala', county: 'Bangalore Rural', region: 'Karnataka' } },
  { geometry: { coordinates: [77.623262, 12.930265] }, properties: { name: 'Koramangala', label: 'Koramangala, Bangalore, KA, India', layer: 'neighbourhood', confidence: 1, neighbourhood: 'Koramangala', locality: 'Bangalore', borough: 'South Bangalore', county: 'Bangalore', region: 'Karnataka' } },
] as const;

describe('openrouteservice (HeiGIT)', () => {
  it('directions: api.heigit.org, driving-car, alternatives, key in the Authorization header', async () => {
    const coords: Array<[number, number]> = [[12.9352, 77.6245], [12.94, 77.65], [12.95, 77.68], [12.9569, 77.7011]];
    const calls = stubFetch(() =>
      json({ routes: [{ summary: { distance: 11600, duration: 1010 }, geometry: encodePolyline(coords), segments: [{ steps: [{ distance: 6000, duration: 600, way_points: [0, 2] }, { distance: 5600, duration: 410, way_points: [2, 3] }, { distance: 0, duration: 0, way_points: [3, 3] }] }] }] }),
    );
    const ors = new OrsClient(config({ OPENROUTESERVICE_API_KEY: 'ors-key' }));
    const [route] = await ors.routes({ latitude: 12.9352, longitude: 77.6245 }, { latitude: 12.9569, longitude: 77.7011 });
    expect(calls[0].url.href).toBe('https://api.heigit.org/openrouteservice/v2/directions/driving-car/json');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('ors-key');
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ coordinates: [[77.6245, 12.9352], [77.7011, 12.9569]], alternative_routes: { target_count: 3 } });
    expect(route.duration).toBe(1010);
    // Steps carry their own slice of the geometry, so the sampler times them per step.
    expect(decodePolyline(route.legs![0].steps![0].geometry!)).toEqual(coords.slice(0, 3));
    expect(samplePoints(timedVertices(route)).map((p) => p.offsetMin)).toEqual([0, 10, 17]);
  });

  it('a rejected request throws with the provider reason, never the key', async () => {
    stubFetch(() => json({ error: { code: 2003, message: 'Parameter value invalid' } }, 400));
    const ors = new OrsClient(config({ OPENROUTESERVICE_API_KEY: 'ors-key' }));
    await expect(ors.routes({ latitude: 1, longitude: 2 }, { latitude: 3, longitude: 4 })).rejects.toThrow('openrouteservice driving-car HTTP 400: Parameter value invalid');
    expect(orsReason(new UpstreamError('x', 403, '{"error":"Access to this API has been disallowed"}'))).toBe('HTTP 403: Access to this API has been disallowed');
  });

  it('geocode re-ranks Pelias: the city neighbourhood beats a same-named village', async () => {
    const calls = stubFetch(() => json({ features: KORAMANGALA }));
    const ors = new OrsClient(config({ OPENROUTESERVICE_API_KEY: 'ors-key' }));
    const loc = await ors.geocode('Koramangala', 'Bengaluru', { latitude: 12.97, longitude: 77.59 });
    expect(loc).toMatchObject({ label: 'Koramangala, Bengaluru', area: 'Koramangala', latitude: 12.930265, longitude: 77.623262, source: 'ors' });
    const u = calls[0].url;
    expect(u.pathname).toBe('/pelias/v1/search');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ text: 'Koramangala, Bengaluru', 'boundary.country': 'IN', 'focus.point.lat': '12.9700' });
  });

  it('geocode returns nothing rather than a place in another city', () => {
    expect(pickPelias([KORAMANGALA[0]] as never, 'Koramangala', 'Bengaluru')).toBeNull();
  });

  const feature = (name: string, extra: Record<string, unknown>) => ({ geometry: { coordinates: [77, 28] }, properties: { name, confidence: 0.8, layer: 'locality', ...extra } });

  it('review round 4: never a place the rider did not name', () => {
    // Milad East → only "Mumbai" comes back; Whitefield → only nearby Marathahalli.
    expect(pickPelias([feature('Mumbai', { locality: 'Mumbai', region: 'Maharashtra' })] as never, 'Milad East', 'Mumbai')).toBeNull();
    expect(pickPelias([feature('Marathahalli', { locality: 'Bangalore' })] as never, 'Whitefield', 'Bengaluru')).toBeNull();
    // A one-letter speech-to-text slip is still the same place.
    expect(pickPelias([feature('Malad East', { locality: 'Mumbai' })] as never, 'Milad East', 'Mumbai')?.area).toBe('Malad East');
    // Nothing distinctive spoken: no guess.
    expect(pickPelias([feature('East Delhi', { locality: 'Delhi' })] as never, 'East', 'Delhi')).toBeNull();
  });

  it('review round 4: city aliases (Gurgaon = Gurugram, New Delhi = Delhi, Bombay = Mumbai), but Rural stays distinct', () => {
    expect(pickPelias([feature('DLF Phase 3', { locality: 'Gurgaon', region: 'Haryana' })] as never, 'DLF Phase 3', 'Gurugram')?.area).toBe('DLF Phase 3');
    expect(pickPelias([feature('Lajpat Nagar', { locality: 'New Delhi', region: 'Delhi' })] as never, 'Lajpat Nagar', 'Delhi')?.area).toBe('Lajpat Nagar');
    expect(pickPelias([feature('Andheri East', { locality: 'Mumbai' })] as never, 'Andheri East', 'Bombay')?.area).toBe('Andheri East');
    expect(pickPelias([feature('Koramangala', { county: 'Bangalore Rural' })] as never, 'Koramangala', 'Bengaluru')).toBeNull();
  });

  it('reverse: neighbourhood, else area (borough), else street; null on failure', async () => {
    stubFetch(() => json({ features: [{ properties: { name: 'Citrus Hotels', neighbourhood: 'Bellanduru', borough: 'Mahadevapura', street: null } }] }));
    const ors = new OrsClient(config({ OPENROUTESERVICE_API_KEY: 'ors-key' }));
    expect(await ors.locality({ latitude: 12.92, longitude: 77.67 })).toBe('Bellanduru');
    stubFetch(() => json({ features: [{ properties: { name: 'x', borough: 'East Bangalore', street: 'Rustum Bagh 5th Cross Road' } }] }));
    expect(await ors.locality({ latitude: 12.95, longitude: 77.64 })).toBe('East Bangalore');
    stubFetch(() => json({ error: 'quota' }, 429));
    expect(await ors.locality({ latitude: 12.95, longitude: 77.64 })).toBeNull();
    expect(await new OrsClient(config({})).locality({ latitude: 1, longitude: 2 })).toBeNull();
  });

  it('route shape: an incomplete route is dropped', () => {
    expect(toMapplsShape({ summary: { duration: 10 } })).toBeNull();
  });
});
