import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Advice } from '../advice/advice.engine.js';
import { LlmService } from '../llm/llm.service.js';
import type { DailyScript, Language } from './daily-script.js';

/**
 * Decision → spoken words (PRD §5: "Code produces the advice and the LLM only
 * words it, so the bot cannot invent a forecast").
 *
 * The rule engine's template line is the source of truth. The LLM re-words
 * it so the daily call does not sound identical every morning (repetition
 * fatigue works against retention), but every candidate passes a verifier
 * that checks it against the decision. Anything that adds, drops or changes
 * a fact falls back to the template. Runs before dialing, never on the live
 * reply path.
 *
 * Script policy for Hinglish output: Hindi words in Devanagari, English words
 * in Latin script ("आज raincoat ले लीजिए"). Never Hindi written in Roman
 * letters. Numbers stay as ASCII digits.
 */

/** Script rule given to the LLM for every Hinglish line it writes. */
export const HINGLISH_SCRIPT_RULE =
  'Script rule (mandatory): write every Hindi word in Devanagari script and every English word in Latin script, ' +
  'e.g. "आज raincoat ले लीजिए। सुबह 9 से 11 के बीच हल्की बारिश हो सकती है।". ' +
  'Never write Hindi words in Roman letters (not "aaj", "baarish", "lijiye"). ' +
  'Write numbers as digits 0-9, never Devanagari digits or number words.';

/** Hindi words that, written in Roman letters, mean the LLM broke the script rule. */
export const ROMAN_HINDI = new Set([
  'aaj', 'kal', 'hai', 'hain', 'nahi', 'nahin', 'lijiye', 'le', 'lein', 'rakhiye', 'rakhein', 'baarish', 'barish',
  'subah', 'shaam', 'sham', 'raat', 'dopahar', 'se', 'ke', 'ki', 'ka', 'beech', 'ho', 'sakti', 'sakta', 'halki',
  'tez', 'joote', 'jute', 'chappal', 'behtar', 'rahegi', 'rahega', 'aaram', 'nikliye', 'kuch', 'lene', 'zaroorat',
  'saath', 'pehen', 'pehniye', 'pehnein', 'garam', 'thand', 'jaisa', 'lagega', 'aur', 'aap', 'mein', 'toh', 'bhi',
  'ghar', 'jaate', 'aate', 'waqt', 'mat', 'kijiye', 'karein', 'kyunki',
]);

const HI_NUMBER_WORDS_LATIN = [
  'ek', 'teen', 'chaar', 'char', 'paanch', 'panch', 'chhe', 'saat', 'aath', 'nau', 'das', 'gyarah', 'barah',
  'bees', 'tees', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
];
const HI_NUMBER_WORDS_DEVANAGARI = ['एक', 'दो', 'तीन', 'चार', 'पांच', 'पाँच', 'छह', 'सात', 'आठ', 'नौ', 'दस', 'ग्यारह', 'बारह'];

/** Part-of-day words: Roman form in the template ↔ Devanagari / English forms in a candidate. */
const PART_OF_DAY: Array<[string, RegExp]> = [
  ['subah', /सुबह|\bmorning\b/i],
  ['dopahar', /दोपहर|\bafternoon\b/i],
  ['shaam', /शाम|\bevening\b/i],
  ['raat', /रात|\bnight\b/i],
];

export interface PhraseCheck {
  ok: boolean;
  reason?: string;
}

const numbersIn = (s: string) => (s.match(/[0-9]+/g) ?? []).sort();
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);
const latinWords = (s: string) => (s.toLowerCase().match(/[a-z']+/g) ?? []).map((w) => w.replace(/'/g, ''));

/** Verifies an LLM re-wording against the decision and the template it came from. */
export function verifyPhrasing(candidate: string, template: string, advice: Advice, language: Language): PhraseCheck {
  const c = candidate.trim();
  if (!c) return { ok: false, reason: 'empty' };
  const latin = latinWords(c);
  const t = template.toLowerCase();

  if (language === 'hinglish') {
    if (!/[ऀ-ॿ]/.test(c)) return { ok: false, reason: 'no Devanagari: Hindi must be in Devanagari' };
    const romanHindi = latin.find((w) => ROMAN_HINDI.has(w));
    if (romanHindi) return { ok: false, reason: `Hindi word in Roman letters ("${romanHindi}")` };
    if (/[०-९]/.test(c)) return { ok: false, reason: 'Devanagari digits: numbers must be 0-9' };
  } else if (/[ऀ-ॿ]/.test(c)) {
    return { ok: false, reason: 'English line contains Devanagari' };
  }

  // Same numbers, no more and no fewer (temperature, hours).
  if (numbersIn(c).join(',') !== numbersIn(template).join(',')) return { ok: false, reason: 'numbers changed' };
  if (latin.some((w) => HI_NUMBER_WORDS_LATIN.includes(w)) || HI_NUMBER_WORDS_DEVANAGARI.some((w) => c.includes(w))) {
    return { ok: false, reason: 'number spelled out' };
  }

  // Items the decision requires must be named; items it does not must not be.
  if (advice.carryRaincoat !== /raincoat|रेनकोट/i.test(c)) return { ok: false, reason: 'raincoat mismatch' };
  if (advice.suggestSandals !== /चप्पल|sandal/i.test(c)) return { ok: false, reason: 'sandals mismatch' };
  if ((advice.wearJacket !== 'none') !== /jacket|जैकेट/i.test(c)) return { ok: false, reason: 'jacket mismatch' };
  if (/umbrella|छाता|छाते|छतरी/i.test(c)) return { ok: false, reason: 'unadvised item' };
  if (advice.kind === 'clear' && !/बारिश नहीं|बारिश की कोई|no rain|not rain|won.t rain|\bdry\b/i.test(c)) {
    return { ok: false, reason: 'clear day must say no rain' };
  }

  // No part of the day the template did not mention.
  for (const [roman, pattern] of PART_OF_DAY) {
    if (pattern.test(c) && !t.includes(roman) && !pattern.test(template)) {
      return { ok: false, reason: `time of day "${roman}" added` };
    }
  }

  // Keep it short: the normal-day call targets 15 s (PRD §8).
  const limit = Math.min(words(template).length + 6, 34);
  if (words(c).length > limit) return { ok: false, reason: 'too long' };
  return { ok: true };
}

@Injectable()
export class ScriptPhraser {
  private readonly logger = new Logger(ScriptPhraser.name);
  private readonly enabled: boolean;

  constructor(
    config: ConfigService,
    private readonly llm: LlmService,
  ) {
    this.enabled = config.get<string>('SCRIPT_PHRASING', 'llm') === 'llm';
  }

  /** Returns the script with an LLM-worded body when it passes verification, else unchanged. */
  async phrase(
    script: DailyScript,
    advice: Advice,
    language: Language,
  ): Promise<DailyScript & { phrasedBy: 'llm' | 'template'; phraseCheck?: string }> {
    if (!this.enabled) return { ...script, phrasedBy: 'template' };
    const hi = language === 'hinglish';
    const result = await this.llm.generate<{ line: string }>(
      'advice_line',
      [
        `You are Sakshi, a polite, direct female voice assistant who phones Indian scooter riders before they leave for work.`,
        `Re-word the advice line below for a phone call, keeping exactly the same facts.`,
        hi
          ? `Write natural spoken Hinglish (Hindi with everyday English words). Use "आप". No jokes, short sentences. ${HINGLISH_SCRIPT_RULE}`
          : `Write natural spoken Indian English in Latin script. Short sentences, no jokes.`,
        `Rules: start with what to wear or carry. Keep every number exactly as written, as digits.`,
        `Do not add any item, weather detail, time, place or advice that is not in the line. Do not drop any item.`,
        `At most ${Math.min(words(script.body).length + 4, 32)} words.`,
      ].join(' '),
      `Advice line: """${script.body}"""`,
      {
        type: 'object',
        properties: { line: { type: 'string' } },
        required: ['line'],
        additionalProperties: false,
      },
      0.7,
    );
    const candidate = result?.line?.trim() ?? '';
    const check = candidate ? verifyPhrasing(candidate, script.body, advice, language) : { ok: false, reason: 'no LLM reply' };
    if (!check.ok) {
      this.logger.log(`Phrasing kept the template (${check.reason})`);
      return { ...script, phrasedBy: 'template', phraseCheck: check.reason };
    }
    const fullText = [script.opening, candidate, script.feedbackQuestion, script.closing].filter(Boolean).join(' ');
    return { ...script, body: candidate, fullText, phrasedBy: 'llm' };
  }
}
