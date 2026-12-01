import { Injectable } from '@nestjs/common';
import { CallsService } from '../calls/calls.service.js';
import { istNow } from '../common/time.js';
import { RidersService } from '../riders/riders.service.js';
import { computeMetrics, type MetricsLog } from './metrics.js';

@Injectable()
export class MetricsService {
  constructor(
    private readonly riders: RidersService,
    private readonly calls: CallsService,
  ) {}

  async current() {
    const [riders, logs] = await Promise.all([this.riders.list(), this.calls.allForMetrics()]);
    const mappedLogs: MetricsLog[] = logs.map((l) => {
      const session = l.session as { mode?: string; reachedAsk?: boolean } | null;
      return {
        riderId: l.riderId ? String(l.riderId) : null,
        purpose: l.purpose,
        dayKey: l.dayKey,
        status: l.status,
        outcome: l.outcome,
        scheduledCallTime: l.scheduledCallTime,
        carryRaincoat: l.advice?.carryRaincoat ?? null,
        adviceNonTrivial: l.advice?.isNonTrivial ?? null,
        adviceKind: l.advice?.kind ?? null,
        observedAdviceKind: l.observedAdviceKind,
        feedbackOnPreviousDay: l.feedbackOnPreviousDay,
        onboarding: session?.mode === 'onboarding' ? { reachedAsk: Boolean(session.reachedAsk) } : null,
        route: routeOf(l.routeReport),
        turnProcessingMs: (l.transcript ?? [])
          .filter((t) => t.role === 'sakshi' && typeof t.processingMs === 'number')
          .map((t) => t.processingMs as number),
      };
    });
    return computeMetrics(
      riders.map((r) => ({
        id: String(r._id),
        status: r.status,
        pauseReason: r.pauseReason,
        optedInDayKey: r.optedInDayKey,
        sawValueOnFirstCall: r.sawValueOnFirstCall,
        activeDays: r.activeDays,
        city: r.location?.city ?? null,
      })),
      mappedLogs,
      istNow().dayKey,
    );
  }
}

function routeOf(r: unknown): MetricsLog['route'] {
  if (!r || typeof r !== 'object') return null;
  const x = r as { used?: boolean; provider?: string; reason?: string };
  return { used: x.used === true, provider: x.provider ?? null, reason: x.reason ?? null };
}
