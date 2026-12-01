import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fetchWithRetry, UpstreamError } from '../common/http.js';
import { ROUTE_CONFIG } from './route.config.js';
import type { MapplsRoute } from './route-sampler.js';

const MAPPLS_ROUTE_URL = 'https://route.mappls.com/route/direction';
const MAPPLS_REV_GEOCODE_URL = 'https://search.mappls.com/search/address/rev-geocode';

/** Mappls reverse-geocoding result (fields as documented). */
interface MapplsRevResult {
  street?: string;
  subSubLocality?: string;
  subLocality?: string;
  locality?: string;
  village?: string;
  city?: string;
  district?: string;
}

type Coords = { latitude: number; longitude: number };

/**
 * Mappls (MapmyIndia) routing and reverse geocoding, with the same
 * MAPMYINDIA_API_KEY as area lookup. The key only travels in the request URL
 * and is never logged.
 */
@Injectable()
export class MapplsRouteClient {
  private readonly logger = new Logger(MapplsRouteClient.name);
  private readonly key: string | null;

  constructor(config: ConfigService) {
    this.key = config.get<string>('MAPMYINDIA_API_KEY')?.trim() || null;
  }

  get configured(): boolean {
    return this.key !== null;
  }

  /**
   * Two-wheeler routes with alternatives (route_adv/biking, polyline precision 5,
   * steps with geometry). Throws with the provider's reason on failure.
   */
  async routes(from: Coords, to: Coords): Promise<MapplsRoute[]> {
    if (!this.key) throw new Error('MAPMYINDIA_API_KEY is not set');
    const { resource, profile, timeoutMs } = ROUTE_CONFIG.mappls;
    const coords = `${from.longitude.toFixed(6)},${from.latitude.toFixed(6)};${to.longitude.toFixed(6)},${to.latitude.toFixed(6)}`;
    const url = new URL(`${MAPPLS_ROUTE_URL}/${resource}/${profile}/${coords}`);
    url.searchParams.set('geometries', 'polyline');
    url.searchParams.set('steps', 'true');
    url.searchParams.set('alternatives', 'true');
    url.searchParams.set('overview', 'full');
    url.searchParams.set('access_token', this.key);
    const body = await this.get<{ code?: string; message?: string; routes?: MapplsRoute[] }>(url, `${resource}/${profile}`, timeoutMs);
    if (!body?.routes?.length) throw new Error(`Mappls ${resource}/${profile} returned no route (${body?.code ?? 'empty'}${body?.message ? `: ${body.message}` : ''})`);
    return body.routes;
  }

  /** Spoken place name for a point: sublocality, else locality/area, else road. Null if unknown. */
  async locality(point: Coords): Promise<string | null> {
    if (!this.key) return null;
    const url = new URL(MAPPLS_REV_GEOCODE_URL);
    url.searchParams.set('lat', point.latitude.toFixed(6));
    url.searchParams.set('lng', point.longitude.toFixed(6));
    url.searchParams.set('access_token', this.key);
    try {
      const body = await this.get<{ results?: MapplsRevResult[] }>(url, 'rev-geocode', 3000);
      return pickLocality(body?.results?.[0] ?? null);
    } catch (err) {
      this.logger.warn(`Mappls rev-geocode failed: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  private async get<T>(url: URL, api: string, timeoutMs: number): Promise<T | null> {
    try {
      const res = await fetchWithRetry(url, { headers: { Accept: 'application/json' } }, { timeoutMs, retries: 1 });
      if (res.status === 204) return null;
      return (await res.json()) as T;
    } catch (err) {
      if (err instanceof UpstreamError) {
        // The body can name the reason (IP/domain not whitelisted, API not enabled); it never contains the key.
        throw new Error(`Mappls ${api} HTTP ${err.status ?? '-'}: ${providerReason(err.bodySnippet)}`);
      }
      throw err;
    }
  }
}

export function pickLocality(r: MapplsRevResult | null): string | null {
  if (!r) return null;
  const name = [r.subLocality, r.subSubLocality, r.locality, r.village, r.street, r.city, r.district]
    .map((x) => x?.trim())
    .find((x) => x && !/^(unnamed|null)/i.test(x));
  return name ?? null;
}

function providerReason(body: string): string {
  try {
    const d = JSON.parse(body) as Record<string, unknown>;
    const reason = d.error_description ?? d.msg ?? d.message ?? d.error ?? body;
    return (typeof reason === 'string' ? reason : JSON.stringify(reason)).slice(0, 200);
  } catch {
    return body.slice(0, 200);
  }
}
