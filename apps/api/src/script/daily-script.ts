import type { Advice, RainIntensity, RainWindow } from '../advice/advice.engine.js';

/**
 * Daily call script (PRD §8). Order: open → wait for "hello" → decision
 * first (~5 s) → one-sentence reasoning → feedback question only when
 * yesterday's advice was non-trivial → 2 s listening window → "Shubh yatra!".
 *
 * Lines are deterministic templates rather than LLM output. That keeps the
 * normal-day call under 15 s, lets the audio be pre-rendered before dialing
 * (no TTS latency after "hello"), and guarantees the bot cannot state a
 * forecast the rules did not produce. Native Hinglish speakers should still
 * read these aloud before launch, as the PRD asks.
 */

export type Language = 'hinglish' | 'english';

export interface DailyScriptInput {
  advice: Advice;
  language: Language;
  /** Answered calls (> 15 s) so far; the full intro plays for the first 4. */
  answeredCallCount: number;
  /** A call was skipped because every data source failed: 'yesterday' or 'earlier'. */
  apologizeForMissedCall: 'yesterday' | 'earlier' | false;
  /** Yesterday's advice was non-trivial, so ask whether it held. */
  askFeedback: boolean;
  /** Route-weather body (v1); replaces the location-only advice body when the rider has a fixed route. */
  bodyOverride?: string;
}

export interface DailyScript {
  /** Played after the rider says hello. */
  opening: string;
  /** Decision first, then the reasoning. */
  body: string;
  /** Asked after the body, then a listening window. */
  feedbackQuestion: string | null;
  closing: string;
  /** Full text, for the call log and the plain-text greeting fallback. */
  fullText: string;
}

function clock(hour: number): number {
  const h = hour % 12;
  return h === 0 ? 12 : h;
}

function partOfDay(hour: number, lang: Language): string {
  if (lang === 'english') {
    if (hour < 12) return 'in the morning';
    if (hour < 16) return 'in the afternoon';
    if (hour < 20) return 'in the evening';
    return 'at night';
  }
  if (hour < 12) return 'सुबह';
  if (hour < 16) return 'दोपहर';
  if (hour < 20) return 'शाम';
  return 'रात';
}

export function span(w: RainWindow, lang: Language): string {
  const from = clock(w.startHour);
  const to = clock(w.endHour);
  const when = partOfDay(w.startHour, lang);
  return lang === 'english' ? `between ${from} and ${to} ${when}` : `${when} ${from} से ${to} के बीच`;
}

export function rainWord(i: RainIntensity, lang: Language): string {
  if (lang === 'english') return i === 'heavy' ? 'heavy rain' : i === 'light' ? 'light rain' : 'rain';
  return i === 'heavy' ? 'तेज़ बारिश' : i === 'light' ? 'हल्की बारिश' : 'बारिश';
}

function jacketLine(advice: Advice, lang: Language): string {
  if (advice.wearJacket === 'none') return '';
  const t = advice.temperatureC;
  if (lang === 'english') {
    return advice.wearJacket === 'warm_jacket'
      ? ` Wear a warm jacket, it feels like ${t} degrees.`
      : ` Wear a jacket, it feels like ${t} degrees.`;
  }
  return advice.wearJacket === 'warm_jacket'
    ? ` गरम jacket पहन लीजिए, ${t} degree जैसा लगेगा।`
    : ` Jacket पहन लीजिए, ${t} degree जैसा लगेगा।`;
}

export function composeAdviceBody(advice: Advice, lang: Language): string {
  const hi = lang === 'hinglish';
  const t = advice.temperatureC;
  const jacket = jacketLine(advice, lang);
  const returnLabel = advice.usesRiderReturnTime ? (hi ? 'आते वक़्त, ' : 'On your way back, ') : '';

  switch (advice.kind) {
    case 'clear':
      if (advice.wearJacket !== 'none') {
        return hi
          ? `आज jacket पहन के निकलिए। ${t} degree, बारिश नहीं।`
          : `Wear a jacket today. ${t} degrees, no rain.`;
      }
      return hi
        ? `आज कुछ लेने की ज़रूरत नहीं। ${t} degree, बारिश नहीं। आराम से निकलिए।`
        : `You don't need to carry anything today. ${t} degrees, no rain.`;

    case 'rain_ride_out': {
      const w = advice.rideOutRain!;
      return hi
        ? `आज raincoat ले लीजिए। ${span(w, lang)} ${rainWord(w.intensity, lang)} हो सकती है। जूते भीग सकते हैं, चप्पल बेहतर रहेगी।${jacket}`
        : `Take your raincoat today. ${cap(rainWord(w.intensity, lang))} is likely ${span(w, lang)}. Your shoes may get wet, sandals are better.${jacket}`;
    }

    case 'rain_return': {
      const w = advice.returnRain!;
      return hi
        ? `आज raincoat साथ रखिए। ${returnLabel}${span(w, lang)} ${rainWord(w.intensity, lang)} हो सकती है। जाते वक़्त मौसम ठीक रहेगा।${jacket}`
        : `Keep your raincoat with you today. ${returnLabel}${rainWord(w.intensity, lang)} is likely ${span(w, lang)}. The ride out will be dry.${jacket}`;
    }

    case 'rain_both': {
      const a = advice.rideOutRain!;
      const b = advice.returnRain!;
      return hi
        ? `आज raincoat ले लीजिए। ${span(a, lang)} और ${span(b, lang)} ${rainWord(maxIntensity(a, b), lang)} हो सकती है। चप्पल बेहतर रहेगी।${jacket}`
        : `Take your raincoat today. ${cap(rainWord(maxIntensity(a, b), lang))} is likely ${span(a, lang)} and ${span(b, lang)}. Sandals are better.${jacket}`;
    }

    case 'rain_day_unknown_time':
      return hi
        ? `Raincoat साथ रख सकते हैं। दिन में बारिश हो सकती है।${jacket}`
        : `You may want to keep a raincoat. Rain is possible during the day.${jacket}`;

    case 'no_data':
      throw new Error('composeAdviceBody called without forecast data; the call must be skipped instead');
  }
}

function maxIntensity(a: RainWindow, b: RainWindow): RainIntensity {
  const rank: Record<RainIntensity, number> = { light: 0, moderate: 1, heavy: 2 };
  return rank[a.intensity] >= rank[b.intensity] ? a.intensity : b.intensity;
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export const INTRO_CALL_COUNT = 4;

export function composeDailyScript(input: DailyScriptInput): DailyScript {
  const hi = input.language === 'hinglish';
  const intro =
    input.answeredCallCount < INTRO_CALL_COUNT ? (hi ? 'Hi, मैं साक्षी बोल रही हूँ।' : "Hi, it's Sakshi.") : 'Hi.';
  const when = input.apologizeForMissedCall;
  const apology = !when
    ? ''
    : hi
      ? ` Sorry, ${when === 'yesterday' ? 'कल' : 'पिछली बार'} call नहीं कर पाई। पर आज का दिन खराब नहीं होने दूँगी।`
      : ` Sorry I couldn't call ${when === 'yesterday' ? 'yesterday' : 'last time'}.`;
  const opening = `${intro}${apology}`;
  const body = input.bodyOverride ?? composeAdviceBody(input.advice, input.language);
  const feedbackQuestion = input.askFeedback
    ? hi
      ? 'कल forecast में बारिश थी। भीगे तो नहीं?'
      : 'Yesterday I said it might rain. Did you get wet?'
    : null;
  const closing = hi ? 'शुभ यात्रा!' : 'Have a safe ride!';
  return {
    opening,
    body,
    feedbackQuestion,
    closing,
    fullText: [opening, body, feedbackQuestion, closing].filter(Boolean).join(' '),
  };
}
