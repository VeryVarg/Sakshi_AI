import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { UpstreamError } from '../common/http.js';
import { ForecastCache } from './forecast-cache.schema.js';
import type { Coordinates, Forecast } from './forecast.types.js';
import { OpenMeteoProvider } from './open-meteo.provider.js';

export type ForecastFetchResult =
  | { ok: true; forecast: Forecast; attempts: string[] }
  | { ok: false; attempts: string[] };

/** A cached forecast stays usable this long; forecast_days=2 covers today from yesterday's fetch. */
const CACHE_MAX_AGE_MS = 24 * 3_600_000;
/** Prefetch skips the network when the cell was refreshed this recently. */
const PREFETCH_FRESH_MS = 45 * 60_000;

export function cellKey(c: Coordinates): string {
  return `${c.latitude.toFixed(2)},${c.longitude.toFixed(2)}`;
}

/**
 * Forecast with a fallback chain (PRD §7 P0 "Forecast prefetch, retry and
 * fallback chain"): live provider with retries → last good cached forecast
 * for the same cell (≤ 24 h old) → no data. "No data" makes the dispatcher
 * skip the call silently and record a silent day (PRD §6 guardrail); the
 * bot never guesses a forecast.
 *
 * A secondary live provider (the PRD mentions IMD) can be added as another
 * ForecastProvider ahead of the cache step once its access is approved.
 */
@Injectable()
export class ForecastService {
  private readonly logger = new Logger(ForecastService.name);

  constructor(
    private readonly primary: OpenMeteoProvider,
    @InjectModel(ForecastCache.name) private readonly cacheModel: Model<ForecastCache>,
  ) {}

  async getForecast(coords: Coordinates, now: Date = new Date()): Promise<ForecastFetchResult> {
    const attempts: string[] = [];
    try {
      const forecast = await this.primary.fetch(coords);
      attempts.push(`${this.primary.name}:ok`);
      await this.store(coords, forecast);
      return { ok: true, forecast, attempts };
    } catch (err) {
      attempts.push(`${this.primary.name}:failed`);
      this.logger.warn(
        `Live forecast failed for cell ${cellKey(coords)}: ${err instanceof Error ? err.message : err}` +
          (err instanceof UpstreamError && err.bodySnippet ? ` body=${err.bodySnippet}` : ''),
      );
    }

    const cached = await this.cacheModel.findOne({ cellKey: cellKey(coords) }).lean().exec();
    if (cached && now.getTime() - new Date(cached.fetchedAt).getTime() <= CACHE_MAX_AGE_MS) {
      attempts.push('cache:ok');
      return { ok: true, forecast: { ...cached.forecast, source: 'cache' }, attempts };
    }
    attempts.push('cache:miss');
    return { ok: false, attempts };
  }

  /** Warms the cache ahead of a call so dial time does not depend on the provider. */
  async prefetch(coords: Coordinates, now: Date = new Date()): Promise<void> {
    const cached = await this.cacheModel.findOne({ cellKey: cellKey(coords) }, { fetchedAt: 1 }).lean().exec();
    if (cached && now.getTime() - new Date(cached.fetchedAt).getTime() < PREFETCH_FRESH_MS) return;
    await this.getForecast(coords, now);
  }

  /** Returns a fresh cached forecast if one exists, else fetches. Used at dial time. */
  async getForCall(coords: Coordinates, now: Date = new Date()): Promise<ForecastFetchResult> {
    const cached = await this.cacheModel.findOne({ cellKey: cellKey(coords) }).lean().exec();
    if (cached && now.getTime() - new Date(cached.fetchedAt).getTime() < PREFETCH_FRESH_MS) {
      return { ok: true, forecast: cached.forecast, attempts: ['prefetch:ok'] };
    }
    return this.getForecast(coords, now);
  }

  private async store(coords: Coordinates, forecast: Forecast): Promise<void> {
    try {
      await this.cacheModel.updateOne(
        { cellKey: cellKey(coords) },
        { $set: { forecast, fetchedAt: new Date(forecast.fetchedAt) } },
        { upsert: true },
      );
    } catch (err) {
      this.logger.warn(`Forecast cache write failed: ${err instanceof Error ? err.message : err}`);
    }
  }
}
