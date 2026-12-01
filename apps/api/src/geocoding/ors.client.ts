import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fetchWithRetry, redactUpstream, UpstreamError } from '../common/http.js';
import { decodePolyline, encodePolyline, type MapplsRoute } from '../route/route-sampler.js';
import type { GeocodedLocation } from './geocoding.service.js';
import { canonicalCity, namesOverlap, tokens } from './place-names.js';

/** HeiGIT moved openrouteservice from api.openrouteservice.org (gone since 2026-11-24) to api.heigit.org. */
const DEFAULT_BASE_URL = 'https://api.heigit.org';
/** ORS has no two-wheeler profile; in Indian cities a scooter follows the car network at similar speeds. */
export const ORS_PROFILE = 'driving-car';
const AREA_LAYERS = 'neighbourhood,locality,borough,localadmin';

type Coords = { latitude: number; longitude: number };

interface OrsDirections {
  routes?: Array<{
    summary?: { distance?: number; duration?: number };
    geometry?: string;
    segments?: Array<{ steps?: Array<{ distance?: number; duration?: number; way_points?: [number, number] }> }>;
  }>;
}

interface PeliasFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    name?: string;
    label?: string;
    layer?: string;
    confidence?: number;
    neighbourhood?: string;
    borough?: string;
    locality?: string;
    county?: string;
    region?: string;
    street?: string;
    distance?: number;
  };
}

/**
 * openrouteservice (HeiGIT): the fallback wherever Mappls fails. Directions
 * (driving-car, alternatives, step geometry), Pelias geocoding and reverse
 * geocoding, all with OPENROUTESERVICE_API_KEY. The key is never logged.
 */
@Injectable()
export class OrsClient implements OnApplicationBootstrap {
  private readonly logger = new Logger(OrsClient.name);
  private readonly key: string | null;
  private readonly base: string;

  constructor(config: ConfigService) {
    this.key = config.get<string>('OPENROUTESERVICE_API_KEY')?.trim() || null;
    this.base = (config.get<string>('OPENROUTESERVICE_BASE_URL')?.trim() || DEFAULT_BASE_URL).replace(/\/$/, '');
  }

  get configured(): boolean {
    return this.key !== null;
  }

  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test' || !this.key) return;
    void this.locality({ latitude: 12.9716, longitude: 77.5946 })
      .then((name) => this.logger.log(`openrouteservice access check ${name ? 'OK' : 'returned no place'} (${this.base})`))
      .catch((err: unknown) => this.logger.error(`openrouteservice access check FAILED: ${orsReason(err)}`));
  }

  /** Routes with alternatives, in the Mappls/OSRM shape the sampler uses (steps carry their own geometry). */
  async routes(from: Coords, to: Coords): Promise<MapplsRoute[]> {
    if (!this.key) throw new Error('OPENROUTESERVICE_API_KEY is not set');
    let body: OrsDirections;
    try {
      const res = await fetchWithRetry(
        `${this.base}/openrouteservice/v2/directions/${ORS_PROFILE}/json`,
        {
          method: 'POST',
          headers: { Authorization: this.key, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            coordinates: [
              [from.longitude, from.latitude],
              [to.longitude, to.latitude],
            ],
            alternative_routes: { target_count: 3, weight_factor: 1.6, share_factor: 0.6 },
            instructions: true,
          }),
        },
        { timeoutMs: 8000, retries: 1, secrets: [this.key] },
      );
      body = (await res.json()) as OrsDirections;
    } catch (err) {
      throw new Error(`openrouteservice ${ORS_PROFILE} ${orsReason(redactUpstream(err, [this.key]))}`);
    }
    const routes = (body.routes ?? []).map(toMapplsShape).filter((r): r is MapplsRoute => r !== null);
    if (!routes.length) throw new Error(`openrouteservice ${ORS_PROFILE} returned no route`);
    return routes;
  }

  /** Spoken place name for a point: neighbourhood (sublocality), else borough (area), else street. Never throws. */
  async locality(point: Coords): Promise<string | null> {
    if (!this.key) return null;
    const url = new URL(`${this.base}/pelias/v1/reverse`);
    url.searchParams.set('point.lat', point.latitude.toFixed(6));
    url.searchParams.set('point.lon', point.longitude.toFixed(6));
    url.searchParams.set('size', '1');
    try {
      const body = (await (await this.get(url, 4000)).json()) as { features?: PeliasFeature[] };
      const p = body.features?.[0]?.properties;
      return [p?.neighbourhood, p?.borough, p?.street].map((x) => x?.trim()).find(Boolean) ?? null;
    } catch (err) {
      this.logger.warn(`openrouteservice reverse failed: ${orsReason(err)}`);
      return null;
    }
  }

  /**
   * Area lookup: the most confident neighbourhood/locality match, biased to
   * the city when one is known. Pelias can rank a same-named village first
   * ("Koramangala, Bangalore Rural" at 0.6 above the city's at 1.0), so the
   * result is re-ranked by confidence and checked against the city.
   */
  async geocode(place: string, cityHint: string | null, bias: Coords | null): Promise<GeocodedLocation | null> {
    if (!this.key) return null;
    const url = new URL(`${this.base}/pelias/v1/search`);
    url.searchParams.set('text', cityHint && !place.toLowerCase().includes(cityHint.toLowerCase()) ? `${place}, ${cityHint}` : place);
    url.searchParams.set('boundary.country', 'IN');
    url.searchParams.set('layers', AREA_LAYERS);
    url.searchParams.set('size', '5');
    if (bias) {
      url.searchParams.set('focus.point.lat', bias.latitude.toFixed(4));
      url.searchParams.set('focus.point.lon', bias.longitude.toFixed(4));
    }
    try {
      const body = (await (await this.get(url, 4000)).json()) as { features?: PeliasFeature[] };
      return pickPelias(body.features ?? [], place, cityHint);
    } catch (err) {
      this.logger.warn(`openrouteservice geocode failed: ${orsReason(err)}`);
      return null;
    }
  }

  private async get(url: URL, timeoutMs: number) {
    try {
      return await fetchWithRetry(url, { headers: { Authorization: this.key!, Accept: 'application/json' } }, { timeoutMs, retries: 1, secrets: [this.key] });
    } catch (err) {
      throw redactUpstream(err, [this.key]);
    }
  }
}

/** ORS route → { duration, distance, geometry, legs[{ steps[{ duration, distance, geometry }] }] }. */
export function toMapplsShape(r: NonNullable<OrsDirections['routes']>[number]): MapplsRoute | null {
  const duration = r.summary?.duration;
  const distance = r.summary?.distance;
  if (!r.geometry || !Number.isFinite(duration) || !Number.isFinite(distance)) return null;
  const coords = decodePolyline(r.geometry, 5);
  const steps = (r.segments ?? []).flatMap((s) => s.steps ?? []).map((s) => {
    const [a, b] = s.way_points ?? [0, 0];
    return { duration: s.duration ?? 0, distance: s.distance ?? 0, geometry: encodePolyline(coords.slice(a, b + 1), 5) };
  });
  return { duration: duration!, distance: distance!, geometry: r.geometry, legs: [{ steps }] };
}

/**
 * City key for comparison: aliases (Bangalore = Bengaluru, Gurgaon = Gurugram,
 * New Delhi = Delhi, Bombay = Mumbai) and "… Urban" / "… District" suffixes,
 * but NOT "Rural": Bangalore Rural is a different district from Bangalore.
 */
const cityKey = (s: string) => canonicalCity(s.replace(/\s+(City District|Suburban District|District|Urban|Division)$/i, '').trim());

export function pickPelias(features: PeliasFeature[], spoken: string, cityHint: string | null): GeocodedLocation | null {
  const said = spoken.split(',')[0];
  // Nothing distinctive to match on (e.g. only "East"): never guess a place.
  if (!tokens(said).length) return null;
  const city = cityHint ? cityKey(cityHint) : null;
  const candidates = features
    .filter((f) => f.geometry?.coordinates && f.properties?.name)
    .map((f) => {
      const p = f.properties!;
      const inCity = !city || [p.locality, p.county, p.borough, p.region, ...(p.label ?? '').split(',')].some((x) => x && cityKey(x) === city);
      // The place must be the one the rider named (one-letter slips allowed), not just something nearby.
      const named = namesOverlap(said, [p.name, p.neighbourhood, p.locality, p.borough]);
      return { f, inCity, named, score: (p.confidence ?? 0) + (p.layer === 'neighbourhood' ? 0.2 : 0) };
    })
    .filter((c) => c.inCity && c.named && c.score >= 0.5)
    .sort((a, b) => b.score - a.score);
  const best = candidates[0]?.f;
  if (!best) return null;
  const p = best.properties!;
  const [lon, lat] = best.geometry!.coordinates!;
  const area = p.name!;
  const cityName = cityHint ?? (p.locality && p.locality !== area ? p.locality : (p.county ?? null));
  return {
    label: cityName && cityKey(cityName) !== cityKey(area) ? `${area}, ${cityName}` : area,
    area,
    formattedAddress: p.label ?? area,
    latitude: lat,
    longitude: lon,
    city: cityName,
    source: 'ors',
  };
}

/** The provider's own reason for a failed call (never contains the key). */
export function orsReason(err: unknown): string {
  if (err instanceof UpstreamError) {
    let reason = err.bodySnippet;
    try {
      const d = JSON.parse(err.bodySnippet) as { error?: { message?: string } | string; message?: string };
      reason = (typeof d.error === 'string' ? d.error : d.error?.message) ?? d.message ?? err.bodySnippet;
    } catch {
      // not JSON
    }
    return `HTTP ${err.status ?? '-'}: ${reason.replace(/\s+/g, ' ').slice(0, 200)}`;
  }
  return err instanceof Error ? err.message.slice(0, 200) : String(err);
}
