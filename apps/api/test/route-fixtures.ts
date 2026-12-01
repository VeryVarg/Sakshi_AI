import { encodePolyline, type MapplsRoute } from '../src/route/route-sampler.js';

export { encodePolyline };

/** A straight route of `minutes` from Koramangala eastwards, n vertices. */
export function straightRoute(minutes: number, n = 50): MapplsRoute {
  const coords: Array<[number, number]> = Array.from({ length: n }, (_, i) => [12.9352, 77.6245 + (0.08 * i) / (n - 1)]);
  return { duration: minutes * 60, distance: 8700, geometry: encodePolyline(coords) };
}

