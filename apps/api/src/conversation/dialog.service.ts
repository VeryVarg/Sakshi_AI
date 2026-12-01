import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { decideAdvice } from '../advice/advice.engine.js';
import { normalizeIndianMobile } from '../common/phone.js';
import { addMinutes, istNow, shiftDayKey, toMinuteOfDay } from '../common/time.js';
import { CallsService } from '../calls/calls.service.js';
import type { CallLogDocument } from '../calls/call-log.schema.js';
import { GeocodingService } from '../geocoding/geocoding.service.js';
import { RidersService } from '../riders/riders.service.js';
import type { RiderDocument } from '../riders/schemas/rider.schema.js';
import { composeAdviceBody, type DailyScript } from '../script/daily-script.js';
import { ForecastService } from '../weather/forecast.service.js';
import { ConfigService } from '@nestjs/config';
import { DialogEngine, hydrateSession, inboundMode, newSession, type DialogPorts, type DialogReply, type Session } from './dialog.engine.js';
import { NluService } from './nlu.service.js';
import { ConversationsService } from './conversations.service.js';
import { RouteService } from '../route/route.service.js';
import { describeDays } from './hinglish.js';
import { ConnectionWarmer, LOCATION_TURN_ORIGINS } from '../common/connection-warmer.js';
import type { VoiceTurnDto } from './voice-turn.dto.js';

/** Budget for the live forecast in call 1 step 3, inside the 2 s reply-gap target. */
const LIVE_FORECAST_BUDGET_MS = 1500;

@Injectable()
export class DialogService {
  private readonly logger = new Logger(DialogService.name);
  private readonly pilotCity: string | null;

  constructor(
    config: ConfigService,
    private readonly riders: RidersService,
    private readonly calls: CallsService,
    private readonly nlu: NluService,
    private readonly geo: GeocodingService,
    private readonly forecasts: ForecastService,
    private readonly warmer: ConnectionWarmer,
    private readonly conversations: ConversationsService,
    private readonly routes: RouteService,
  ) {
    this.pilotCity = config.get<string>('PILOT_CITY') || null;
  }

  async turn(dto: VoiceTurnDto): Promise<DialogReply> {
    const { reply } = await this.turnWithLanguage(dto);
    return reply;
  }

  async turnWithLanguage(dto: VoiceTurnDto): Promise<{ reply: DialogReply; language: Session['language'] }> {
    const started = Date.now();
    const phone = normalizeIndianMobile(dto.from);
    if (!phone) throw new BadRequestException('Unrecognised caller number');

    const { log, rider } = dto.direction === 'outbound' ? await this.loadOutbound(dto) : await this.loadInbound(dto, phone);
    // Everything pushed to the transcript from here on is this turn's part of the conversation.
    const turnStart = log.transcript.length;

    if (dto.event === 'no_hello') {
      // PRD §8: no "hello" after "Hello?" → end and count as a ring-out (applied on the status callback).
      log.noHello = true;
      log.transcript.push({ role: 'event', text: 'no_hello', at: new Date(), processingMs: null });
      await log.save();
      const language = rider?.language ?? 'hinglish';
      await this.conversations.recordTurn(log, {
        callSid: dto.callSid,
        direction: dto.direction,
        language,
        dialogState: (log.session as { state?: string } | null)?.state ?? null,
        messages: log.transcript.slice(turnStart),
        ended: true,
      });
      return { reply: { say: [], next: 'hangup', listenMs: 0 }, language };
    }

    const session: Session = hydrateSession(
      log.session as Partial<Session> | null,
      newSession(dto.direction === 'outbound' ? 'daily' : inboundMode(rider), rider?.language ?? 'hinglish'),
    );

    const engine = new DialogEngine(session, rider, this.ports(log, rider, dto, session)).withDailyScript(log.script as DailyScript | null);

    if (dto.text) log.transcript.push({ role: 'rider', text: dto.text, at: new Date(), processingMs: null });
    else if (dto.event !== 'utterance') log.transcript.push({ role: 'event', text: dto.event, at: new Date(), processingMs: null });

    if (dto.event === 'start' && log.purpose === 'daily') await this.calls.markAnswered(log.id);

    const reply = await engine.handle(
      dto.event === 'start'
        ? { type: 'start', text: dto.text, dailyScript: (log.script as DailyScript | null) ?? undefined }
        : dto.event === 'utterance'
          ? { type: 'utterance', text: dto.text ?? '' }
          : { type: dto.event },
    );

    const processingMs = Date.now() - started;
    for (const line of reply.say) log.transcript.push({ role: 'sakshi', text: line, at: new Date(), processingMs });
    log.session = engine.session as unknown as Record<string, unknown>;
    for (const f of engine.session.flags) if (!log.flags.includes(f)) log.flags.push(f);
    if (reply.next === 'hangup' && !log.endedAt && log.purpose === 'inbound') {
      log.endedAt = new Date();
      log.status = 'completed';
    }
    log.markModified('session');
    await log.save();
    await this.conversations.recordTurn(log, {
      callSid: dto.callSid,
      direction: dto.direction,
      language: engine.session.language,
      dialogState: engine.session.state,
      messages: log.transcript.slice(turnStart),
      ended: reply.next === 'hangup' || dto.event === 'hangup',
    });

    // The next rider turn will hit the LLM, MapmyIndia and Open-Meteo: keep those connections warm.
    if (reply.next === 'listen' && ['ask_location', 'confirm_location', 'ask_new_location', 'confirm_new_location'].includes(engine.session.state)) {
      this.warmer.hold(LOCATION_TURN_ORIGINS);
    }

    if (processingMs > 2000) this.logger.warn(`Slow turn ${processingMs} ms on ${dto.callSid} (target < 2000 ms p95)`);
    return { reply, language: engine.session.language };
  }

  private async loadOutbound(dto: VoiceTurnDto): Promise<{ log: CallLogDocument; rider: RiderDocument | null }> {
    const log =
      (dto.customField ? await this.calls.findById(dto.customField) : null) ?? (await this.calls.findByProviderSid(dto.callSid));
    if (!log || log.purpose !== 'daily') throw new NotFoundException('Unknown outbound call');
    const rider = log.riderId ? await this.riders.getById(log.riderId) : null;
    return { log, rider };
  }

  private async loadInbound(dto: VoiceTurnDto, phone: string): Promise<{ log: CallLogDocument; rider: RiderDocument }> {
    const rider = (await this.riders.findByPhone(phone)) ?? (await this.riders.findOrCreate(phone));
    const log = (await this.calls.findByProviderSid(dto.callSid)) ?? (await this.calls.createInbound(phone, rider._id, dto.callSid));
    return { log, rider };
  }

  /** What Sakshi knows about the rider, in plain words for the LLM. */
  private riderProfile(rider: RiderDocument | null): string | null {
    if (!rider || !rider.callTime) return null;
    const parts = [
      `status ${rider.status}`,
      rider.location ? `lives in ${rider.location.label}` : null,
      rider.leavingTime ? `leaves home at ${rider.leavingTime}` : null,
      `Sakshi calls ${describeDays(rider.activeDays, 'english')} at ${rider.callTime}`,
      rider.returnTime ? `returns home around ${rider.returnTime}` : null,
    ];
    return parts.filter(Boolean).join('; ');
  }

  private ports(log: CallLogDocument, rider: RiderDocument | null, dto: VoiceTurnDto, session: Session): DialogPorts {
    const requireRider = () => {
      if (!rider) throw new NotFoundException('Rider not found for call');
      return rider;
    };
    const evidence = (e: { prompt: string | null; utterance: string; valueDelivered?: boolean }) => ({
      channel: (dto.direction === 'inbound' ? 'inbound_call' : 'outbound_call') as 'inbound_call' | 'outbound_call',
      callSid: dto.callSid,
      prompt: e.prompt,
      riderUtterance: e.utterance,
      valueDelivered: e.valueDelivered,
    });

    return {
      pilotCity: this.pilotCity,
      now: () => new Date(),
      geocode: async (place, city) => {
        const loc = await this.geo.geocode(place, city);
        // Warm the forecast while Sakshi asks "…, sahi hai?", so the value line is ready on "haan".
        if (loc) void this.forecasts.prefetch(loc).catch(() => undefined);
        return loc;
      },
      forecastNow: async (coords) => {
        const result = await Promise.race([
          this.forecasts.getForCall(coords),
          new Promise<null>((r) => setTimeout(() => r(null), LIVE_FORECAST_BUDGET_MS)),
        ]);
        return result && result.ok ? result.forecast : null;
      },
      todaysAdviceBody: async () => {
        const r = requireRider();
        if (!r.location || !r.leavingTime) return null;
        const fetched = await this.forecasts.getForCall(r.location);
        if (!fetched.ok) return null;
        const local = istNow();
        // After today's leaving time, talk about tomorrow.
        const dayKey = local.minuteOfDay > toMinuteOfDay(r.leavingTime) ? shiftDayKey(local.dayKey, 1) : local.dayKey;
        const advice = decideAdvice({ forecast: fetched.forecast, dayKey, leavingTime: r.leavingTime, returnTime: r.returnTime });
        return advice.kind === 'no_data' ? null : composeAdviceBody(advice, r.language);
      },
      extractPlace: (t) => this.nlu.extractPlace(t),
      extractTime: (t, p) => this.nlu.extractTime(t, p),
      extractDays: (t) => this.nlu.extractDays(t),
      classifyRequest: (t, ctx) => {
        // Previous turns (the current rider line is already the last transcript entry).
        const turns = log.transcript.filter((x) => x.role !== 'event');
        const prior = turns.length && turns[turns.length - 1].role === 'rider' && turns[turns.length - 1].text === t ? turns.slice(0, -1) : turns;
        return this.nlu.classifyRequest(t, {
          ...ctx,
          mode: session.mode,
          language: session.language,
          history: prior.slice(-8).map((x) => ({ role: x.role as 'rider' | 'sakshi', text: x.text })),
          riderProfile: this.riderProfile(rider),
        });
      },
      saveLocation: async (loc) => {
        const r = requireRider();
        await this.riders.setLocation(r, toRiderLocation(loc));
        // A new start changes the route (only once a route exists, i.e. after opt-in).
        if (r.destination && r.callTime) this.routes.fixRouteInBackground(r);
      },
      saveDestination: async (loc) => this.riders.setDestination(requireRider(), toRiderLocation(loc)),
      markDestinationFailed: async () => this.riders.markDestinationFailed(requireRider()),
      optIn: async (schedule, e, action) => {
        const r = requireRider();
        await this.riders.optIn(r, schedule, evidence(e), action);
        // Fix the route once, after the schedule exists; the call does not wait for Mappls.
        if (r.destination) this.routes.fixRouteInBackground(r);
      },
      optOut: (e) => this.riders.optOut(requireRider(), evidence(e)),
      pause: () => this.riders.pauseByRider(requireRider()),
      setCallTime: (t) => this.riders.setCallTime(requireRider(), t),
      setLeavingAndCallTime: async (leave, call) => {
        const r = requireRider();
        r.leavingTime = leave;
        await this.riders.setCallTime(r, call ?? addMinutes(leave, -30));
      },
      setReturnTime: (t) => this.riders.setReturnTime(requireRider(), t),
      setLanguage: (lang) => this.riders.setLanguage(requireRider(), lang),
      recordFeedback: async (label) => {
        log.feedbackOnPreviousDay = label;
      },
      recordRequest: async (type, utterance) => {
        log.requests.push({ type, utterance, at: new Date() });
      },
      flag: async (reason) => {
        if (rider) await this.riders.flag(rider._id, reason);
      },
    };
  }
}

function toRiderLocation(loc: { label: string; formattedAddress: string; latitude: number; longitude: number; city: string | null }) {
  return { label: loc.label, formattedAddress: loc.formattedAddress, latitude: loc.latitude, longitude: loc.longitude, city: loc.city };
}
