import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { istNow } from '../common/time.js';
import { RidersService } from '../riders/riders.service.js';
import { ForecastService, cellKey } from '../weather/forecast.service.js';
import { CallsService, type DispatchResult } from './calls.service.js';
import { RouteService } from '../route/route.service.js';
import { ROUTE_CONFIG } from '../route/route.config.js';

/**
 * Daily scheduler (PRD §7 P0: "Daily outbound call at leaving time minus 30
 * minutes, on the rider's days"). A tick every 30 s:
 *  1. prefetches forecasts for calls due in the next 30 min, so dial time
 *     does not depend on the weather provider;
 *  2. dials riders whose call time has arrived (with a short grace window
 *     to survive a restart), exactly once per rider per day.
 *
 * Safe to run on several instances: dispatch is guarded by a unique index.
 */
@Injectable()
export class DispatcherService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DispatcherService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastRouteRepair = 0;
  private repairing = false;
  private readonly enabled: boolean;
  private readonly intervalMs: number;
  private readonly graceMinutes: number;

  constructor(
    config: ConfigService,
    private readonly riders: RidersService,
    private readonly calls: CallsService,
    private readonly forecasts: ForecastService,
    private readonly routes: RouteService,
  ) {
    this.enabled = config.get<string>('DISPATCH_ENABLED', 'true') === 'true';
    this.intervalMs = Number(config.get('DISPATCH_INTERVAL_MS', 30_000));
    this.graceMinutes = Number(config.get('DISPATCH_GRACE_MINUTES', 10));
  }

  onApplicationBootstrap() {
    if (!this.enabled) {
      this.logger.warn('Daily dispatcher disabled (DISPATCH_ENABLED=false)');
      return;
    }
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref();
    this.logger.log(`Daily dispatcher running every ${this.intervalMs} ms`);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(now: Date = new Date()): Promise<Record<DispatchResult, number> | null> {
    // Manual runs obey the flag too: a disabled dispatcher never places real calls.
    if (!this.enabled || this.running) return null;
    this.running = true;
    try {
      await this.prefetch(now).catch((err) => this.logger.error(`Prefetch failed: ${err}`));
      const counts = await this.dispatch(now);
      this.maybeRepairRoutes(now);
      return counts;
    } catch (err) {
      this.logger.error(`Dispatch tick failed: ${err instanceof Error ? err.stack : err}`);
      return null;
    } finally {
      this.running = false;
    }
  }

  /**
   * Route repair runs detached with its own in-flight guard: Mappls/ORS calls
   * (up to ~30 s per route) must never hold up the next 30 s dispatch tick.
   */
  private maybeRepairRoutes(now: Date) {
    if (this.repairing || now.getTime() - this.lastRouteRepair < ROUTE_CONFIG.repair.everyMin * 60_000) return;
    this.lastRouteRepair = now.getTime();
    this.repairing = true;
    void this.routes
      .repairRoutes(now)
      .catch((err: unknown) => this.logger.error(`Route repair failed: ${err instanceof Error ? err.message : err}`))
      .finally(() => {
        this.repairing = false;
      });
  }

  private async dispatch(now: Date) {
    const { weekday, minuteOfDay } = istNow(now);
    const due = await this.riders.findDue(weekday, Math.max(0, minuteOfDay - this.graceMinutes), minuteOfDay, now);
    const counts: Record<DispatchResult, number> = { dialed: 0, duplicate: 0, skipped_no_data: 0, dial_failed: 0 };
    // Riders are dialed concurrently but bounded, so one slow provider call does not delay the rest.
    const queue = [...due];
    const worker = async () => {
      for (let r = queue.shift(); r; r = queue.shift()) {
        try {
          counts[await this.calls.dispatchDaily(r, now)] += 1;
        } catch (err) {
          this.logger.error(`Dispatch failed for rider ${r.id}: ${err instanceof Error ? err.message : err}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, queue.length) }, worker));
    if (counts.dialed || counts.skipped_no_data || counts.dial_failed) {
      this.logger.log(`Dispatch: ${JSON.stringify(counts)}`);
    }
    return counts;
  }

  private async prefetch(now: Date) {
    const { weekday, minuteOfDay } = istNow(now);
    const upcoming = await this.riders.findDue(weekday, minuteOfDay + 1, minuteOfDay + 30, new Date(now.getTime() + 30 * 60_000));
    const cells = new Map<string, { latitude: number; longitude: number }>();
    for (const r of upcoming) if (r.location) cells.set(cellKey(r.location), r.location);
    await Promise.allSettled([...cells.values()].map((c) => this.forecasts.prefetch(c, now)));
  }
}
