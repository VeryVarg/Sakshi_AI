import { feltCondition } from '../advice/advice.engine.js';
import { addMinutes } from '../common/time.js';
import { nextCallOffset } from '../common/schedule.js';
import type { FeedbackLabel } from '../calls/call-log.schema.js';
import type { GeocodedLocation } from '../geocoding/geocoding.service.js';
import type { DailyScript, Language } from '../script/daily-script.js';
import { Lines, speakNextCall } from '../script/lines.js';
import type { Forecast } from '../weather/forecast.types.js';
import { detectsEnglish, isStopRequest, normalizeUtterance, parseActiveDays, parseTimeOfDay, parseYesNo, quickPlaceGuess, samePlace } from './hinglish.js';
import type { ClassifiedRequest } from './nlu.service.js';
import { verifyFreeReply } from '../script/free-reply.js';

/**
 * Turn-by-turn dialog for every call (PRD §8): call 1 set-up, resume for a
 * paused/stopped rider who calls in, requests from an active rider, and the
 * listening window after the daily forecast.
 *
 * The engine is a state machine over a serialisable Session. All side
 * effects go through DialogPorts so the flow is unit-testable. Every slot is
 * read back and confirmed before it is stored; the consent step accepts only
 * a clear "yes".
 */

export type DialogMode = 'onboarding' | 'resume' | 'requests' | 'daily';
export type Slot = 'location' | 'destination' | 'leaving' | 'days' | 'call_time' | 'new_location' | 'new_call_time';

export interface Session {
  mode: DialogMode;
  state: string;
  language: Language;
  attempts: Partial<Record<Slot, number>>;
  silences: number;
  consentAsks: number;
  draft: {
    location?: GeocodedLocation;
    destination?: GeocodedLocation;
    pendingDestination?: GeocodedLocation;
    leavingTime?: string;
    activeDays?: number[];
    callTime?: string;
    pendingTime?: string;
    pendingLocation?: GeocodedLocation;
    pendingDays?: number[];
    /** Call 1 step 3 played a forecast before any ask. */
    valueDelivered?: boolean;
  };
  /** Call 1 reached the permission ask with a confirmed location (PRD §6 "Call 1 completion"). */
  reachedAsk: boolean;
  /** The last question asked, kept as consent evidence. */
  lastPrompt: string | null;
  feedbackAsked: boolean;
  /** Consecutive turns with no action (small talk); caps how long a call can drift. */
  idleTurns: number;
  ended: boolean;
  flags: string[];
}

export interface DialogRider {
  status: 'onboarding' | 'active' | 'paused' | 'stopped';
  language: Language;
  location: { label: string; latitude: number; longitude: number } | null;
  leavingTime: string | null;
  callTime: string | null;
  activeDays: number[];
}

export interface DialogPorts {
  pilotCity: string | null;
  now(): Date;
  geocode(place: string, cityHint: string | null): Promise<GeocodedLocation | null>;
  /** Live forecast within the reply-gap budget, or null. */
  forecastNow(coords: { latitude: number; longitude: number }): Promise<Forecast | null>;
  /** Today's advice body for a resume call, or null when no data. */
  todaysAdviceBody(): Promise<string | null>;
  extractPlace(text: string): Promise<string | null>;
  extractTime(text: string, period?: 'am' | 'pm'): Promise<string | null>;
  extractDays(text: string): Promise<number[] | null>;
  /** Understands a turn in context (the service adds history, profile and mode). */
  classifyRequest(text: string, ctx: { feedbackAsked: boolean; currentQuestion?: string | null }): Promise<ClassifiedRequest>;
  saveLocation(loc: GeocodedLocation): Promise<void>;
  /** Office / college the rider rides to (v1 route weather). */
  saveDestination(loc: GeocodedLocation): Promise<void>;
  /** Destination not understood after 2 retries: old location-only behaviour, rider flagged. */
  markDestinationFailed(): Promise<void>;
  optIn(
    schedule: { leavingTime: string; callTime: string; activeDays: number[] },
    evidence: { prompt: string | null; utterance: string; valueDelivered?: boolean },
    action: 'opt_in' | 'resume',
  ): Promise<void>;
  optOut(evidence: { prompt: string | null; utterance: string }): Promise<void>;
  pause(): Promise<void>;
  setCallTime(callTime: string): Promise<void>;
  setLeavingAndCallTime(leavingTime: string, callTime: string): Promise<void>;
  setReturnTime(returnTime: string): Promise<void>;
  setLanguage(lang: Language): Promise<void>;
  recordFeedback(label: FeedbackLabel): Promise<void>;
  recordRequest(type: string, utterance: string): Promise<void>;
  flag(reason: string): Promise<void>;
}

export type DialogEvent =
  | { type: 'start'; text?: string; dailyScript?: DailyScript }
  | { type: 'utterance'; text: string }
  | { type: 'silence' }
  | { type: 'hangup' };

export interface DialogReply {
  say: string[];
  next: 'listen' | 'hangup';
  /** How long the voice layer waits for speech before sending 'silence'. */
  listenMs: number;
}

/** PRD §8 timings. */
export const LISTEN = {
  question: 5000,
  afterSilencePrompt: 10_000,
  closingWindow: 2000,
  riderSpeaksFirst: 2500,
} as const;

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
/** Small-talk turns in a row before Sakshi politely wraps up. */
const MAX_IDLE_TURNS = 6;
/** Intents that are conversation, not an action. */
const CONVERSATIONAL = new Set(['smalltalk', 'nothing', 'out_of_scope', 'who_is_this', 'ask_forecast', 'ask_schedule']);

export function newSession(mode: DialogMode, language: Language): Session {
  return {
    mode,
    state: 'init',
    language,
    attempts: {},
    silences: 0,
    consentAsks: 0,
    draft: {},
    lastPrompt: null,
    feedbackAsked: false,
    idleTurns: 0,
    reachedAsk: false,
    ended: false,
    flags: [],
  };
}

/**
 * Rebuilds a session loaded from storage. Storage may drop empty objects or
 * predate a field, so every field falls back to its default.
 */
export function hydrateSession(stored: Partial<Session> | null | undefined, fallback: Session): Session {
  if (!stored) return fallback;
  return {
    ...fallback,
    ...stored,
    attempts: { ...stored.attempts },
    draft: { ...stored.draft },
    flags: [...(stored.flags ?? [])],
  };
}

/** Picks the dialog mode for an inbound caller (PRD §8 "No pickup": a recognised caller resumes). */
export function inboundMode(rider: DialogRider | null): DialogMode {
  if (!rider) return 'onboarding';
  const setUp = rider.location && rider.leavingTime && rider.callTime;
  if (rider.status === 'active') return 'requests';
  if ((rider.status === 'paused' || rider.status === 'stopped') && setUp) return 'resume';
  return 'onboarding';
}

export { nextCallOffset } from '../common/schedule.js';

export class DialogEngine {
  constructor(
    private readonly s: Session,
    private readonly rider: DialogRider | null,
    private readonly ports: DialogPorts,
  ) {}

  get session(): Session {
    return this.s;
  }

  private get l(): Language {
    return this.s.language;
  }

  private ask(lines: string[], listenMs: number = LISTEN.question): DialogReply {
    this.s.lastPrompt = lines[lines.length - 1] ?? null;
    return { say: lines, next: 'listen', listenMs };
  }

  private end(lines: string[]): DialogReply {
    this.s.ended = true;
    return { say: lines, next: 'hangup', listenMs: 0 };
  }

  private async addFlag(reason: string) {
    if (!this.s.flags.includes(reason)) this.s.flags.push(reason);
    await this.ports.flag(reason);
  }

  async handle(event: DialogEvent): Promise<DialogReply> {
    if (this.s.ended) return { say: [], next: 'hangup', listenMs: 0 };

    if (event.type === 'hangup') {
      this.s.ended = true;
      if (this.s.mode === 'onboarding' && this.s.state !== 'closed') {
        await this.addFlag('onboarding_incomplete');
      }
      return { say: [], next: 'hangup', listenMs: 0 };
    }

    if (event.type === 'start') return this.start(event);

    if (event.type === 'silence') return this.onSilence();

    // Utterance.
    this.s.silences = 0;
    const text = event.text.trim();
    if (!text) return this.onSilence();

    if (this.l === 'hinglish' && detectsEnglish(text)) {
      this.s.language = 'english';
      await this.ports.setLanguage('english');
    }

    // Opt-out is honoured in every state, before anything else.
    if (isStopRequest(text)) {
      await this.ports.optOut({ prompt: this.s.lastPrompt, utterance: text });
      return this.end([Lines.stopped(this.l)]);
    }

    return this.onUtterance(text);
  }

  // ------------------------------------------------------------------- start

  private async start(event: Extract<DialogEvent, { type: 'start' }>): Promise<DialogReply> {
    switch (this.s.mode) {
      case 'onboarding':
        // PRD step 1: let the caller speak first, then introduce.
        this.s.state = 'await_opening';
        return { say: [], next: 'listen', listenMs: LISTEN.riderSpeaksFirst };

      case 'requests':
        this.s.state = 'requests';
        return this.ask([Lines.greetingActive(this.l)]);

      case 'resume': {
        const body = await this.ports.todaysAdviceBody();
        this.s.state = 'confirm_resume';
        return this.ask([Lines.greetingResume(this.l), ...(body ? [body] : []), Lines.askResume(this.l, this.rider!.callTime!)]);
      }

      case 'daily': {
        const script = event.dailyScript;
        if (!script) throw new Error('daily call started without a script');
        // The rider's "hello" may itself be "haan, kaun?".
        if (event.text && /\b(kaun|kon|who)\b/i.test(event.text)) {
          this.s.state = 'await_kaun_ack';
          return this.ask([Lines.whoIsThis(this.l)]);
        }
        return this.playDaily(script);
      }
    }
  }

  private dailyScript: DailyScript | null = null;

  /** Sets the script for a daily session that is resumed from storage. */
  withDailyScript(script: DailyScript | null): this {
    this.dailyScript = script;
    return this;
  }

  private playDaily(script: DailyScript): DialogReply {
    this.dailyScript = script;
    const lines = [script.opening, script.body];
    if (script.feedbackQuestion) {
      this.s.feedbackAsked = true;
      this.s.state = 'await_feedback';
      return this.ask([...lines, script.feedbackQuestion]);
    }
    this.s.state = 'closing_window';
    return { say: lines, next: 'listen', listenMs: LISTEN.closingWindow };
  }

  // ----------------------------------------------------------------- silence

  private async onSilence(): Promise<DialogReply> {
    switch (this.s.state) {
      case 'await_opening':
        return this.introduce();
      case 'closing_window':
        return this.end([this.dailyScript?.closing ?? Lines.okBye(this.l)]);
      case 'await_feedback':
        this.s.state = 'closing_window';
        return { say: [], next: 'listen', listenMs: LISTEN.closingWindow };
    }
    this.s.silences += 1;
    if (this.s.silences === 1) {
      return { say: [Lines.silencePrompt(this.l)], next: 'listen', listenMs: LISTEN.afterSilencePrompt };
    }
    await this.addFlag('incomplete_silence');
    return this.end([Lines.silenceClose(this.l)]);
  }

  // -------------------------------------------------------------- utterances

  private async onUtterance(text: string): Promise<DialogReply> {
    switch (this.s.state) {
      // Onboarding (call 1).
      case 'await_opening':
        return this.introduce();
      case 'ask_location':
        return this.onLocation(text, 'location');
      case 'confirm_location':
        return this.onConfirmLocation(text);
      case 'ask_destination':
        return this.onDestination(text);
      case 'confirm_destination':
        return this.onConfirmDestination(text);
      case 'ask_leaving':
        return this.onLeaving(text);
      case 'confirm_leaving':
        return this.onConfirmLeaving(text);
      case 'ask_days':
        return this.onDays(text);
      case 'confirm_days':
        return this.onConfirmDays(text);
      case 'ask_permission':
        return this.onPermission(text);
      case 'ask_call_time':
        return this.onCallTime(text);
      case 'confirm_call_time':
        return this.onConfirmCallTime(text);

      // Resume.
      case 'confirm_resume':
        return this.onConfirmResume(text);
      case 'confirm_resume_time':
        return this.onConfirmResumeTime(text);

      // Daily call.
      case 'await_kaun_ack':
        return this.onKaunAck(text);
      case 'await_feedback':
        return this.onFeedback(text);
      case 'closing_window':
      case 'requests':
        return this.onRequest(text);

      // Requests sub-flows.
      case 'confirm_new_call_time':
        return this.onConfirmNewCallTime(text);
      case 'confirm_new_leaving':
        return this.onConfirmNewLeaving(text);
      case 'ask_new_location':
        return this.onLocation(text, 'new_location');
      case 'confirm_new_location':
        return this.onConfirmNewLocation(text);
      case 'ask_new_call_time':
        return this.onNewCallTime(text);
      case 'ask_new_leaving':
        return this.onNewLeaving(text);
    }
    return this.ask([Lines.sayAgain(this.l)]);
  }

  // ----------------------------------------------------------- repair ladder

  /**
   * PRD §8 mishearing: 1st rephrase, 2nd give choices or an example, 3rd one
   * last try; then skip the slot and flag the call for manual review.
   */
  private async repair(slot: Slot): Promise<DialogReply> {
    const n = (this.s.attempts[slot] = (this.s.attempts[slot] ?? 0) + 1);
    const l = this.l;
    const ladders: Record<Slot, [string, string, string]> = {
      location: [Lines.askLocationAgain(l), Lines.locationChoices(l), Lines.locationLastTry(l)],
      destination: [Lines.askDestinationAgain(l), Lines.askDestinationAgain(l), Lines.askDestinationAgain(l)],
      new_location: [Lines.askNewPlace(l), Lines.locationChoices(l), Lines.locationLastTry(l)],
      leaving: [Lines.leavingRephrase(l), Lines.leavingChoices(l), Lines.leavingLastTry(l)],
      days: [Lines.daysRephrase(l), Lines.daysChoices(l), Lines.daysChoices(l)],
      call_time: [Lines.askWhichCallTime(l), Lines.callTimeChoices(l), Lines.leavingLastTry(l)],
      new_call_time: [Lines.askWhichCallTime(l), Lines.callTimeChoices(l), Lines.leavingLastTry(l)],
    };
    if (n <= 3) return this.ask([ladders[slot][n - 1]]);

    await this.addFlag(`slot_unparsed_${slot}`);
    switch (slot) {
      case 'days':
        // Not fatal: keep the proposed default and move on.
        this.s.draft.activeDays = ALL_DAYS;
        return this.askPermission([]);
      case 'new_location':
      case 'new_call_time':
        this.s.state = 'requests';
        return this.ask([Lines.sayAgain(l)]);
      default:
        // Without location, leaving time or a call time there is nothing to schedule.
        return this.end([Lines.couldNotUnderstandClose(l)]);
    }
  }

  // --------------------------------------------------------------- onboarding

  private introduce(): DialogReply {
    this.s.state = 'ask_location';
    return this.ask([Lines.open(this.l), Lines.askLocation(this.l, this.ports.pilotCity)]);
  }

  private async onLocation(text: string, slot: 'location' | 'new_location'): Promise<DialogReply> {
    // Speculative execution: geocode a rule-based guess while the LLM extracts the place.
    // If they agree, the lookup is already done; otherwise the LLM's answer is geocoded.
    const guess = quickPlaceGuess(text);
    const speculative = guess ? this.ports.geocode(guess, this.ports.pilotCity) : null;
    speculative?.catch(() => null);
    const place = await this.ports.extractPlace(text);
    const geo = !place
      ? null
      : guess && samePlace(place, guess)
        ? await speculative
        : await this.ports.geocode(place, this.ports.pilotCity);
    if (!geo) return place ? this.repair(slot) : this.bridge(text, () => this.repair(slot));
    this.s.draft.pendingLocation = geo;
    this.s.state = slot === 'location' ? 'confirm_location' : 'confirm_new_location';
    return this.ask([Lines.confirmLocation(this.l, geo.label)]);
  }

  private async onConfirmLocation(text: string): Promise<DialogReply> {
    const yn = parseYesNo(text);
    if (yn === 'yes') {
      const loc = this.s.draft.pendingLocation!;
      this.s.draft.location = loc;
      await this.ports.saveLocation(loc);
      // PRD step 3: value before asks. Skipped entirely if the forecast fails.
      const forecast = await this.ports.forecastNow(loc);
      const value = forecast ? Lines.value(this.l, loc.area, feltCondition(forecast)) : null;
      this.s.draft.valueDelivered = value !== null && forecast?.current !== null;
      this.s.state = 'ask_destination';
      return this.ask([...(value ? [value] : []), Lines.askDestination(this.l)]);
    }
    if (yn === 'no' || yn === 'unsure') {
      this.s.attempts.location = (this.s.attempts.location ?? 0) + 1;
      this.s.state = 'ask_location';
      return this.ask([Lines.askLocationAgain(this.l)]);
    }
    // Neither yes nor no: they probably said the place again, differently.
    return this.onLocation(text, 'location');
  }

  // v1: where the rider rides to. The route is fixed from it after opt-in.
  private async onDestination(text: string): Promise<DialogReply> {
    const place = await this.ports.extractPlace(text);
    const geo = place ? await this.ports.geocode(place, this.s.draft.location?.city ?? this.ports.pilotCity) : null;
    if (!geo) return place ? this.retryDestination() : this.bridge(text, () => this.retryDestination());
    this.s.draft.pendingDestination = geo;
    this.s.state = 'confirm_destination';
    return this.ask([Lines.confirmLocation(this.l, geo.label)]);
  }

  private async onConfirmDestination(text: string): Promise<DialogReply> {
    const yn = parseYesNo(text);
    if (yn === 'yes') {
      const loc = this.s.draft.pendingDestination!;
      this.s.draft.destination = loc;
      await this.ports.saveDestination(loc);
      this.s.state = 'ask_leaving';
      return this.ask([Lines.askLeaving(this.l)]);
    }
    if (yn === 'no' || yn === 'unsure') return this.retryDestination();
    // Neither yes nor no: they probably said the place again.
    return this.onDestination(text);
  }

  /** Re-ask up to 2 times; then carry on without a destination (location-only calls) and flag the rider. */
  private async retryDestination(): Promise<DialogReply> {
    const n = (this.s.attempts.destination = (this.s.attempts.destination ?? 0) + 1);
    if (n <= 2) {
      this.s.state = 'ask_destination';
      return this.ask([Lines.askDestinationAgain(this.l)]);
    }
    if (!this.s.flags.includes('destination_failed')) this.s.flags.push('destination_failed');
    await this.ports.markDestinationFailed();
    this.s.state = 'ask_leaving';
    return this.ask([Lines.noProblem(this.l), Lines.askLeaving(this.l)]);
  }

  private async onLeaving(text: string): Promise<DialogReply> {
    const t = await this.ports.extractTime(text, 'am');
    if (!t) return this.bridge(text, () => this.repair('leaving'));
    this.s.draft.pendingTime = t;
    this.s.state = 'confirm_leaving';
    return this.ask([Lines.confirmTime(this.l, t)]);
  }

  private async onConfirmLeaving(text: string): Promise<DialogReply> {
    const yn = parseYesNo(text);
    if (yn === 'yes') {
      this.s.draft.leavingTime = this.s.draft.pendingTime!;
      this.s.state = 'ask_days';
      return this.ask([Lines.proposeDays(this.l)]);
    }
    const t = await this.ports.extractTime(text, 'am');
    if (t) {
      this.s.draft.pendingTime = t;
      return this.ask([Lines.confirmTime(this.l, t)]);
    }
    this.s.state = 'ask_leaving';
    return yn === null ? this.repair('leaving') : this.ask([Lines.askLeavingAgain(this.l)]);
  }

  private async onDays(text: string): Promise<DialogReply> {
    const yn = parseYesNo(text);
    // A bare "haan" to "roz call karun?" needs no LLM round-trip.
    const days = parseActiveDays(text) ?? (yn === 'yes' ? null : await this.ports.extractDays(text));
    if (days) {
      if (days.length === 7) {
        this.s.draft.activeDays = ALL_DAYS;
        return this.askPermission([]);
      }
      this.s.draft.pendingDays = days;
      this.s.state = 'confirm_days';
      return this.ask([Lines.confirmDays(this.l, days)]);
    }
    if (yn === 'yes') {
      // Agreed to "roz".
      this.s.draft.activeDays = ALL_DAYS;
      return this.askPermission([]);
    }
    return this.bridge(text, () => this.repair('days'));
  }

  private async onConfirmDays(text: string): Promise<DialogReply> {
    const yn = parseYesNo(text);
    if (yn === 'yes') {
      this.s.draft.activeDays = this.s.draft.pendingDays!;
      return this.askPermission([]);
    }
    this.s.state = 'ask_days';
    const days = await this.ports.extractDays(text);
    if (days) return this.onDays(text);
    return this.ask([Lines.daysRephrase(this.l)]);
  }

  private defaultCallTime(): string {
    return addMinutes(this.s.draft.leavingTime ?? this.rider?.leavingTime ?? '08:30', -30);
  }

  private askPermission(prefix: string[]): DialogReply {
    this.s.state = 'ask_permission';
    this.s.reachedAsk = true;
    return this.ask([...prefix, Lines.askPermission(this.l, this.defaultCallTime())]);
  }

  /** PRD step 6: only a clear yes counts; "dekhte hain" counts as no and is asked once more. */
  private async onPermission(text: string): Promise<DialogReply> {
    const yn = parseYesNo(text);
    // "haan, saade saat baje karna" is a yes with a different time: read it back.
    const spoken = yn === 'yes' ? (parseTimeOfDay(text)?.hhmm ?? null) : await this.ports.extractTime(text, 'am');
    const otherTime = spoken && spoken !== this.defaultCallTime() ? spoken : null;
    if (otherTime) {
      this.s.draft.pendingTime = otherTime;
      this.s.state = 'confirm_call_time';
      return this.ask([Lines.confirmTime(this.l, otherTime)]);
    }
    if (yn === 'yes') {
      this.s.draft.callTime = this.defaultCallTime();
      return this.completeOptIn(text);
    }
    if (yn === 'no') {
      this.s.state = 'ask_call_time';
      return this.ask([Lines.askWhichCallTime(this.l)]);
    }
    const unclear = async () => {
      this.s.consentAsks += 1;
      if (this.s.consentAsks >= 2) {
        this.s.state = 'closed';
        return this.end([Lines.noConsentClose(this.l)]);
      }
      return this.ask([Lines.askPermissionAgain(this.l, this.defaultCallTime())]);
    };
    // A hedge ("dekhte hain") is not consent. A question ("kitne paise lagenge?") gets an answer and the ask again.
    return yn === 'unsure' ? unclear() : this.bridge(text, unclear);
  }

  private async onCallTime(text: string): Promise<DialogReply> {
    const t = await this.ports.extractTime(text, 'am');
    if (!t) {
      if (parseYesNo(text) === 'no' || (this.s.attempts.call_time ?? 0) >= 3) {
        this.s.state = 'closed';
        return this.end([Lines.noConsentClose(this.l)]);
      }
      return this.repair('call_time');
    }
    this.s.draft.pendingTime = t;
    this.s.state = 'confirm_call_time';
    return this.ask([Lines.confirmTime(this.l, t)]);
  }

  private async onConfirmCallTime(text: string): Promise<DialogReply> {
    const yn = parseYesNo(text);
    if (yn === 'yes') {
      this.s.draft.callTime = this.s.draft.pendingTime!;
      return this.completeOptIn(text);
    }
    this.s.state = 'ask_call_time';
    return this.onCallTime(text);
  }

  private async completeOptIn(utterance: string): Promise<DialogReply> {
    const { leavingTime, callTime, activeDays } = this.s.draft;
    await this.ports.optIn(
      { leavingTime: leavingTime!, callTime: callTime!, activeDays: activeDays ?? ALL_DAYS },
      { prompt: this.s.lastPrompt, utterance, valueDelivered: this.s.draft.valueDelivered === true },
      'opt_in',
    );
    this.s.state = 'closed';
    const next = nextCallOffset(activeDays ?? ALL_DAYS, callTime!, this.ports.now());
    return this.end([Lines.close(this.l, speakNextCall(next.daysAhead, next.weekday, callTime!, this.l))]);
  }

  // ------------------------------------------------------------------- resume

  /** PRD §8: a recognised caller resumes with a fresh, explicit yes. */
  private async onConfirmResume(text: string): Promise<DialogReply> {
    const yn = parseYesNo(text);
    const spoken = yn === 'yes' ? (parseTimeOfDay(text)?.hhmm ?? null) : await this.ports.extractTime(text, 'am');
    const other = spoken && spoken !== this.rider!.callTime ? spoken : null;
    if (yn === 'yes' && !other) return this.completeResume(this.rider!.callTime!, text);
    if (other) {
      this.s.draft.pendingTime = other;
      this.s.state = 'confirm_resume_time';
      return this.ask([Lines.confirmTime(this.l, other)]);
    }
    if (yn === 'no') {
      this.s.state = 'closed';
      return this.end([Lines.noConsentClose(this.l)]);
    }
    this.s.consentAsks += 1;
    if (this.s.consentAsks >= 2) {
      this.s.state = 'closed';
      return this.end([Lines.noConsentClose(this.l)]);
    }
    return this.ask([Lines.askResume(this.l, this.rider!.callTime!)]);
  }

  private async onConfirmResumeTime(text: string): Promise<DialogReply> {
    if (parseYesNo(text) === 'yes') return this.completeResume(this.s.draft.pendingTime!, text);
    this.s.state = 'confirm_resume';
    return this.onConfirmResume(text);
  }

  private async completeResume(callTime: string, utterance: string): Promise<DialogReply> {
    const r = this.rider!;
    await this.ports.optIn(
      { leavingTime: r.leavingTime!, callTime, activeDays: r.activeDays },
      { prompt: this.s.lastPrompt, utterance },
      'resume',
    );
    this.s.state = 'closed';
    const next = nextCallOffset(r.activeDays, callTime, this.ports.now());
    return this.end([Lines.close(this.l, speakNextCall(next.daysAhead, next.weekday, callTime, this.l))]);
  }

  // -------------------------------------------------------------------- daily

  private async onKaunAck(text: string): Promise<DialogReply> {
    const yn = parseYesNo(text);
    if (yn === 'no') {
      // Someone who did not sign up: stop calling this number at once.
      await this.ports.optOut({ prompt: this.s.lastPrompt, utterance: text });
      await this.addFlag('wrong_person');
      return this.end([Lines.wrongPerson(this.l)]);
    }
    if (!this.dailyScript) return this.end([Lines.okBye(this.l)]);
    return this.playDaily({ ...this.dailyScript, opening: '' });
  }

  private async onFeedback(text: string): Promise<DialogReply> {
    const t = normalizeUtterance(text);
    const saysWet = /\s(bheeg|bheega|bheege|bheegi|bhig|geela|geele|wet|soaked|भीग)/.test(t);
    // Only a negation of the wetting itself means dry: "bheeg gaya, umbrella nahi tha" is wet.
    const wetNegated =
      /\s(nahi|nahin|na|not|didnt|didn t)\s(\S+\s)?(bheeg|bheega|bheege|bheegi|bhig|geela|wet|भीग)/.test(t) ||
      /\s(bheeg|bheega|bheege|bheegi|bhig|geela|wet|भीग)\S*\s(nahi|nahin|नहीं)/.test(t);
    const yn = parseYesNo(text);
    let label: 'got_wet' | 'stayed_dry' | 'unclear';
    if (saysWet && !wetNegated) label = 'got_wet';
    else if (saysWet && wetNegated) label = 'stayed_dry';
    else if (yn === 'no' || /\s(bach gaye|bach gaya|bach gayi|dry|sukha)\s/.test(t)) label = 'stayed_dry';
    else {
      const c = await this.ports.classifyRequest(text, { feedbackAsked: true });
      if (c.intent === 'feedback_got_wet') label = 'got_wet';
      else if (c.intent === 'feedback_stayed_dry') label = 'stayed_dry';
      else if (c.intent !== 'nothing') return this.onRequest(text, c);
      else label = 'unclear';
    }
    await this.ports.recordFeedback(label);
    this.s.state = 'closing_window';
    const ack = label === 'got_wet' ? [Lines.feedbackWet(this.l)] : label === 'stayed_dry' ? [Lines.feedbackDry(this.l)] : [];
    return { say: ack, next: 'listen', listenMs: LISTEN.closingWindow };
  }

  // ------------------------------------------------------------- conversation

  /** The LLM's reply if it passes the guardrail, else the fixed fallback line. */
  private safeReply(c: ClassifiedRequest, fallback: string): string {
    return c.reply && verifyFreeReply(c.reply, this.l).ok ? c.reply.trim() : fallback;
  }

  /**
   * Set-up turn that did not answer the question (a question of their own,
   * small talk): answer it, then ask Sakshi's question again. Does not count
   * as a failed attempt. Anything else goes to `fallback` (the repair ladder).
   */
  private async bridge(text: string, fallback: () => Promise<DialogReply>): Promise<DialogReply> {
    const question = this.s.lastPrompt;
    if (!question || text.trim().split(/\s+/).length < 2 || this.s.idleTurns >= MAX_IDLE_TURNS) return fallback();
    const c = await this.ports.classifyRequest(text, { feedbackAsked: false, currentQuestion: question });
    if (c.intent === 'stop') {
      await this.ports.optOut({ prompt: question, utterance: text });
      return this.end([Lines.stopped(this.l)]);
    }
    if (!CONVERSATIONAL.has(c.intent)) return fallback();
    const reply = this.safeReply(c, c.intent === 'out_of_scope' ? Lines.outOfScope(this.l) : '');
    if (!reply) return fallback();
    this.s.idleTurns += 1;
    await this.ports.recordRequest(c.intent, text);
    return this.ask([reply, question]);
  }

  // ----------------------------------------------------------------- requests

  private afterRequest(lines: string[], askMore = true): DialogReply {
    if (this.s.mode === 'daily') {
      this.s.state = 'closing_window';
      return { say: lines, next: 'listen', listenMs: LISTEN.closingWindow };
    }
    this.s.state = 'requests';
    return this.ask(askMore ? [...lines, Lines.anythingElse(this.l)] : lines);
  }

  /** Conversational turn: reply, keep the call open, but wrap up after too much drift. */
  private converse(c: ClassifiedRequest, fallback: string, askMore = false): DialogReply {
    this.s.idleTurns += 1;
    if (this.s.idleTurns > MAX_IDLE_TURNS) return this.end([Lines.idleGoodbye(this.l)]);
    return this.afterRequest([this.safeReply(c, fallback)], askMore);
  }

  /** PRD §7 P0 requests: change call time, change location, pause, feedback, stop. */
  private async onRequest(text: string, pre?: ClassifiedRequest): Promise<DialogReply> {
    const c = pre ?? (await this.ports.classifyRequest(text, { feedbackAsked: this.s.feedbackAsked }));
    await this.ports.recordRequest(c.intent, text);
    const l = this.l;
    if (!CONVERSATIONAL.has(c.intent)) this.s.idleTurns = 0;

    switch (c.intent) {
      case 'ask_forecast': {
        // Weather only ever comes from the rule engine, never from the LLM's reply.
        const body = await this.ports.todaysAdviceBody();
        this.s.idleTurns = 0;
        return this.afterRequest([body ?? Lines.noForecastNow(l)]);
      }
      case 'ask_schedule': {
        const r = this.rider;
        this.s.idleTurns = 0;
        if (r?.callTime && (r.status === 'active' || r.status === 'paused')) {
          return this.afterRequest([Lines.scheduleSummary(l, { label: r.location?.label ?? null, callTime: r.callTime, days: r.activeDays })], false);
        }
        return this.afterRequest([Lines.notSetUp(l)]);
      }
      case 'goodbye':
        return this.end([this.s.mode === 'daily' ? (this.dailyScript?.closing ?? Lines.okBye(l)) : Lines.okBye(l)]);
      case 'smalltalk':
        return this.converse(c, Lines.howCanIHelp(l));
      case 'stop':
        await this.ports.optOut({ prompt: this.s.lastPrompt, utterance: text });
        return this.end([Lines.stopped(l)]);
      case 'pause':
        await this.ports.pause();
        return this.end([Lines.paused(l)]);
      case 'change_call_time': {
        const t = c.time ?? (await this.ports.extractTime(text, 'am'));
        if (!t) {
          this.s.state = 'ask_new_call_time';
          return this.ask([Lines.askWhichCallTime(l)]);
        }
        this.s.draft.pendingTime = t;
        this.s.state = 'confirm_new_call_time';
        return this.ask([Lines.confirmNewCallTime(l, t)]);
      }
      case 'change_leaving_time': {
        const t = c.time ?? (await this.ports.extractTime(text, 'am'));
        if (!t) {
          this.s.state = 'ask_new_leaving';
          return this.ask([Lines.askLeavingAgain(l)]);
        }
        this.s.draft.pendingTime = t;
        this.s.state = 'confirm_new_leaving';
        return this.ask([Lines.confirmNewLeaving(l, t, addMinutes(t, -30))]);
      }
      case 'change_location': {
        if (c.place) return this.onLocation(c.place, 'new_location');
        this.s.state = 'ask_new_location';
        return this.ask([Lines.askNewPlace(l)]);
      }
      case 'return_time': {
        const t = c.time ?? (await this.ports.extractTime(text, 'pm'));
        if (!t) return this.afterRequest([]);
        await this.ports.setReturnTime(t);
        return this.afterRequest([Lines.returnTimeNoted(l, t)]);
      }
      case 'feedback_got_wet':
        await this.ports.recordFeedback('got_wet');
        return this.afterRequest([Lines.feedbackWet(l)]);
      case 'feedback_stayed_dry':
        await this.ports.recordFeedback('stayed_dry');
        return this.afterRequest([Lines.feedbackDry(l)]);
      case 'who_is_this':
        return this.converse(c, Lines.whoIsThis(l));
      case 'out_of_scope':
        // Logged above as a demand signal (PRD §8); the reply steers back to what Sakshi can do.
        return this.converse(c, Lines.outOfScope(l), !c.reply);
      case 'nothing':
        // Unclear or no request: never hang up on the rider; offer what Sakshi can do.
        return this.converse(c, Lines.howCanIHelp(l));
    }
  }

  private async onNewCallTime(text: string): Promise<DialogReply> {
    const t = await this.ports.extractTime(text, 'am');
    if (!t) return this.repair('new_call_time');
    this.s.draft.pendingTime = t;
    this.s.state = 'confirm_new_call_time';
    return this.ask([Lines.confirmNewCallTime(this.l, t)]);
  }

  private async onNewLeaving(text: string): Promise<DialogReply> {
    const t = await this.ports.extractTime(text, 'am');
    if (!t) return this.repair('new_call_time');
    this.s.draft.pendingTime = t;
    this.s.state = 'confirm_new_leaving';
    return this.ask([Lines.confirmNewLeaving(this.l, t, addMinutes(t, -30))]);
  }

  private async onConfirmNewCallTime(text: string): Promise<DialogReply> {
    if (parseYesNo(text) === 'yes') {
      const t = this.s.draft.pendingTime!;
      await this.ports.setCallTime(t);
      return this.afterRequest([Lines.callTimeChanged(this.l, t)]);
    }
    this.s.state = 'ask_new_call_time';
    return this.onNewCallTime(text);
  }

  private async onConfirmNewLeaving(text: string): Promise<DialogReply> {
    if (parseYesNo(text) === 'yes') {
      const leave = this.s.draft.pendingTime!;
      const call = addMinutes(leave, -30);
      await this.ports.setLeavingAndCallTime(leave, call);
      return this.afterRequest([Lines.callTimeChanged(this.l, call)]);
    }
    this.s.state = 'ask_new_leaving';
    return this.onNewLeaving(text);
  }

  private async onConfirmNewLocation(text: string): Promise<DialogReply> {
    const yn = parseYesNo(text);
    if (yn === 'yes') {
      const loc = this.s.draft.pendingLocation!;
      await this.ports.saveLocation(loc);
      return this.afterRequest([Lines.locationChanged(this.l, loc.label)]);
    }
    if (yn === null) return this.onLocation(text, 'new_location');
    this.s.state = 'ask_new_location';
    return this.ask([Lines.askNewPlace(this.l)]);
  }
}
