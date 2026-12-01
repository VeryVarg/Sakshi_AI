import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { decideAdvice, type Advice } from '../advice/advice.engine.js';
import { UpstreamError } from '../common/http.js';
import { maskPhone } from '../common/phone.js';
import { istNow, shiftDayKey, toMinuteOfDay } from '../common/time.js';
import { decideCallOutcome } from '../riders/rider-state.js';
import { RidersService } from '../riders/riders.service.js';
import type { RiderDocument } from '../riders/schemas/rider.schema.js';
import { SarvamService } from '../sarvam/sarvam.service.js';
import { ConversationsService } from '../conversation/conversations.service.js';
import { SchedulesService } from '../schedules/schedules.service.js';
import { RouteService } from '../route/route.service.js';
import { composeRouteBody } from '../route/route-weather.js';
import type { WeatherOverride } from '../route/route.types.js';
import { composeDailyScript } from '../script/daily-script.js';
import { ScriptPhraser } from '../script/script-phraser.js';
import { ExotelService, type ExotelStatusPayload } from '../telephony/exotel.service.js';
import { ForecastService } from '../weather/forecast.service.js';
import type { Forecast } from '../weather/forecast.types.js';
import { CallLog, type CallLogDocument } from './call-log.schema.js';

export type DispatchResult = 'dialed' | 'duplicate' | 'skipped_no_data' | 'dial_failed';

const DUPLICATE_KEY = 11000;

@Injectable()
export class CallsService {
  private readonly logger = new Logger(CallsService.name);

  constructor(
    @InjectModel(CallLog.name) private readonly logModel: Model<CallLog>,
    private readonly riders: RidersService,
    private readonly forecasts: ForecastService,
    private readonly exotel: ExotelService,
    private readonly tts: SarvamService,
    private readonly phraser: ScriptPhraser,
    private readonly schedules: SchedulesService,
    private readonly conversations: ConversationsService,
    private readonly routes: RouteService,
  ) {}

  /**
   * Places today's call for one rider. Exactly-once per rider and day: the
   * unique (riderId, dayKey, purpose=daily) index makes a second attempt,
   * from a restart or another instance, a no-op. No retries after a
   * ring-out (PRD §7).
   */
  async dispatchDaily(rider: RiderDocument, now: Date = new Date()): Promise<DispatchResult> {
    const { dayKey } = istNow(now);
    const log = await this.claimDailyLog(rider, dayKey, now);
    if (!log) return 'duplicate';
    // Today's slot is taken: move the schedule's nextCallAt to the next call day.
    await this.schedules.markDispatched(rider._id, log._id, dayKey, now);
    try {
      return await this.runDispatch(rider, log, dayKey, now);
    } catch (err) {
      // Never leave the day stranded in 'pending': record why and flag it for review.
      log.set({ status: 'dial_failed', error: err instanceof Error ? err.message.slice(0, 300) : 'dispatch error' });
      await log.save().catch(() => undefined);
      await this.riders.flag(rider._id, 'dispatch_error');
      this.logger.error(`Dispatch error for ${maskPhone(rider.phone)}: ${err instanceof Error ? err.stack : err}`);
      return 'dial_failed';
    }
  }

  /**
   * Creates today's log, or reclaims one left 'pending' for over 2 minutes by
   * a crashed process (nothing was dialed yet in that state). A log past
   * 'dialing' is never reclaimed, because the call may already have rung.
   */
  private async claimDailyLog(rider: RiderDocument, dayKey: string, now: Date): Promise<CallLogDocument | null> {
    try {
      return await this.logModel.create({
        riderId: rider._id,
        phone: rider.phone,
        purpose: 'daily',
        dayKey,
        scheduledCallTime: rider.callTime,
        language: rider.language,
        status: 'pending',
      });
    } catch (err) {
      if ((err as { code?: number }).code !== DUPLICATE_KEY) throw err;
    }
    return this.logModel
      .findOneAndUpdate(
        { riderId: rider._id, dayKey, purpose: 'daily', status: 'pending', updatedAt: { $lt: new Date(now.getTime() - 120_000) } },
        { $set: { error: 'reclaimed after stalled dispatch' } },
        { new: true },
      )
      .exec();
  }

  private apologyFor(rider: RiderDocument, dayKey: string): 'yesterday' | 'earlier' | false {
    if (!rider.pendingApology) return false;
    return rider.missedCallDayKey === shiftDayKey(dayKey, -1) ? 'yesterday' : 'earlier';
  }

  private async runDispatch(rider: RiderDocument, log: CallLogDocument, dayKey: string, now: Date): Promise<DispatchResult> {
    const fetched = await this.forecasts.getForCall(rider.location!, now);
    log.forecastAttempts = fetched.attempts;
    const advice = fetched.ok
      ? decideAdvice({ forecast: fetched.forecast, dayKey, leavingTime: rider.leavingTime!, returnTime: rider.returnTime })
      : null;

    if (!fetched.ok || !advice || advice.kind === 'no_data') {
      // PRD: never guess. Skip silently, apologise on the next call, count a silent day.
      log.status = 'skipped_no_data';
      await log.save();
      await this.riders.setPendingApology(rider._id, dayKey);
      this.logger.warn(`Silent day for ${maskPhone(rider.phone)} (${fetched.attempts.join(', ')})`);
      return 'skipped_no_data';
    }

    const yesterday = await this.logModel.findOne({ riderId: rider._id, dayKey: shiftDayKey(dayKey, -1), purpose: 'daily' }).exec();
    if (yesterday?.advice && !yesterday.observedAdviceKind) {
      yesterday.observedAdviceKind = this.observedKind(fetched.forecast, yesterday.dayKey, rider);
      await yesterday.save();
    }
    // A route-weather day asks feedback when the route said raincoat; a location-only day when the advice did.
    const yRoute = yesterday?.routeReport as { used?: boolean; carryRaincoat?: boolean } | null | undefined;
    const carriedYesterday = yRoute?.used ? yRoute.carryRaincoat === true : yesterday?.advice?.carryRaincoat === true;
    const askFeedback = yesterday?.outcome === 'listened' && carriedYesterday;

    const route = await this.routeBody(rider, advice, dayKey);
    const composed = composeDailyScript({
      advice,
      language: rider.language,
      answeredCallCount: rider.answeredCallCount,
      apologizeForMissedCall: this.apologyFor(rider, dayKey),
      askFeedback,
      bodyOverride: route.body ?? undefined,
    });
    // Route lines are templates only: the LLM re-wording and its verifier are built for location advice.
    const script = route.body ? composed : await this.phraser.phrase(composed, advice, rider.language);

    log.set({
      advice,
      script,
      routeReport: route.report,
      forecastSource: fetched.forecast.source,
      weatherSnapshot: this.snapshot(fetched.forecast, dayKey, rider),
      status: 'dialing',
    });
    await log.save();

    // Pre-render audio so the rider hears Sakshi right after "hello". Best effort.
    await Promise.allSettled(
      [script.opening, script.body, script.feedbackQuestion, script.closing, script.fullText]
        .filter((t): t is string => Boolean(t))
        .map((t) => this.tts.synthesize(t, rider.language)),
    );

    try {
      const sid = await this.exotel.initiateOutboundCall({ to: rider.phone, customField: log.id });
      log.set({ status: 'dialed', providerCallSid: sid, dialedAt: new Date() });
      await log.save();
      // The apology flag is cleared only once the rider actually answers (rider-state).
      return 'dialed';
    } catch (err) {
      // Our failure, not the rider's: not a ring-out, not retried automatically.
      log.set({ status: 'dial_failed', error: dialError(err) });
      await log.save();
      await this.riders.flag(rider._id, 'dial_failed');
      return 'dial_failed';
    }
  }

  /**
   * Places today's daily call right now, outside the schedule (ops test, or a
   * retry after our own failure such as a provider error). Reuses today's
   * daily log when it ended without ringing the rider (dial_failed or
   * skipped_no_data); refuses when today's call already rang, so a rider is
   * never called twice in a day.
   */
  async callNow(rider: RiderDocument, now: Date = new Date()): Promise<{ result: DispatchResult | 'already_called'; callLogId: string | null; error: string | null }> {
    if (rider.status !== 'active') throw new ConflictException(`Rider is ${rider.status}; only active riders with consent can be called`);
    if (!rider.location || !rider.leavingTime) throw new ConflictException('Rider has not finished set-up');
    const { dayKey } = istNow(now);
    const reclaimed = await this.logModel
      .findOneAndUpdate(
        { riderId: rider._id, dayKey, purpose: 'daily', status: { $in: ['dial_failed', 'skipped_no_data'] } },
        { $set: { status: 'pending', error: null, providerCallSid: null, dialedAt: null } },
        { returnDocument: 'after' },
      )
      .exec();
    let result: DispatchResult;
    let log: CallLogDocument | null = reclaimed;
    if (reclaimed) {
      await this.schedules.markDispatched(rider._id, reclaimed._id, dayKey, now);
      try {
        result = await this.runDispatch(rider, reclaimed, dayKey, now);
      } catch (err) {
        reclaimed.set({ status: 'dial_failed', error: dialError(err) });
        await reclaimed.save().catch(() => undefined);
        result = 'dial_failed';
      }
    } else {
      result = await this.dispatchDaily(rider, now);
      log = await this.logModel.findOne({ riderId: rider._id, dayKey, purpose: 'daily' }).exec();
      if (result === 'duplicate') return { result: 'already_called', callLogId: log?.id ?? null, error: null };
    }
    return { result, callLogId: log?.id ?? null, error: log?.error ?? null };
  }

  /** Today's advice and script for a rider, without dialing or writing anything (testing/ops). */
  async previewDaily(rider: RiderDocument, now: Date = new Date()) {
    return this.dryRun(rider, { now, phrase: true });
  }

  /**
   * The daily call as it would be made now, without dialing or writing a call
   * log: route points, the weather used at each, flagged points, segments and
   * the exact script. `overrides` fake weather at given points (testing the
   * harsh path). `refixRoute` recomputes and stores the rider's route first.
   */
  async dryRun(
    rider: RiderDocument,
    opts: { now?: Date; overrides?: WeatherOverride[]; refixRoute?: boolean; phrase?: boolean } = {},
  ) {
    const now = opts.now ?? new Date();
    if (!rider.location || !rider.leavingTime) return { ok: false as const, reason: 'Rider has not finished set-up' };
    if (opts.refixRoute) await this.routes.fixRoute(rider, { force: true, now });
    // The next departure: after today's leaving time, the dry run shows tomorrow's call.
    const local = istNow(now);
    const dayKey = local.minuteOfDay > toMinuteOfDay(rider.leavingTime) ? shiftDayKey(local.dayKey, 1) : local.dayKey;
    // Route weather takes the CALL day (a 23:50 call for a 00:20 departure is the day before).
    const callDayKey =
      rider.callTime && toMinuteOfDay(rider.leavingTime) < toMinuteOfDay(rider.callTime) ? shiftDayKey(dayKey, -1) : dayKey;
    const fetched = await this.forecasts.getForCall(rider.location, now);
    if (!fetched.ok) return { ok: false as const, reason: 'No forecast data: this would be a silent day', attempts: fetched.attempts };
    const advice = decideAdvice({ forecast: fetched.forecast, dayKey, leavingTime: rider.leavingTime, returnTime: rider.returnTime });
    if (advice.kind === 'no_data') return { ok: false as const, reason: 'No forecast for today: silent day' };
    const route = await this.routeBody(rider, advice, callDayKey, opts.overrides);
    const composed = composeDailyScript({
      advice,
      language: rider.language,
      answeredCallCount: rider.answeredCallCount,
      apologizeForMissedCall: this.apologyFor(rider, dayKey),
      askFeedback: false,
      bodyOverride: route.body ?? undefined,
    });
    const script = route.body || !opts.phrase ? composed : await this.phraser.phrase(composed, advice, rider.language);
    const schedule = await this.schedules.findByRider(rider._id);
    return {
      ok: true as const,
      dayKey,
      home: rider.location,
      office: rider.destination,
      leavingTime: rider.leavingTime,
      callTime: rider.callTime,
      route: schedule?.route ?? null,
      routeReport: route.report,
      forecastSource: fetched.forecast.source,
      advice,
      script,
      weather: this.snapshot(fetched.forecast, dayKey, rider),
    };
  }

  /**
   * Route-weather body for today, or null with the fallback reason (location-only
   * advice is then used). Never throws: a route problem must not cost the rider
   * their call. The report kept on the call log has no coordinates.
   */
  private async routeBody(
    rider: RiderDocument,
    advice: Advice,
    dayKey: string,
    overrides: WeatherOverride[] = [],
  ): Promise<{ body: string | null; report: Record<string, unknown> }> {
    if (!rider.destination) return { body: null, report: { used: false, reason: 'no_destination' } };
    try {
      const schedule = await this.schedules.findByRider(rider._id);
      const prep = await this.routes.prepare(rider, schedule?.route, dayKey, overrides);
      if (!prep.ok) {
        this.logger.warn(`Route weather not used for ${maskPhone(rider.phone)} (${prep.reason}); location-only advice`);
        return { body: null, report: { used: false, reason: prep.reason } };
      }
      const body = composeRouteBody(prep.report.segments, rider.language, advice.returnRain);
      const points = prep.report.points.map(({ point, ...p }) => ({ ...p, locality: point.locality, offsetMin: point.offsetMin, kind: point.kind }));
      return {
        body,
        report: { used: true, ...prep.report, points, carryRaincoat: prep.report.carryRaincoat || advice.returnRain !== null },
      };
    } catch (err) {
      const reason = `route_error: ${err instanceof Error ? err.message.slice(0, 200) : err}`;
      this.logger.error(`Route weather crashed for ${maskPhone(rider.phone)} (${reason}); location-only advice`);
      return { body: null, report: { used: false, reason } };
    }
  }

  /** What yesterday's weather actually did in the rider's windows, per the provider. */
  private observedKind(forecast: Forecast, dayKey: string, rider: RiderDocument): string | null {
    const hasDay = forecast.hourly.some((p) => p.time.startsWith(dayKey));
    if (!hasDay) return null;
    // Observed = rain actually recorded, not probability.
    const observed: Forecast = {
      ...forecast,
      hourly: forecast.hourly.map((p) => ({ ...p, precipitationProbability: null })),
    };
    return decideAdvice({ forecast: observed, dayKey, leavingTime: rider.leavingTime!, returnTime: rider.returnTime }).kind;
  }

  private snapshot(forecast: Forecast, dayKey: string, rider: RiderDocument) {
    const day = forecast.hourly.filter((p) => p.time.startsWith(dayKey));
    return {
      city: rider.location?.city ?? null,
      cellLat: forecast.latitude,
      cellLon: forecast.longitude,
      fetchedAt: forecast.fetchedAt,
      totalRainMm: Math.round(day.reduce((sum, p) => sum + p.precipitationMm, 0) * 10) / 10,
      maxRainProbabilityPct: Math.max(0, ...day.map((p) => p.precipitationProbability ?? 0)),
      minFeelsLikeC: day.length ? Math.min(...day.map((p) => p.apparentTemperatureC)) : null,
      maxFeelsLikeC: day.length ? Math.max(...day.map((p) => p.apparentTemperatureC)) : null,
    };
  }

  /**
   * Exotel terminal status callback. Idempotent: the first terminal event
   * sets the outcome and updates the rider; repeats are ignored.
   */
  async handleProviderStatus(payload: ExotelStatusPayload): Promise<void> {
    const byId = payload.CustomField && Types.ObjectId.isValid(payload.CustomField) ? { _id: payload.CustomField } : null;
    const filter = byId ?? (payload.CallSid ? { providerCallSid: payload.CallSid } : null);
    if (!filter) return;
    const existing = await this.logModel.findOne(filter).exec();
    if (!existing || existing.purpose !== 'daily') return;

    const turns = existing.transcript ?? [];
    const riderAnswered = existing.status === 'answered' || turns.some((t) => t.role === 'rider');
    const sessionSeconds = turns.length >= 2 ? Math.round((new Date(turns[turns.length - 1].at).getTime() - new Date(turns[0].at).getTime()) / 1000) : null;
    const { outcome, talkSeconds: talk } = decideCallOutcome({
      providerStatus: String(payload.Status ?? ''),
      providerTalkSeconds: ExotelService.talkSeconds(payload),
      noHello: existing.noHello,
      riderAnswered,
      sessionSeconds,
    });
    this.logger.log(`Exotel status for call ${existing.id}: ${ExotelService.summarize(payload)} answered=${riderAnswered} → ${outcome} (${talk ?? '-'} s)`);

    const updated = await this.logModel
      .findOneAndUpdate(
        { _id: existing._id, outcome: null },
        {
          $set: {
            outcome,
            providerStatus: String(payload.Status ?? ''),
            talkSeconds: talk,
            endedAt: new Date(),
            status: 'completed',
            ...(payload.CallSid && !existing.providerCallSid ? { providerCallSid: payload.CallSid } : {}),
          },
        },
        { new: true },
      )
      .exec();
    if (!updated) return;
    await this.conversations.markEnded(updated._id, updated.endedAt ?? new Date());
    if (!updated.riderId) return;
    await this.riders.applyOutcome(updated.riderId, outcome);
  }

  // ------------------------------------------------------------- admin / ops

  list(filter: { dayKey?: string; riderId?: string; unreviewed?: boolean; purpose?: string }) {
    const q: Record<string, unknown> = {};
    if (filter.dayKey) q.dayKey = filter.dayKey;
    if (filter.purpose) q.purpose = filter.purpose;
    if (filter.riderId && Types.ObjectId.isValid(filter.riderId)) q.riderId = new Types.ObjectId(filter.riderId);
    if (filter.unreviewed) q.reviewed = false;
    return this.logModel.find(q).sort({ createdAt: -1 }).limit(500).lean().exec();
  }

  async get(id: string) {
    const log = Types.ObjectId.isValid(id) ? await this.logModel.findById(id).lean().exec() : null;
    if (!log) throw new NotFoundException('Call not found');
    return log;
  }

  async markReviewed(id: string, note: string | null) {
    const res = await this.logModel.updateOne({ _id: id }, { $set: { reviewed: true, reviewNote: note } }).exec();
    if (res.matchedCount === 0) throw new NotFoundException('Call not found');
  }

  /** All logs, for metrics. 30 riders × 30 days is small enough to load. */
  allForMetrics() {
    return this.logModel
      .find({}, { transcript: 1, riderId: 1, purpose: 1, dayKey: 1, status: 1, outcome: 1, advice: 1, feedbackOnPreviousDay: 1, observedAdviceKind: 1, scheduledCallTime: 1, session: 1, routeReport: 1 })
      .lean()
      .exec();
  }

  findByProviderSid(callSid: string) {
    return this.logModel.findOne({ providerCallSid: callSid }).exec();
  }

  findById(id: string) {
    return Types.ObjectId.isValid(id) ? this.logModel.findById(id).exec() : Promise.resolve(null);
  }

  createInbound(phone: string, riderId: Types.ObjectId | null, callSid: string) {
    return this.logModel.create({
      riderId,
      phone,
      purpose: 'inbound',
      dayKey: istNow().dayKey,
      status: 'answered',
      providerCallSid: callSid,
      dialedAt: new Date(),
    });
  }

  async markAnswered(id: string) {
    await this.logModel.updateOne({ _id: id, status: 'dialed' }, { $set: { status: 'answered' } }).exec();
  }
}

/** A dial error for the call log, with the provider's own reason (e.g. Exotel KYC) when there is one. */
function dialError(err: unknown): string {
  if (err instanceof UpstreamError) {
    let reason = '';
    try {
      reason = (JSON.parse(err.bodySnippet) as { RestException?: { Message?: string } }).RestException?.Message ?? '';
    } catch {
      reason = err.bodySnippet;
    }
    return `${err.message}${reason ? `: ${reason}` : ''}`.slice(0, 300);
  }
  return err instanceof Error ? err.message.slice(0, 300) : 'dial failed';
}
