import type { MapplsRoute } from '../src/route/route-sampler.js';

/** Test helper: encode [lat, lng] pairs as a polyline (precision 5). */
export function encodePolyline(coords: Array<[number, number]>, precision = 5): string {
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

/** A straight route of `minutes` from Koramangala eastwards, n vertices. */
export function straightRoute(minutes: number, n = 50): MapplsRoute {
  const coords: Array<[number, number]> = Array.from({ length: n }, (_, i) => [12.9352, 77.6245 + (0.08 * i) / (n - 1)]);
  return { duration: minutes * 60, distance: 8700, geometry: encodePolyline(coords) };
}

