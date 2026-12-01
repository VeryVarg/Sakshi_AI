import { computeMetrics, type MetricsLog, type MetricsRider } from './metrics.js';

const rider = (id: string, over: Partial<MetricsRider> = {}): MetricsRider => ({
  id,
  status: 'active',
  pauseReason: null,
  optedInDayKey: '2026-12-01',
  sawValueOnFirstCall: true,
  activeDays: [0, 1, 2, 3, 4, 5, 6],
  city: 'Mumbai',
  ...over,
});

const daily = (riderId: string, dayKey: string, outcome: string | null, over: Partial<MetricsLog> = {}): MetricsLog => ({
  riderId,
  purpose: 'daily',
  dayKey,
  status: outcome ? 'completed' : 'dialed',
  outcome,
  scheduledCallTime: '08:00',
  carryRaincoat: false,
  adviceNonTrivial: false,
  adviceKind: 'clear',
  observedAdviceKind: null,
  feedbackOnPreviousDay: null,
  onboarding: null,
  turnProcessingMs: [],
  ...over,
});

describe('computeMetrics', () => {
  it('Day-7 pickup follows the PRD definition', () => {
    const riders = [
      rider('a'),
      rider('b'),
      rider('c', { status: 'stopped' }), // opted out → no pickup
      rider('d', { status: 'paused', pauseReason: 'ring_outs' }), // auto-paused → no pickup
      rider('e', { sawValueOnFirstCall: false }), // excluded from main number
    ];
    const logs = [
      daily('a', '2026-12-08', 'listened'),
      daily('b', '2026-12-08', 'hung_up_under_15s'),
      daily('e', '2026-12-08', 'listened'),
    ];
    const m = computeMetrics(riders, logs, '2026-12-08');
    expect(m.primary.day7Pickup).toMatchObject({ numerator: 1, denominator: 4, rate: 0.25 });
    expect(m.primary.verdict).toBe('below_kill_bar_stop_and_diagnose');
    expect(m.excludedFirstCallFailureRiders).toBe(1);
  });

  it('uses the first call on or after day 7 when day 7 is a day off', () => {
    const m = computeMetrics([rider('a')], [daily('a', '2026-12-09', 'listened')], '2026-12-09');
    expect(m.primary.day7Pickup.rate).toBe(1);
  });

  it('skips silent days and dial failures when picking the Day-N call', () => {
    const logs = [
      daily('a', '2026-12-08', null, { status: 'skipped_no_data' }),
      daily('a', '2026-12-09', null, { status: 'dial_failed' }),
      daily('a', '2026-12-10', 'listened'),
    ];
    expect(computeMetrics([rider('a')], logs, '2026-12-10').primary.day7Pickup.rate).toBe(1);
  });

  it('counts an active rider whose Day-7 call has not happened yet as pending', () => {
    const m = computeMetrics([rider('a')], [], '2026-12-08');
    expect(m.primary.day7Pickup).toMatchObject({ denominator: 0, pending: 1, rate: null });
    expect(m.primary.verdict).toBe('not_enough_data');
  });

  it('silent-day guardrail and buckets', () => {
    const logs = [
      daily('a', '2026-12-02', 'listened'),
      daily('a', '2026-12-03', 'ring_out'),
      daily('a', '2026-12-04', null, { status: 'skipped_no_data' }),
    ];
    const m = computeMetrics([rider('a')], logs, '2026-12-04');
    expect(m.guardrails.silentDays.breached).toBe(true);
    expect(m.failureBuckets).toMatchObject({ listened: 1, ringOut: 1 });
  });

  it('route weather coverage: used per route kind, fallbacks by reason', () => {
    const logs = [
      daily('a', '2026-12-02', 'listened', { route: { used: true, provider: 'mappls', reason: null } }),
      daily('b', '2026-12-02', 'listened', { route: { used: true, provider: 'approximate', reason: null } }),
      daily('g', '2026-12-02', 'listened', { route: { used: true, provider: 'ors', reason: null } }),
      daily('c', '2026-12-02', 'ring_out', { route: { used: false, provider: null, reason: 'weather_failed: Open-Meteo 502' } }),
      daily('d', '2026-12-02', 'listened', { route: { used: false, provider: null, reason: 'weather_failed: timeout' } }),
      daily('e', '2026-12-02', 'listened', { route: { used: false, provider: null, reason: 'no_destination' } }),
      daily('f', '2026-12-02', 'listened'), // before route weather existed
    ];
    expect(computeMetrics([], logs, '2026-12-02').routeWeather).toEqual({
      calls: 6,
      usedMapplsRoute: 1,
      usedOrsRoute: 1,
      usedApproximateRoute: 1,
      fellBackToLocation: 3,
      fallbackReasons: { weather_failed: 2, no_destination: 1 },
    });
  });

  it('scores cautious advice against what actually happened', () => {
    const logs = [
      daily('a', '2026-12-02', 'listened', { carryRaincoat: true, adviceKind: 'rain_ride_out', observedAdviceKind: 'clear' }),
      daily('a', '2026-12-03', 'listened', { carryRaincoat: false, adviceKind: 'clear', observedAdviceKind: 'rain_return' }),
    ];
    const m = computeMetrics([rider('a')], logs, '2026-12-04');
    expect(m.hypotheses.h4CautiousAdvice).toMatchObject({ warnedButStayedDry: 1, saidClearButRained: 1, scoredDays: 2 });
  });
});
