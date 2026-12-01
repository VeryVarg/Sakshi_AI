import { daysBetween, shiftDayKey } from '../common/time.js';

/**
 * PRD §6 metrics, computed from riders and call logs. Pure, so the
 * definitions are testable and match the PRD text exactly:
 *
 * Day-N pickup = riders who answered the Day-N call and stayed over 15 s,
 * divided by all riders who opted in on Day 0. Opted-out or auto-paused
 * riders count as no pickup. Riders whose call 1 gave no forecast before the
 * ask ("first-call-failure users") are kept out of the main number.
 *
 * The "Day-N call" is the first scheduled daily call on or after
 * opt-in day + N, because a rider's days off can fall on day N exactly.
 */

export interface MetricsRider {
  id: string;
  status: string;
  pauseReason: string | null;
  optedInDayKey: string | null;
  sawValueOnFirstCall: boolean | null;
  activeDays: number[];
  city: string | null;
}

export interface MetricsLog {
  riderId: string | null;
  purpose: 'daily' | 'inbound';
  dayKey: string;
  status: string;
  outcome: string | null;
  scheduledCallTime: string | null;
  carryRaincoat: boolean | null;
  adviceNonTrivial: boolean | null;
  adviceKind: string | null;
  observedAdviceKind: string | null;
  feedbackOnPreviousDay: string | null;
  onboarding: { reachedAsk: boolean } | null;
  turnProcessingMs: number[];
  /** v1 route weather on this daily call: used (and on which route), or the fallback reason. */
  route?: { used: boolean; provider: string | null; reason: string | null } | null;
}

export const KILL_BAR = 0.4;

export interface Rate {
  numerator: number;
  denominator: number;
  rate: number | null;
  /** Riders whose Day-N call has not happened yet. */
  pending: number;
}

const rate = (n: number, d: number, pending = 0): Rate => ({
  numerator: n,
  denominator: d,
  rate: d ? Math.round((n / d) * 1000) / 1000 : null,
  pending,
});

function dayNPickup(riders: MetricsRider[], logsByRider: Map<string, MetricsLog[]>, today: string, n: number): Rate {
  let num = 0;
  let den = 0;
  let pending = 0;
  for (const r of riders) {
    if (!r.optedInDayKey) continue;
    const target = shiftDayKey(r.optedInDayKey, n);
    if (target > today) continue; // Not eligible yet.
    // Silent days and our own dial failures are not the rider's Day-N call; use the next placed call.
    const call = (logsByRider.get(r.id) ?? [])
      .filter(
        (l) =>
          l.purpose === 'daily' &&
          l.dayKey >= target &&
          l.dayKey <= today &&
          l.status !== 'skipped_no_data' &&
          l.status !== 'dial_failed',
      )
      .sort((a, b) => a.dayKey.localeCompare(b.dayKey))[0];
    if (!call || call.outcome === null) {
      // Still active and the call is still to come (or ringing now): pending.
      if (r.status === 'active' && (!call || ['pending', 'dialing', 'dialed', 'answered'].includes(call.status))) {
        pending += 1;
        continue;
      }
    }
    den += 1;
    if (call?.outcome === 'listened') num += 1;
  }
  return rate(num, den, pending);
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

export function computeMetrics(riders: MetricsRider[], logs: MetricsLog[], today: string) {
  const logsByRider = new Map<string, MetricsLog[]>();
  for (const l of logs) if (l.riderId) (logsByRider.get(l.riderId) ?? logsByRider.set(l.riderId, []).get(l.riderId)!).push(l);

  const optedIn = riders.filter((r) => r.optedInDayKey);
  const main = optedIn.filter((r) => r.sawValueOnFirstCall !== false);
  const firstCallFailure = optedIn.filter((r) => r.sawValueOnFirstCall === false);

  const day7 = dayNPickup(main, logsByRider, today, 7);

  const daily = logs.filter((l) => l.purpose === 'daily');
  const answeredDaily = daily.filter((l) => l.outcome !== null);
  const count = (pred: (l: MetricsLog) => boolean) => answeredDaily.filter(pred).length;

  const onboarding = logs.filter((l) => l.purpose === 'inbound' && l.onboarding);
  const reachedAsk = onboarding.filter((l) => l.onboarding!.reachedAsk).length;

  // H5: dry days vs unusual (non-trivial advice) days.
  const pickupWhere = (pred: (l: MetricsLog) => boolean) => {
    const set = answeredDaily.filter(pred);
    return rate(set.filter((l) => l.outcome === 'listened').length, set.length);
  };

  // H6: pickup by call hour.
  const byHour: Record<string, Rate> = {};
  for (const hour of [...new Set(answeredDaily.map((l) => l.scheduledCallTime?.slice(0, 2)).filter(Boolean))].sort()) {
    byHour[`${hour}:00`] = pickupWhere((l) => l.scheduledCallTime?.slice(0, 2) === hour);
  }

  // H4 + forecast accuracy, using the provider's own record of the day.
  const scored = daily.filter((l) => l.observedAdviceKind && l.adviceKind);
  const warnedButDry = scored.filter((l) => l.carryRaincoat && l.observedAdviceKind === 'clear').length;
  const clearButRained = scored.filter((l) => !l.carryRaincoat && l.observedAdviceKind !== 'clear').length;
  const feedback = logs.map((l) => l.feedbackOnPreviousDay).filter(Boolean);

  const turnMs = logs.flatMap((l) => l.turnProcessingMs);

  // Route weather coverage: how many daily calls spoke about the route, and why the others did not.
  const routed = daily.filter((l) => l.route);
  const fallbackReasons: Record<string, number> = {};
  for (const l of routed) {
    if (l.route!.used) continue;
    const key = (l.route!.reason ?? 'unknown').split(':')[0];
    fallbackReasons[key] = (fallbackReasons[key] ?? 0) + 1;
  }
  const scheduled = daily.length;
  const silent = daily.filter((l) => l.status === 'skipped_no_data').length;

  return {
    asOf: today,
    primary: {
      day7Pickup: day7,
      killBar: KILL_BAR,
      verdict: day7.rate === null ? 'not_enough_data' : day7.rate < KILL_BAR ? 'below_kill_bar_stop_and_diagnose' : 'at_or_above_bar',
      note: 'n=30 → each rider ≈ 3.3 points, margin ≈ ±9 points at 40%. Hand-recruited riders are pre-warmed: treat as an upper bound.',
    },
    excludedFirstCallFailureRiders: firstCallFailure.length,
    funnel: {
      call1Started: onboarding.length,
      call1ReachedAsk: reachedAsk,
      saidYes: optedIn.length,
      day2Pickup: dayNPickup(main, logsByRider, today, 2),
      day7Pickup: day7,
      day30Pickup: dayNPickup(main, logsByRider, today, 30),
    },
    failureBuckets: {
      listened: count((l) => l.outcome === 'listened'),
      ringOut: count((l) => l.outcome === 'ring_out' || l.outcome === 'no_hello'),
      hungUpUnder15s: count((l) => l.outcome === 'hung_up_under_15s'),
      optedOut: riders.filter((r) => r.status === 'stopped').length,
      autoPaused: riders.filter((r) => r.status === 'paused' && r.pauseReason === 'ring_outs').length,
      pausedByRider: riders.filter((r) => r.status === 'paused' && r.pauseReason === 'rider_request').length,
    },
    routeWeather: {
      calls: routed.length,
      usedMapplsRoute: routed.filter((l) => l.route!.used && l.route!.provider === 'mappls').length,
      usedOrsRoute: routed.filter((l) => l.route!.used && l.route!.provider === 'ors').length,
      usedApproximateRoute: routed.filter((l) => l.route!.used && l.route!.provider === 'approximate').length,
      fellBackToLocation: routed.filter((l) => !l.route!.used).length,
      fallbackReasons,
    },
    experience: {
      call1Completion: rate(reachedAsk, onboarding.length),
      replyGapServerMsP95: percentile(turnMs, 95),
      replyGapNote: 'Server processing only; add the voice gateway STT/TTS time for the full reply gap (target < 2000 ms p95).',
    },
    hypotheses: {
      h4CautiousAdvice: {
        feedbackGotWet: feedback.filter((f) => f === 'got_wet').length,
        feedbackStayedDry: feedback.filter((f) => f === 'stayed_dry').length,
        warnedButStayedDry: warnedButDry,
        saidClearButRained: clearButRained,
        scoredDays: scored.length,
      },
      h5DryVsUnusualDays: {
        dryDayPickup: pickupWhere((l) => l.adviceNonTrivial === false),
        unusualDayPickup: pickupWhere((l) => l.adviceNonTrivial === true),
      },
      h6PickupByCallHour: byHour,
    },
    guardrails: {
      silentDays: { ...rate(silent, scheduled), threshold: 0.05, breached: scheduled > 0 && silent / scheduled > 0.05 },
      spamComplaints: 'Not visible to the app: track via the telephony provider and rider reports. Target: zero.',
    },
    ridersByCity: optedIn.reduce<Record<string, number>>((acc, r) => {
      const c = r.city ?? 'unknown';
      acc[c] = (acc[c] ?? 0) + 1;
      return acc;
    }, {}),
    daysSinceFirstOptIn: optedIn.length
      ? daysBetween(optedIn.map((r) => r.optedInDayKey!).sort()[0], today)
      : null,
  };
}
