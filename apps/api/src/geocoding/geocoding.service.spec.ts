import { GeocodingService } from './geocoding.service.js';

type Route = (url: URL) => Response;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const ANDHERI_MAPPLS = {
  copResults: {
    subLocality: 'Andheri East',
    locality: 'Andheri',
    city: 'Mumbai',
    district: 'Mumbai Suburban District',
    state: 'Maharashtra',
    pincode: '400069',
    formattedAddress: 'Andheri East, Mumbai, Maharashtra, 400069',
    eLoc: 'ABC123',
    geocodeLevel: 'subLocality',
    confidenceScore: 0.8,
  },
};
const OPEN_METEO_ANDHERI = {
  results: [
    { name: 'Andheri East', latitude: 19.115, longitude: 72.87, admin1: 'Maharashtra', admin2: 'Mumbai City District' },
  ],
};

function service(key: string | null, route: Route) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(`${url.host}${url.pathname}`);
    return route(url);
  });
  const config = { get: (k: string) => (k === 'MAPMYINDIA_API_KEY' ? (key ?? undefined) : undefined) } as never;
  const svc = new GeocodingService(new MapplsAuth(config), new OrsClient(config));
  return { svc, calls };
}

afterEach(() => vi.unstubAllGlobals());

import { pickBestMapplsResult } from './geocoding.service.js';
import { MapplsAuth } from './mappls-auth.js';
import { OrsClient } from './ors.client.js';

describe('pickBestMapplsResult (real Mappls rankings, Nov 30 2026)', () => {
  const r = (geocodeLevel: string, place: string, city: string | undefined, district: string, eLoc: string) => ({
    geocodeLevel, locality: place, city, district, eLoc,
  });
  it('"Bandra West": Mumbai locality beats the Bihar village Mappls ranks first', () => {
    const res = [
      r('village', 'Bandra West', undefined, 'Muzaffarpur District', 'XAHKC4'),
      r('subDistrict', 'Bandra', undefined, 'Muzaffarpur District', '5C8FAT'),
      r('locality', 'Bandra West', 'Mumbai', 'Mumbai Suburban District', 'VXUJRC'),
    ];
    expect(pickBestMapplsResult(res, ['Bandra', 'West'])?.eLoc).toBe('VXUJRC');
  });
  it('"Koramangala": Bengaluru locality beats rural villages', () => {
    const res = [
      r('village', 'Koramangala', undefined, 'Bengaluru Rural District', 'A'),
      r('village', 'Koramangala', undefined, 'Bengaluru South District', 'B'),
      r('locality', 'Koramangala', 'Bengaluru', 'Bengaluru Urban District', 'C'),
    ];
    expect(pickBestMapplsResult(res, ['Koramangala'])?.eLoc).toBe('C');
  });
  it('"Goregaon East": the Mumbai locality beats the town of Goregaon (real Mappls ranking)', () => {
    const town = (e: string) => ({ geocodeLevel: 'city', city: 'Goregaon', district: 'Raigad District', eLoc: e });
    const res = [town('T1'), town('T2'), r('locality', 'Goregaon East', 'Mumbai', 'Mumbai Suburban District', 'UKWAJV'), town('T3')];
    expect(pickBestMapplsResult(res, ['Goregaon', 'East'], 'Goregaon East')?.eLoc).toBe('UKWAJV');
  });

  it('the city the rider named wins over level', () => {
    const res = [r('locality', 'Powai', 'Mumbai', 'Mumbai Suburban District', 'M'), r('village', 'Powai', undefined, 'Tinsukia District', 'T')];
    expect(pickBestMapplsResult(res, ['Powai', 'Tinsukia'])?.eLoc).toBe('T');
  });
});

describe('namesOverlap (plausibility gate)', async () => {
  const { namesOverlap } = await import('./geocoding.service.js');
  it('rejects a result sharing no word with the speech', () => expect(namesOverlap('Milad East', ['MKB Nagar', 'Chennai'])).toBe(false));
  it('tolerates a one-letter STT slip', () => expect(namesOverlap('Milad East', ['Malad East', 'Mumbai'])).toBe(true));
  it('accepts exact matches and ignores direction words', () => {
    expect(namesOverlap('Goregaon East', ['Goregaon East'])).toBe(true);
    expect(namesOverlap('East', ['Anything'])).toBe(true);
  });
});

describe('matchingName', async () => {
  const { matchingName } = await import('./geocoding.service.js');
  it('reads back the field that matches the speech, tolerating "Pawai" for "Powai"', () => {
    expect(matchingName({ subLocality: 'Garib Nagar', locality: 'Powai', city: 'Mumbai' }, 'Pawai')).toEqual({ name: 'Powai', exact: false });
    expect(matchingName({ subLocality: 'Powai', city: 'Mumbai' }, 'Powai')).toEqual({ name: 'Powai', exact: true });
    expect(matchingName({ subLocality: 'Garib Nagar', city: 'Mumbai' }, 'Pawai')).toBeNull();
  });
});

describe('GeocodingService', () => {
  it('uses Mappls geocode + place details coordinates when the key has them', async () => {
    const { svc, calls } = service('k', (u) => {
      if (u.pathname.includes('autosuggest')) return json({ suggestedLocations: [] });
      if (u.host === 'search.mappls.com') {
        expect(u.searchParams.get('access_token')).toBe('k');
        expect(u.searchParams.get('address')).toBe('Andheri East, Mumbai');
        expect(u.searchParams.get('bias')).toBe('1');
        return json(ANDHERI_MAPPLS);
      }
      if (u.host === 'place.mappls.com') {
        expect(u.pathname).toBe('/O2O/entity/place-details/ABC123');
        return json({ eloc: 'ABC123', latitude: 19.1136, longitude: 72.8697 });
      }
      throw new Error(`unexpected ${u}`);
    });
    const r = await svc.geocode('Andheri East', 'Mumbai');
    expect(r).toMatchObject({ label: 'Andheri East, Mumbai', area: 'Andheri East', city: 'Mumbai', latitude: 19.1136, longitude: 72.8697 });
    expect(calls).toContain('search.mappls.com/search/address/geocode');
    expect(calls).toContain('place.mappls.com/O2O/entity/place-details/ABC123');
  });

  it('keeps the Mappls name but takes coordinates from Open-Meteo when coordinates are restricted', async () => {
    const { svc } = service('k', (u) => {
      if (u.host === 'search.mappls.com') return json(ANDHERI_MAPPLS);
      if (u.host === 'place.mappls.com') return json({ eloc: 'ABC123', latitude: 'RESTRICTED', longitude: 'RESTRICTED' });
      if (u.host === 'geocoding-api.open-meteo.com') return json(OPEN_METEO_ANDHERI);
      throw new Error(`unexpected ${u}`);
    });
    const r = await svc.geocode('Andheri East', null);
    expect(r).toMatchObject({ label: 'Andheri East, Mumbai', latitude: 19.115, longitude: 72.87 });
  });

  it('falls back to Open-Meteo entirely when Mappls rejects the key', async () => {
    const { svc, calls } = service('bad', (u) => {
      if (u.host === 'search.mappls.com') return new Response('Access Denied', { status: 401 });
      if (u.host === 'geocoding-api.open-meteo.com') return json(OPEN_METEO_ANDHERI);
      throw new Error(`unexpected ${u}`);
    });
    const r = await svc.geocode('Andheri East', null);
    expect(r?.label).toBe('Andheri East, Mumbai');
    // geocode + autosuggest, each tried once: 401 is not retried.
    expect(calls.filter((c) => c.startsWith('search.mappls.com'))).toHaveLength(2);
  });

  it('repairs a speech-to-text slip with location-biased autosuggest ("Milad East" → "Malad East")', async () => {
    const { svc } = service('k', (u) => {
      if (u.pathname.includes('autosuggest')) {
        return json({
          suggestedLocations: [
            { eLoc: 'MAL123', placeName: 'Malad East', placeAddress: 'Mumbai, Maharashtra, 400097', type: 'LOCALITY' },
          ],
        });
      }
      if (u.host === 'search.mappls.com') {
        return json({ copResults: { locality: 'Indira Nagar', city: 'Mumbai', eLoc: 'IND1', geocodeLevel: 'locality' } });
      }
      if (u.host === 'place.mappls.com') return json({ eloc: 'MAL123', latitude: 19.186, longitude: 72.858 });
      if (u.host === 'geocoding-api.open-meteo.com') return json({ results: [{ name: 'Mumbai', latitude: 19.07, longitude: 72.88, admin1: 'Maharashtra', admin2: 'Mumbai City District' }] });
      throw new Error(`unexpected ${u}`);
    });
    const r = await svc.geocode('Milad East', 'Mumbai');
    expect(r).toMatchObject({ label: 'Malad East, Mumbai', latitude: 19.186, source: 'mappls' });
  });

  it('an exact name in any field beats a fuzzy suggestion elsewhere ("Powai" ≠ "Pawai, MP")', async () => {
    const { svc } = service('k', (u) => {
      if (u.pathname.includes('autosuggest')) {
        return json({ suggestedLocations: [{ eLoc: 'PAW', placeName: 'Pawai', placeAddress: 'Panna, Madhya Pradesh', type: 'VILLAGE' }] });
      }
      if (u.host === 'search.mappls.com') {
        return json({ copResults: { subSubLocality: 'Hiranandani Gardens', subLocality: 'Powai', city: 'Mumbai', eLoc: 'POW', geocodeLevel: 'subSubLocality' } });
      }
      if (u.host === 'place.mappls.com') return json({ eloc: 'POW', latitude: 19.118, longitude: 72.906 });
      if (u.host === 'geocoding-api.open-meteo.com') return json({ results: [{ name: 'Mumbai', latitude: 19.07, longitude: 72.88, admin2: 'Mumbai City District' }] });
      throw new Error(`unexpected ${u}`);
    });
    expect((await svc.geocode('Powai', 'Mumbai'))?.label).toBe('Powai, Mumbai');
  });

  it('treats Mappls 204 as no match and tries the fallback', async () => {
    const { svc } = service('k', (u) => {
      if (u.host === 'search.mappls.com') return new Response(null, { status: 204 });
      if (u.host === 'geocoding-api.open-meteo.com') return json({});
      throw new Error(`unexpected ${u}`);
    });
    expect(await svc.geocode('Qwertyuiop', null)).toBeNull();
  });

  it('works with no key at all (Open-Meteo only)', async () => {
    const { svc, calls } = service(null, (u) => {
      if (u.host === 'geocoding-api.open-meteo.com') return json(OPEN_METEO_ANDHERI);
      throw new Error(`unexpected ${u}`);
    });
    expect((await svc.geocode('Andheri East', null))?.latitude).toBe(19.115);
    expect(calls.every((c) => c.startsWith('geocoding-api.open-meteo.com'))).toBe(true);
  });
});
