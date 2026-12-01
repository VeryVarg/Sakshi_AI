import { Injectable, Logger } from '@nestjs/common';
import { MapplsAuth, mapplsReason } from '../geocoding/mappls-auth.js';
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

/** Mappls (MapmyIndia) routing and reverse geocoding. Credentials come from MapplsAuth. */
@Injectable()
export class MapplsRouteClient {
  private readonly logger = new Logger(MapplsRouteClient.name);

  constructor(private readonly auth: MapplsAuth) {}

  get configured(): boolean {
    return this.auth.configured;
  }

  /**
   * Two-wheeler routes with alternatives (route_adv/biking, polyline precision 5,
   * steps with geometry). Throws with Mappls' own reason on failure.
   */
  async routes(from: Coords, to: Coords): Promise<MapplsRoute[]> {
    if (!this.auth.configured) throw new Error('Mappls is not configured');
    const { resource, profile, timeoutMs } = ROUTE_CONFIG.mappls;
    const coords = `${from.longitude.toFixed(6)},${from.latitude.toFixed(6)};${to.longitude.toFixed(6)},${to.latitude.toFixed(6)}`;
    const url = new URL(`${MAPPLS_ROUTE_URL}/${resource}/${profile}/${coords}`);
    url.searchParams.set('geometries', 'polyline');
    url.searchParams.set('steps', 'true');
    url.searchParams.set('alternatives', 'true');
    url.searchParams.set('overview', 'full');
    let body: { code?: string; message?: string; routes?: MapplsRoute[] } | null;
    try {
      const res = await this.auth.fetch(url, { timeoutMs, retries: 1 });
      body = res.status === 204 ? null : ((await res.json()) as typeof body);
    } catch (err) {
      throw new Error(`Mappls ${resource}/${profile} ${mapplsReason(err)}`);
    }
    if (!body?.routes?.length) throw new Error(`Mappls ${resource}/${profile} returned no route (${body?.code ?? 'empty'}${body?.message ? `: ${body.message}` : ''})`);
    return body.routes;
  }

  /** Spoken place name for a point: sublocality, else locality/area, else road. Null if unknown or on failure. */
  async locality(point: Coords): Promise<string | null> {
    if (!this.auth.configured) return null;
    const url = new URL(MAPPLS_REV_GEOCODE_URL);
    url.searchParams.set('lat', point.latitude.toFixed(6));
    url.searchParams.set('lng', point.longitude.toFixed(6));
    try {
      const res = await this.auth.fetch(url, { timeoutMs: 3000, retries: 1 });
      if (res.status === 204) return null;
      const body = (await res.json()) as { results?: MapplsRevResult[] };
      return pickLocality(body?.results?.[0] ?? null);
    } catch (err) {
      this.logger.warn(`Mappls rev-geocode failed: ${mapplsReason(err)}`);
      return null;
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
