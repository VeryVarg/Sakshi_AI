import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fetchWithRetry, UpstreamError } from '../common/http.js';

export interface GeocodedLocation {
  /** Short read-back label: "Andheri East, Mumbai". */
  label: string;
  /** The area name alone, for "Accha, aap Andheri East mein rehte hain". */
  area: string;
  formattedAddress: string;
  latitude: number;
  longitude: number;
  city: string | null;
  /** Who resolved the name and who supplied the coordinates. */
  source?: 'mappls' | 'mappls+open-meteo' | 'open-meteo';
}

/** Mappls Geocoding API result (copResults item). Field names as documented. */
interface MapplsAddress {
  houseNumber?: string;
  houseName?: string;
  poi?: string;
  street?: string;
  subSubLocality?: string;
  subLocality?: string;
  locality?: string;
  village?: string;
  subDistrict?: string;
  district?: string;
  city?: string;
  state?: string;
  pincode?: string;
  formattedAddress?: string;
  eLoc?: string;
  geocodeLevel?: string;
  confidenceScore?: number;
}

/** Mappls Autosuggest suggestedLocations item (fields as documented). */
interface MapplsSuggestion {
  eLoc?: string;
  placeName?: string;
  placeAddress?: string;
  type?: string;
}

const AREA_TYPES = new Set(['SUB_SUB_LOCALITY', 'SUB_LOCALITY', 'LOCALITY', 'VILLAGE', 'CITY']);

interface OpenMeteoPlace {
  name: string;
  latitude: number;
  longitude: number;
  admin1?: string;
  admin2?: string;
  admin3?: string;
}

const MAPPLS_GEOCODE_URL = 'https://search.mappls.com/search/address/geocode';
const MAPPLS_PLACE_DETAILS_URL = 'https://place.mappls.com/O2O/entity/place-details';
const MAPPLS_AUTOSUGGEST_URL = 'https://search.mappls.com/search/places/autosuggest/json';
const OPEN_METEO_GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';
/** After Place Details returns no coordinates (premium subtemplate off), skip it for this long. */
const COORDS_UNAVAILABLE_RECHECK_MS = 60 * 60_000;

/** Commuters live in towns: neighbourhood-level matches beat villages and sub-districts. */
const LEVEL_RANK: Record<string, number> = {
  subSubLocality: 3, subLocality: 3, locality: 3,
  street: 2, poi: 2, houseNumber: 2, houseName: 2, city: 2,
  village: 0, subDistrict: 0, district: 0, state: 0, pincode: 0,
};

const IGNORED_TOKENS = new Set(['east', 'west', 'north', 'south', 'nagar', 'road', 'colony', 'sector', 'the', 'new', 'old']);

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

const tokens = (s: string) =>
  canonicalCity(s)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 3 && !IGNORED_TOKENS.has(t));

/**
 * Plausibility gate: a result must share a distinctive word with what the
 * rider said, allowing one-letter speech-to-text slips ("Milad" ~ "Malad").
 * Stops "Milad East" from being read back as "MKB Nagar, Chennai".
 */
export function namesOverlap(spoken: string, candidateNames: Array<string | undefined | null>): boolean {
  const said = tokens(spoken);
  if (!said.length) return true;
  const theirs = candidateNames.filter((n): n is string => Boolean(n)).flatMap(tokens);
  return said.some((a) => theirs.some((b) => a === b || (a.length >= 4 && b.length >= 4 && levenshtein(a, b) <= 1)));
}

/**
 * The result's name field that matches what the rider said: exactly, or with
 * a one-letter slip per word ("Pawai" ≈ "Powai"). This is what Sakshi reads
 * back, rather than a more specific but unrelated sub-area name.
 */
export function matchingName(r: MapplsAddress, spoken: string, allowFuzzy = true): { name: string; exact: boolean } | null {
  const target = canonicalCity(spoken.replace(/,.*$/, ''));
  const said = tokens(target);
  const fields = [r.subSubLocality, r.subLocality, r.locality, r.village, r.poi].filter((f): f is string => Boolean(f?.trim()));
  const exact = fields.find((f) => canonicalCity(f) === target);
  if (exact) return { name: exact, exact: true };
  if (!allowFuzzy || !said.length) return null;
  const fuzzy = fields.find((f) => {
    const theirs = tokens(f);
    return theirs.length === said.length && said.every((a, i) => a === theirs[i] || (a.length >= 4 && levenshtein(a, theirs[i]) <= 1));
  });
  return fuzzy ? { name: fuzzy, exact: false } : null;
}

/**
 * Mappls ranks rural namesakes first ("Bandra West" → a village in Bihar,
 * "Powai" → Assam). Re-rank its top results: the city the rider named,
 * then an urban match level, then having a city at all, then Mappls' order.
 */
/**
 * Fuzzy name matching ("Pawai" ≈ "Powai") is only safe inside a known service
 * area: across all of India a one-letter neighbour is often a different real
 * place ("Goregaon" vs "Gorigaon, Madhya Pradesh"). So it needs `cityHint`.
 */
export function pickBestMapplsResult(results: MapplsAddress[], cityWords: string[], spokenArea = '', allowFuzzy = false): MapplsAddress | null {
  const wanted = cityWords.map((w) => canonicalCity(w)).filter((w) => w.length > 2);
  const spoken = canonicalCity(spokenArea.replace(/,.*$/, ''));
  const score = (r: MapplsAddress) => {
    const areaName = canonicalCity(firstOf(r.subSubLocality, r.subLocality, r.locality, r.village, r.poi) ?? '');
    const place = [r.city, r.district, r.state].filter(Boolean).map((v) => canonicalCity(v!)).join(' ');
    // A word only counts as a city hint if it is not part of the spoken area itself
    // ("Goregaon East" must not prefer the town of Goregaon because of "Goregaon").
    const cityMatch = wanted.some((w) => place.includes(w) && !spoken.split(' ').includes(w)) ? 10 : 0;
    // The rider's area name ("Goregaon East", or "Powai" heard as "Pawai") beats a partial one.
    const m = spokenArea ? matchingName(r, spokenArea, allowFuzzy) : null;
    const exact = spoken && areaName === spoken ? 5 : m ? (m.exact ? 5 : 4) : 0;
    return cityMatch + exact + (LEVEL_RANK[r.geocodeLevel ?? ''] ?? 1) + (r.city ? 1 : 0);
  };
  let best: MapplsAddress | null = null;
  let bestScore = -Infinity;
  for (const r of results) {
    if (!r.eLoc) continue;
    // Implausible: shares no word with what the rider said.
    if (spokenArea && !namesOverlap(spokenArea.replace(/,.*$/, ''), [r.subSubLocality, r.subLocality, r.locality, r.village, r.poi, r.street, r.city])) continue;
    const sc = score(r);
    if (sc > bestScore) {
      best = r;
      bestScore = sc;
    }
  }
  return best;
}

/**
 * Turns the rider's spoken area ("Andheri East") into a read-back label and
 * coordinates for the forecast, restricted to India.
 *
 * 1. MapmyIndia (Mappls) Geocoding resolves the spoken area to an eLoc plus
 *    clean address parts (locality, city). It understands Indian
 *    neighbourhood names well.
 * 2. Mappls Place Details turns the eLoc into latitude/longitude. That field
 *    is a premium "Location Coordinates" subtemplate. If the key does not
 *    have it, coordinates come from Open-Meteo's geocoder, steered by the
 *    area and city Mappls resolved.
 * 3. If Mappls is unavailable (no key, 401/403, outage), Open-Meteo handles
 *    the whole lookup.
 *
 * Sakshi always reads the result back for the rider to confirm.
 */
@Injectable()
export class GeocodingService implements OnModuleInit {
  private readonly logger = new Logger(GeocodingService.name);
  private readonly mapplsKey: string | null;
  private coordsUnavailableUntil = 0;
  private biasPoint: Promise<{ latitude: number; longitude: number } | null> | null = null;
  /** Riders in one pilot city repeat the same areas: cache resolved places for 24 h. */
  private readonly cache = new Map<string, { value: GeocodedLocation; expiresAt: number }>();

  constructor(config: ConfigService) {
    this.mapplsKey = config.get<string>('MAPMYINDIA_API_KEY')?.trim() || null;
  }

  onModuleInit() {
    if (!this.mapplsKey) {
      this.logger.warn('MAPMYINDIA_API_KEY is not set: area lookup uses the Open-Meteo fallback only (coarser for Indian neighbourhoods).');
    }
  }

  /** Returns null when the place cannot be resolved; never throws for a bad address. */
  async geocode(spokenPlace: string, cityHint?: string | null): Promise<GeocodedLocation | null> {
    const place = spokenPlace.trim();
    if (!place) return null;
    const key = `${place.toLowerCase().replace(/\s+/g, ' ')}|${(cityHint ?? '').toLowerCase()}`;
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.value;

    let result: GeocodedLocation | null = null;
    if (this.mapplsKey) result = await this.mapplsGeocode(place, cityHint ?? null);
    result ??= await this.fallbackGeocode(place, cityHint);
    if (result) {
      this.cache.set(key, { value: result, expiresAt: Date.now() + 24 * 3_600_000 });
      while (this.cache.size > 2000) this.cache.delete(this.cache.keys().next().value!);
    }
    return result;
  }

  // ------------------------------------------------------------------ Mappls

  private async mapplsGeocode(place: string, cityHint: string | null): Promise<GeocodedLocation | null> {
    const query = cityHint && !place.toLowerCase().includes(cityHint.toLowerCase()) ? `${place}, ${cityHint}` : place;
    // Speculatively start the key-less coordinate lookup in parallel with Mappls,
    // so a key without the coordinates subtemplate does not add a second round-trip.
    const speculative = Date.now() < this.coordsUnavailableUntil ? this.fallbackGeocode(place, cityHint) : null;
    speculative?.catch(() => null);

    const url = new URL(MAPPLS_GEOCODE_URL);
    url.searchParams.set('address', query);
    url.searchParams.set('itemCount', '5');
    url.searchParams.set('bias', '1'); // urban
    url.searchParams.set('access_token', this.mapplsKey!);

    // Autosuggest runs in parallel: it is fuzzy and location-biased, so it repairs
    // speech-to-text slips ("Milad East" → "Malad East") that the geocoder cannot.
    const suggestion = this.mapplsSuggest(place, cityHint);
    const body = await this.mapplsGet<{ copResults?: MapplsAddress | MapplsAddress[] }>(url, 'geocode');
    const results = body?.copResults ? (Array.isArray(body.copResults) ? body.copResults : [body.copResults]) : [];
    const geocoded = pickBestMapplsResult(results, [cityHint ?? '', ...place.split(/[\s,]+/)], place, Boolean(cityHint));
    // The name field matching what the rider said, in ANY field and allowing a one-letter slip
    // ("Powai" can sit under "Hiranandani Gardens"; STT may write it "Pawai").
    const exactName = geocoded ? matchingName(geocoded, place, Boolean(cityHint))?.name : undefined;
    // The fuzzy suggestion is only for repairing a slip: never when the geocoder matched exactly,
    // and only inside the city the rider named (no "Pawai, Madhya Pradesh" for "Powai, Mumbai").
    const suggestedRaw = exactName ? null : await suggestion;
    const suggested =
      suggestedRaw && cityHint && !canonicalCity(`${suggestedRaw.placeAddress ?? ''}`).includes(canonicalCity(cityHint)) ? null : suggestedRaw;

    let eLoc: string;
    let area: string;
    let city: string | null;
    let formattedAddress: string;
    if (suggested?.eLoc && suggested.placeName) {
      const parts = (suggested.placeAddress ?? '').split(',').map((p) => p.trim()).filter((p) => p && !/\d/.test(p));
      eLoc = suggested.eLoc;
      area = suggested.placeName;
      city = cleanDistrict(parts[0] ?? null);
      formattedAddress = [suggested.placeName, suggested.placeAddress].filter(Boolean).join(', ');
    } else if (geocoded?.eLoc) {
      eLoc = geocoded.eLoc;
      area = exactName ?? firstOf(geocoded.subLocality, geocoded.locality, geocoded.village, geocoded.subSubLocality, geocoded.poi, geocoded.city, geocoded.district) ?? place;
      city = cleanDistrict(firstOf(geocoded.city, geocoded.district));
      formattedAddress = geocoded.formattedAddress ?? area;
    } else {
      return null;
    }
    const label = city && city.toLowerCase() !== area.toLowerCase() ? `${area}, ${city}` : area;

    const mapplsCoords = await this.mapplsCoordinates(eLoc);
    // Use the speculative result if it landed in the same city Mappls resolved; else a targeted lookup.
    const spec = speculative ? await speculative : null;
    const specMatches = spec && city && spec.city && canonicalCity(spec.city).includes(canonicalCity(city));
    const coords = mapplsCoords ?? (specMatches ? spec : await this.openMeteoCoordinates(area, city));
    if (!coords) {
      this.logger.warn(`Mappls resolved "${label}" but no coordinates were found for it`);
      return null;
    }

    return {
      label,
      area,
      formattedAddress,
      latitude: coords.latitude,
      longitude: coords.longitude,
      city,
      source: mapplsCoords ? 'mappls' : 'mappls+open-meteo',
    };
  }

  /** Best plausible area suggestion from Mappls Autosuggest, biased to the pilot city when set. */
  private async mapplsSuggest(place: string, cityHint: string | null): Promise<MapplsSuggestion | null> {
    const url = new URL(MAPPLS_AUTOSUGGEST_URL);
    url.searchParams.set('query', place.slice(0, 45)); // documented max length
    const bias = cityHint ? await this.cityBiasPoint(cityHint) : null;
    if (bias) url.searchParams.set('location', `${bias.latitude.toFixed(4)},${bias.longitude.toFixed(4)}`);
    url.searchParams.set('access_token', this.mapplsKey!);
    const body = await this.mapplsGet<{ suggestedLocations?: MapplsSuggestion[] }>(url, 'autosuggest');
    const spoken = place.replace(/,.*$/, '');
    return (
      body?.suggestedLocations?.find(
        (s) => s.eLoc && s.placeName && AREA_TYPES.has(s.type ?? '') && namesOverlap(spoken, [s.placeName]),
      ) ?? null
    );
  }

  /** Coordinates of the pilot city, used to bias suggestions. Resolved once. */
  private cityBiasPoint(city: string) {
    this.biasPoint ??= this.fallbackGeocode(city, city).then((c) => (c ? { latitude: c.latitude, longitude: c.longitude } : null));
    return this.biasPoint;
  }

  /** Place Details → coordinates. Null when the key lacks the premium coordinates subtemplate. */
  private async mapplsCoordinates(eLoc: string): Promise<{ latitude: number; longitude: number } | null> {
    if (Date.now() < this.coordsUnavailableUntil) return null;
    const url = new URL(`${MAPPLS_PLACE_DETAILS_URL}/${encodeURIComponent(eLoc)}`);
    url.searchParams.set('access_token', this.mapplsKey!);
    const body = await this.mapplsGet<{ latitude?: unknown; longitude?: unknown }>(url, 'place-details');
    const latitude = Number(body?.latitude);
    const longitude = Number(body?.longitude);
    if (Number.isFinite(latitude) && Number.isFinite(longitude) && (latitude !== 0 || longitude !== 0)) {
      return { latitude, longitude };
    }
    if (body) {
      // 200 without coordinates: the key lacks the premium subtemplate. Stop paying the round-trip.
      this.coordsUnavailableUntil = Date.now() + COORDS_UNAVAILABLE_RECHECK_MS;
      this.logger.warn('Mappls Place Details returned no coordinates (Location Coordinates subtemplate not enabled); using Open-Meteo for coordinates');
    }
    return null;
  }

  /** GET a Mappls endpoint. Null on 204 (no match) or any failure; never logs the key. */
  private async mapplsGet<T>(url: URL, api: string): Promise<T | null> {
    try {
      const res = await fetchWithRetry(url, { headers: { Accept: 'application/json' } }, { timeoutMs: 3000, retries: 1 });
      if (res.status === 204) return null;
      return (await res.json()) as T;
    } catch (err) {
      const status = err instanceof UpstreamError ? err.status : null;
      if (status === 401 || status === 403) {
        // Key problem (restricted, wrong, or over its daily/hourly limit): say so loudly.
        this.logger.error(
          `Mappls ${api} rejected the key (HTTP ${status}${status === 403 ? ': transaction limit' : ': unauthorised or restricted'}). Using Open-Meteo fallback.`,
        );
      } else {
        this.logger.warn(`Mappls ${api} failed${status ? ` (HTTP ${status})` : ''}: ${err instanceof Error ? err.message : err}`);
      }
      return null;
    }
  }

  // --------------------------------------------------------------- Open-Meteo

  /** Coordinates for a place Mappls already identified (area + city). */
  private async openMeteoCoordinates(area: string, city: string | null) {
    const hit = await this.fallbackGeocode(area, city);
    if (hit) return { latitude: hit.latitude, longitude: hit.longitude };
    return city ? this.fallbackGeocode(city, city).then((c) => (c ? { latitude: c.latitude, longitude: c.longitude } : null)) : null;
  }

  /**
   * Key-less geocoder (Open-Meteo, GeoNames data). Coarser for Indian
   * neighbourhoods, so it tries the phrase, then without a direction suffix,
   * then without the last word (often the city), and prefers results in the
   * city the rider named.
   */
  async fallbackGeocode(spokenPlace: string, cityHint?: string | null): Promise<GeocodedLocation | null> {
    const words = spokenPlace.replace(/[,.]/g, ' ').split(/\s+/).filter(Boolean);
    if (!words.length) return null;
    const hints = [cityHint, ...words].filter((w): w is string => Boolean(w)).map(canonicalCity);
    const queries = [
      words.join(' '),
      words.filter((w) => !DIRECTIONS.includes(w.toLowerCase())).join(' '),
      words.slice(0, -1).join(' '),
      words[0],
    ].filter((q, i, all) => q && all.indexOf(q) === i);

    // Fire every candidate query at once (latency), then take the first acceptable one in priority order.
    const batches = await Promise.all(
      queries.map(async (q) => {
        const url = new URL(OPEN_METEO_GEOCODE_URL);
        url.searchParams.set('name', q);
        url.searchParams.set('countryCode', 'IN');
        url.searchParams.set('count', '10');
        url.searchParams.set('language', 'en');
        try {
          const res = await fetchWithRetry(url, {}, { timeoutMs: 3000, retries: 1 });
          return ((await res.json()) as { results?: OpenMeteoPlace[] }).results ?? [];
        } catch (err) {
          this.logger.warn(`Open-Meteo geocoding failed: ${err instanceof Error ? err.message : err}`);
          return [];
        }
      }),
    );

    for (const results of batches) {
      if (!results.length) continue;
      const inCity = results.find((r) =>
        hints.some((h) => [r.admin2, r.admin1, r.admin3].some((a) => a && canonicalCity(a).includes(h))),
      );
      // Without a city match, only trust an unambiguous name.
      const pick = inCity ?? (results.length === 1 || !cityHint ? results[0] : null);
      if (!pick || !namesOverlap(words.join(' '), [pick.name])) continue;
      const city = cleanDistrict(pick.admin2 ?? pick.admin1 ?? null);
      return {
        label: city && city !== pick.name ? `${pick.name}, ${city}` : pick.name,
        area: pick.name,
        formattedAddress: [pick.name, pick.admin2, pick.admin1, 'India'].filter(Boolean).join(', '),
        latitude: pick.latitude,
        longitude: pick.longitude,
        city,
        source: 'open-meteo',
      };
    }
    return null;
  }
}

function firstOf(...values: Array<string | undefined>): string | null {
  return values.map((v) => v?.trim()).find((v): v is string => Boolean(v)) ?? null;
}

const DIRECTIONS = ['east', 'west', 'north', 'south', 'purv', 'paschim'];
const CITY_ALIASES: Record<string, string> = {
  bangalore: 'bengaluru', bombay: 'mumbai', gurgaon: 'gurugram', calcutta: 'kolkata', madras: 'chennai',
  poona: 'pune', 'new delhi': 'delhi', noida: 'gautam buddha nagar',
};

function canonicalCity(s: string): string {
  const t = s.toLowerCase().trim();
  return CITY_ALIASES[t] ?? t;
}

/** "Mumbai City District" → "Mumbai", "Bengaluru Urban" → "Bengaluru". */
function cleanDistrict(s: string | null): string | null {
  if (!s) return null;
  return s.replace(/\s+(City District|Suburban District|District|Urban|Rural|Division)$/i, '').trim();
}
