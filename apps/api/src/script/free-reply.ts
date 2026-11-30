import type { Language } from './daily-script.js';
import { ROMAN_HINDI } from './script-phraser.js';

/**
 * Guardrail for the LLM's conversational replies (small talk, out-of-scope,
 * "who is this"). The model may connect what the rider said to what Sakshi
 * can do, but it may not:
 *  - state any weather fact, number or time (forecasts only come from the rule engine),
 *  - claim it changed anything (actions only happen through the dialog engine),
 *  - break the script policy (Hindi in Devanagari, English in Latin),
 *  - ramble (it is a phone call).
 * A reply that fails is replaced by a fixed line.
 */
const WEATHER_FACTS =
  /\d|[०-९]|degree|डिग्री|तापमान|temperature|raincoat|रेनकोट|jacket|जैकेट|umbrella|छाता|छतरी|बारिश हो|बारिश नहीं|बारिश होगी|धूप है|धूप रहेगी|ठंड है|गर्मी है|will rain|no rain|sunny|celsius/i;
const ACTION_CLAIMS =
  /कर दिया|कर दी|कर दिए|बदल दिया|बदल दी|set कर|बंद कर दी|शुरू कर दी|i have (set|changed|stopped|updated)|i've (set|changed|stopped|updated)|done!|has been (set|changed)/i;

export function verifyFreeReply(reply: string | null | undefined, language: Language): { ok: boolean; reason?: string } {
  const r = reply?.trim() ?? '';
  if (!r) return { ok: false, reason: 'empty' };
  if (r.split(/\s+/).length > 40) return { ok: false, reason: 'too long' };
  if (WEATHER_FACTS.test(r)) return { ok: false, reason: 'states a weather fact or number' };
  if (ACTION_CLAIMS.test(r)) return { ok: false, reason: 'claims an action' };
  if (language === 'hinglish') {
    if (!/[ऀ-ॿ]/.test(r)) return { ok: false, reason: 'no Devanagari' };
    const roman = (r.toLowerCase().match(/[a-z']+/g) ?? []).map((w) => w.replace(/'/g, '')).find((w) => ROMAN_HINDI.has(w));
    if (roman) return { ok: false, reason: `Hindi in Roman letters ("${roman}")` };
  } else if (/[ऀ-ॿ]/.test(r)) {
    return { ok: false, reason: 'English reply contains Devanagari' };
  }
  return { ok: true };
}
