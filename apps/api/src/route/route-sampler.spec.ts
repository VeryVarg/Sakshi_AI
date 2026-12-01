import { describe, expect, it } from 'vitest';
import { encodePolyline, straightRoute } from '../../test/route-fixtures.js';
import { decodePolyline, fastestRoute, samplePoints, timedVertices, type MapplsRoute } from './route-sampler.js';

describe('polyline', () => {
  it('decodes the reference example', () => {
    expect(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@')).toEqual([
      [38.5, -120.2],
      [40.7, -120.95],
      [43.252, -126.453],
    ]);
  });

  it('round-trips precision 6', () => {
    const pts: Array<[number, number]> = [[12.935212, 77.624511], [12.959101, 77.697402]];
    expect(decodePolyline(encodePolyline(pts, 6), 6)).toEqual(pts);
  });
});

describe('sampling every 10 minutes of travel', () => {
  it('start, every 10 min, destination', () => {
    const pts = samplePoints(timedVertices(straightRoute(35)));
    expect(pts.map((p) => [p.kind, p.offsetMin])).toEqual([
      ['start', 0],
      ['via', 10],
      ['via', 20],
      ['via', 30],
      ['destination', 35],
    ]);
    // Points move along the route in order.
    const lngs = pts.map((p) => p.longitude);
    expect([...lngs].sort((a, b) => a - b)).toEqual(lngs);
    expect(pts[2].longitude).toBeCloseTo(77.6245 + 0.08 * (20 / 35), 3);
  });

  it('drops a sample too close to the destination', () => {
    expect(samplePoints(timedVertices(straightRoute(32))).map((p) => p.offsetMin)).toEqual([0, 10, 20, 32]);
  });

  it('a short ride is just start and destination', () => {
    expect(samplePoints(timedVertices(straightRoute(7))).map((p) => p.kind)).toEqual(['start', 'destination']);
  });

  it('uses step durations: a slow first step pushes the 10-min point closer to the start', () => {
    const a: [number, number] = [12.93, 77.6];
    const mid: [number, number] = [12.93, 77.65];
    const b: [number, number] = [12.93, 77.7];
    // Two equal-length steps: the first takes 20 min (traffic), the second 5 min.
    const route: MapplsRoute = {
      duration: 1500,
      distance: 10_800,
      geometry: encodePolyline([a, mid, b]),
      legs: [{ steps: [{ duration: 1200, distance: 5400, geometry: encodePolyline([a, mid]) }, { duration: 300, distance: 5400, geometry: encodePolyline([mid, b]) }] }],
    };
    const pts = samplePoints(timedVertices(route));
    expect(pts.map((p) => p.offsetMin)).toEqual([0, 10, 20, 25]);
    expect(pts[1].longitude).toBeCloseTo(77.625, 3); // half of the slow step
    expect(pts[2].longitude).toBeCloseTo(77.65, 3); // end of the slow step
  });

  it('picks the fastest alternative', () => {
    expect(fastestRoute([straightRoute(40), straightRoute(31), straightRoute(35)])?.duration).toBe(31 * 60);
    expect(fastestRoute([])).toBeNull();
  });
});
