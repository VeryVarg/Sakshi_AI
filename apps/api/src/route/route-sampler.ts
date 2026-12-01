import { ROUTE_CONFIG, type RouteConfig } from './route.config.js';
import type { RoutePoint } from './route.types.js';

/** Mappls route_adv response (OSRM format). Field names as documented. */
export interface MapplsRoute {
  duration: number;
  distance: number;
  geometry?: string;
  legs?: Array<{ steps?: Array<{ duration?: number; distance?: number; geometry?: string; name?: string }> }>;
}

type LatLng = [number, number];
interface TimedVertex {
  lat: number;
  lng: number;
  /** Seconds from departure. */
  t: number;
}

/** Google/OSRM encoded polyline → [lat, lng] pairs. precision 5 = "polyline", 6 = "polyline6". */
export function decodePolyline(encoded: string, precision = 5): LatLng[] {
  const factor = 10 ** precision;
  const out: LatLng[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    for (const which of [0, 1]) {
      let result = 0;
      let shift = 0;
      let byte: number;
      do {
        byte = encoded.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += delta;
      else lng += delta;
    }
    out.push([lat / factor, lng / factor]);
  }
  return out;
}

/** [lat, lng] pairs → encoded polyline (inverse of decodePolyline). */
export function encodePolyline(coords: LatLng[], precision = 5): string {
  const factor = 10 ** precision;
  let prevLat = 0;
  let prevLng = 0;
  let out = '';
  const enc = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };
  for (const [lat, lng] of coords) {
    const la = Math.round(lat * factor);
    const ln = Math.round(lng * factor);
    enc(la - prevLat);
    enc(ln - prevLng);
    prevLat = la;
    prevLng = ln;
  }
  return out;
}

/**
 * Straight home → office line used while Mappls is unavailable. Travel time
 * is distance × roadFactor ÷ speed; Open-Meteo still gives the weather along it.
 */
export function approximateRoute(
  from: { latitude: number; longitude: number },
  to: { latitude: number; longitude: number },
  cfg: Pick<RouteConfig, 'approximate'> = ROUTE_CONFIG,
): MapplsRoute {
  const a: LatLng = [from.latitude, from.longitude];
  const b: LatLng = [to.latitude, to.longitude];
  const distance = haversineM(a, b) * cfg.approximate.roadFactor;
  return { duration: (distance / 1000 / cfg.approximate.speedKmh) * 3600, distance, geometry: encodePolyline([a, b]) };
}

export function haversineM(a: LatLng, b: LatLng): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Spreads `durationSec` over a polyline in proportion to distance, starting at `t0`. */
function timeAlong(coords: LatLng[], durationSec: number, t0: number): TimedVertex[] {
  const lengths = coords.slice(1).map((c, i) => haversineM(coords[i], c));
  const total = lengths.reduce((s, x) => s + x, 0);
  let t = t0;
  return coords.map((c, i) => {
    if (i > 0) t += total > 0 ? (durationSec * lengths[i - 1]) / total : durationSec / lengths.length;
    return { lat: c[0], lng: c[1], t };
  });
}

/**
 * Route geometry with a travel time at every vertex. Uses per-step durations
 * when the steps carry geometry (more accurate: slow junctions stay slow),
 * else spreads the route's duration over its overview polyline.
 */
export function timedVertices(route: MapplsRoute, precision = 5): TimedVertex[] {
  const steps = (route.legs ?? []).flatMap((l) => l.steps ?? []);
  if (steps.length && steps.every((s) => s.geometry && typeof s.duration === 'number')) {
    const out: TimedVertex[] = [];
    for (const s of steps) {
      const coords = decodePolyline(s.geometry!, precision);
      if (!coords.length) continue;
      const t0 = out.length ? out[out.length - 1].t : 0;
      const part = timeAlong(coords, s.duration!, t0);
      out.push(...(out.length ? part.slice(1) : part));
    }
    // Step durations should sum to the route's; rescale if the provider rounds them.
    const last = out[out.length - 1]?.t ?? 0;
    if (last > 0 && route.duration > 0) for (const v of out) v.t = (v.t * route.duration) / last;
    if (out.length >= 2) return out;
  }
  if (!route.geometry) throw new Error('Route has no geometry');
  return timeAlong(decodePolyline(route.geometry, precision), route.duration, 0);
}

function pointAt(vertices: TimedVertex[], t: number): { latitude: number; longitude: number } {
  const i = vertices.findIndex((v) => v.t >= t);
  if (i <= 0) return { latitude: vertices[0].lat, longitude: vertices[0].lng };
  const a = vertices[i - 1];
  const b = vertices[i];
  const f = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
  return { latitude: a.lat + (b.lat - a.lat) * f, longitude: a.lng + (b.lng - a.lng) * f };
}

/**
 * Start, a point every `sampleIntervalMin` of travel time, and the
 * destination. A sample closer than `minGapToDestinationMin` to the
 * destination is dropped. Localities are filled in afterwards.
 */
export function samplePoints(vertices: TimedVertex[], cfg: RouteConfig = ROUTE_CONFIG): RoutePoint[] {
  if (vertices.length < 2) throw new Error('Route too short to sample');
  const total = vertices[vertices.length - 1].t;
  const step = cfg.sampleIntervalMin * 60;
  const points: RoutePoint[] = [{ latitude: vertices[0].lat, longitude: vertices[0].lng, offsetMin: 0, locality: null, kind: 'start' }];
  for (let t = step; t < total - cfg.minGapToDestinationMin * 60; t += step) {
    points.push({ ...pointAt(vertices, t), offsetMin: Math.round(t / 60), locality: null, kind: 'via' });
  }
  const end = vertices[vertices.length - 1];
  points.push({ latitude: end.lat, longitude: end.lng, offsetMin: Math.round(total / 60), locality: null, kind: 'destination' });
  return points;
}

/** The fastest of the returned alternatives. */
export function fastestRoute(routes: MapplsRoute[]): MapplsRoute | null {
  const valid = routes.filter((r) => Number.isFinite(r.duration) && r.duration > 0);
  return valid.length ? valid.reduce((a, b) => (b.duration < a.duration ? b : a)) : null;
}
