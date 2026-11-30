import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { decideAdvice, feltCondition, type Advice } from '../advice/advice.engine.js';
import { istNow, shiftDayKey, toMinuteOfDay } from '../common/time.js';
import { NluService } from '../conversation/nlu.service.js';
import { GeocodingService, type GeocodedLocation } from '../geocoding/geocoding.service.js';
import { LlmService } from '../llm/llm.service.js';
import { SarvamService } from '../sarvam/sarvam.service.js';
import { composeDailyScript, type Language } from '../script/daily-script.js';
import { Lines } from '../script/lines.js';
import { ScriptPhraser } from '../script/script-phraser.js';
import { ForecastService } from '../weather/forecast.service.js';
import type { Forecast } from '../weather/forecast.types.js';

export interface StageResult {
  stage: string;
  description: string;
  ok: boolean;
  ms: number;
  budgetMs: number | null;
  withinBudget: boolean | null;
  output: unknown;
  issue: string | null;
}

export interface ChainInput {
  utterance?: string;
  leavingTime?: string;
  language?: Language;
  includeAudio?: boolean;
  /** Overrides PILOT_CITY for this run (to compare with and without a service-area bias). */
  cityHint?: string;
}

/**
 * Runs the real pipeline end to end against live providers, voice in to
 * voice out, and times each stage against a budget:
 *
 *   rider voice → speech-to-text → understanding (rules, then LLM) →
 *   MapmyIndia → Open-Meteo → decision engine → LLM phrasing + verifier →
 *   text-to-speech → Sakshi's voice
 *
 * Budgets follow common voice-agent practice: the rider should hear a reply
 * within ~2 s of finishing speaking (server work + synthesis), and a
 * normal-day call should last ≤ 15 s (PRD §8). Stages that run before
 * dialing (forecast prefetch, phrasing, daily audio) have looser budgets.
 * Nothing is written to the database and no phone call is placed.
 */
@Injectable()
export class ChainDiagnosticsService {
  private readonly pilotCity: string | null;

  constructor(
    config: ConfigService,
    private readonly sarvam: SarvamService,
    private readonly nlu: NluService,
    private readonly llm: LlmService,
    private readonly geo: GeocodingService,
    private readonly forecasts: ForecastService,
    private readonly phraser: ScriptPhraser,
  ) {
    this.pilotCity = config.get<string>('PILOT_CITY') || null;
  }

  async run(input: ChainInput) {
    const utterance = input.utterance?.trim() || 'Main Andheri East mein rehta hoon';
    const leavingTime = input.leavingTime ?? '08:30';
    const lang: Language = input.language ?? 'hinglish';
    const cityHint = input.cityHint?.trim() || this.pilotCity;
    const stages: StageResult[] = [];
    const audio: Record<string, string> = {};

    const stage = async <T>(
      name: string,
      description: string,
      budgetMs: number | null,
      fn: () => Promise<{ output: T; issue?: string | null; ok?: boolean }>,
    ): Promise<T | null> => {
      const t = Date.now();
      try {
        const { output, issue = null, ok = true } = await fn();
        const ms = Date.now() - t;
        stages.push({ stage: name, description, ok, ms, budgetMs, withinBudget: budgetMs === null ? null : ms <= budgetMs, output, issue });
        return ok ? output : null;
      } catch (err) {
        const ms = Date.now() - t;
        stages.push({ stage: name, description, ok: false, ms, budgetMs, withinBudget: budgetMs === null ? null : ms <= budgetMs, output: null, issue: err instanceof Error ? err.message : String(err) });
        return null;
      }
    };

    // 0. Simulated rider voice (stand-in for the caller's microphone; not part of the live budget).
    const riderAudio = await stage('rider_voice', 'Simulated rider speech (TTS of the test sentence)', null, async () => {
      const wav = await this.sarvam.synthesize(utterance, lang);
      return { output: { bytes: wav.length, seconds: wavSeconds(wav) } };
    }).then(async (o) => (o ? this.sarvam.synthesize(utterance, lang) : null));
    if (riderAudio && input.includeAudio) audio.rider = riderAudio.toString('base64');

    // 1. Speech-to-text.
    const transcript = riderAudio
      ? await stage('speech_to_text', `Sarvam saaras:v4, ${this.sarvam.voice.sttMode} mode`, 1000, async () => {
          const t = await this.sarvam.transcribe(riderAudio);
          const devanagari = /[ऀ-ॿ]/.test(t.text);
          return {
            output: { text: t.text, language: t.languageCode },
            ok: Boolean(t.text),
            issue: !t.text ? 'empty transcript' : devanagari && lang === 'hinglish' ? 'Devanagari output: parsers expect romanised Hinglish' : null,
          };
        })
      : null;
    const heard = transcript?.text ?? utterance;

    // 2. Understanding: rules first, LLM for free-form speech.
    const place = await stage('understand', 'Extract the area: deterministic parser, else LLM (Sarvam → OpenAI)', 1000, async () => {
      const before = this.llm.lastCall;
      const p = await this.nlu.extractPlace(heard);
      const usedLlm = this.llm.lastCall !== before;
      return {
        output: { place: p, path: usedLlm ? `llm:${this.llm.lastCall.provider}` : 'rules', llm: usedLlm ? this.llm.lastCall : undefined },
        ok: Boolean(p),
        issue: !p ? 'no place extracted' : usedLlm && this.llm.lastCall.provider !== 'sarvam' ? `primary LLM failed: ${this.llm.lastCall.attempts.join(' | ')}` : null,
      };
    });

    // 3. MapmyIndia geocoding.
    const loc = place?.place
      ? await stage('geocode', 'MapmyIndia (Mappls) area → coordinates', 1000, async () => {
          const g = await this.geo.geocode(place.place!, cityHint);
          // Same as a live call: warm the forecast while Sakshi reads the place back.
          if (g) void this.forecasts.prefetch(g).catch(() => undefined);
          return {
            output: g,
            ok: Boolean(g),
            issue: !g ? 'place not resolved' : g.source !== 'mappls' ? `coordinates from ${g.source} (Mappls key lacks the Location Coordinates subtemplate, or Mappls failed)` : null,
          };
        })
      : null;

    // 4. Live reply for this turn: the read-back, synthesized.
    if (loc) {
      await stage('reply_voice', 'Synthesize the read-back ("…, sahi hai?")', 1500, async () => {
        const text = Lines.confirmLocation(lang, loc.label);
        const wav = await this.sarvam.synthesize(text, lang);
        if (input.includeAudio) audio.reply = wav.toString('base64');
        return { output: { text, seconds: wavSeconds(wav) } };
      });
    }

    // 5. Open-Meteo forecast.
    const forecast = loc
      ? await stage('forecast', 'Open-Meteo hourly forecast (prefetched during the read-back)', 1500, async () => {
          const f = await this.forecasts.getForCall(loc);
          return { output: f.ok ? summarize(f.forecast, f.attempts) : { attempts: f.attempts }, ok: f.ok, issue: f.ok ? null : 'no forecast: this would be a silent day' };
        }).then(async (o) => (o && loc ? this.forecasts.getForCall(loc) : null))
      : null;

    // 6. Decision engine.
    const local = istNow();
    const dayKey = local.minuteOfDay > toMinuteOfDay(leavingTime) ? shiftDayKey(local.dayKey, 1) : local.dayKey;
    const advice = forecast?.ok
      ? await stage('decide', `Rule engine: what to wear/carry for ${dayKey}, leaving ${leavingTime}`, 50, async () => {
          const a = decideAdvice({ forecast: forecast.forecast, dayKey, leavingTime });
          return { output: { ...a, feltNow: feltCondition(forecast.forecast) }, ok: a.kind !== 'no_data', issue: a.kind === 'no_data' ? 'no forecast hours for the day' : null };
        })
      : null;

    // 7. LLM phrasing with verifier (runs before dialing).
    const script = advice
      ? await stage('phrase', 'LLM re-words the decision; verifier falls back to the template on any fact change', 4000, async () => {
          const base = composeDailyScript({ advice: advice as Advice, language: lang, answeredCallCount: 0, apologizeForMissedCall: false, askFeedback: false });
          const s = await this.phraser.phrase(base, advice as Advice, lang);
          return {
            output: { template: base.body, spoken: s.body, phrasedBy: s.phrasedBy, verifier: s.phraseCheck ?? 'passed', fullText: s.fullText, llm: this.llm.lastCall },
            issue: s.phrasedBy === 'template' && s.phraseCheck !== undefined ? `LLM wording rejected (${s.phraseCheck}); template used` : null,
          };
        })
      : null;

    // 8. Sakshi's voice for the daily call (pre-rendered before dialing).
    if (script) {
      await stage('daily_voice', 'Synthesize the daily call (pre-rendered before dialing; offline budget)', 8000, async () => {
        const wav = await this.sarvam.synthesize(script.fullText, lang);
        const seconds = wavSeconds(wav);
        if (input.includeAudio) audio.daily = wav.toString('base64');
        return { output: { seconds, bytes: wav.length, voice: this.sarvam.voice }, issue: seconds > 15 ? `call body is ${seconds}s; PRD target ≤ 15 s on a normal day` : null };
      });
    }

    const get = (n: string) => stages.find((s) => s.stage === n)?.ms ?? 0;
    const replyGapMs = get('speech_to_text') + get('understand') + get('geocode') + get('reply_voice');
    const failed = stages.filter((s) => !s.ok);
    const slow = stages.filter((s) => s.withinBudget === false);
    const warnings = stages.filter((s) => s.ok && s.issue);

    return {
      input: { utterance, leavingTime, language: lang, pilotCity: cityHint },
      verdict: failed.length ? 'blocked' : slow.length || warnings.length ? 'works_with_issues' : 'pass',
      liveReplyGap: {
        ms: replyGapMs,
        targetMs: 2000,
        note: 'Rider stops speaking → hears "…, sahi hai?". Sum of STT + understanding + geocoding + synthesis; a streaming gateway overlaps some of this.',
      },
      blockers: [...failed.map((s) => `${s.stage}: ${s.issue}`), ...slow.map((s) => `${s.stage}: ${s.ms} ms > ${s.budgetMs} ms budget`)],
      warnings: warnings.map((s) => `${s.stage}: ${s.issue}`),
      stages,
      ...(input.includeAudio ? { audio } : {}),
    };
  }
}

/** Seconds of audio in a PCM WAV buffer (reads the header). */
export function wavSeconds(wav: Buffer): number {
  try {
    const byteRate = wav.readUInt32LE(28);
    const dataIdx = wav.indexOf('data', 12);
    const dataLen = dataIdx > 0 ? wav.readUInt32LE(dataIdx + 4) : wav.length - 44;
    return Math.round((dataLen / byteRate) * 10) / 10;
  } catch {
    return 0;
  }
}

function summarize(f: Forecast, attempts: string[]) {
  return {
    source: f.source,
    attempts,
    current: f.current,
    hours: f.hourly.length,
  };
}

export type { GeocodedLocation };
