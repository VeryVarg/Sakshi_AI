import { extractJsonObject, validateJson } from './json-schema.js';
import { verifyPhrasing } from '../script/script-phraser.js';
import type { Advice } from '../advice/advice.engine.js';

describe('validateJson', () => {
  const schema = {
    type: 'object',
    properties: { intent: { type: 'string', enum: ['stop', 'nothing'] }, time: { type: ['string', 'null'] }, days: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 } } },
    required: ['intent', 'time'],
    additionalProperties: false,
  };
  it('accepts valid objects', () => expect(validateJson({ intent: 'stop', time: null, days: [1, 2] }, schema)).toBeNull());
  it.each([
    [{ intent: 'dance', time: null }, 'enum'],
    [{ intent: 'stop' }, 'required'],
    [{ intent: 'stop', time: 5 }, 'expected'],
    [{ intent: 'stop', time: null, extra: 1 }, 'not allowed'],
    [{ intent: 'stop', time: null, days: [9] }, 'maximum'],
  ])('rejects %j', (v, msg) => expect(validateJson(v, schema)).toContain(msg));
});

describe('extractJsonObject', () => {
  it('handles think blocks and fences', () =>
    expect(extractJsonObject('<think>hmm {x}</think>```json\n{"place":"Powai"}\n```')).toEqual({ place: 'Powai' }));
});

describe('verifyPhrasing (the decision is the source of truth)', () => {
  const base: Advice = {
    kind: 'rain_ride_out', carryRaincoat: true, wearJacket: 'none', suggestSandals: true, temperatureC: 26,
    rideOutRain: { startHour: 9, endHour: 11, intensity: 'light', maxMmPerHour: 1, maxProbabilityPct: 70 },
    returnRain: null, usesRiderReturnTime: false, isNonTrivial: true,
  };
  const template = 'Aaj raincoat le lijiye. Subah 9 se 11 ke beech halki baarish ho sakti hai. Joote bheeg sakte hain, chappal behtar rahegi.';

  it('accepts Devanagari Hindi with English words in Latin script', () =>
    expect(verifyPhrasing('आज raincoat साथ ले लीजिए, सुबह 9 से 11 हल्की बारिश हो सकती है। चप्पल पहन के निकलिए।', template, base, 'hinglish')).toEqual({ ok: true }));
  it('accepts an English loanword written in Devanagari', () =>
    expect(verifyPhrasing('आज रेनकोट ले लीजिए, सुबह 9 से 11 हल्की बारिश हो सकती है। चप्पल पहनिए।', template, base, 'hinglish').ok).toBe(true));

  it.each([
    ['Aaj raincoat le lijiye, subah 9 se 11 baarish. Chappal pehniye.', 'no Devanagari'],
    ['आज raincoat ले लीजिए, subah 9 से 11 बारिश। चप्पल पहनिए।', 'Roman letters'],
    ['आज raincoat ले लीजिए, सुबह ९ से ११ बारिश। चप्पल पहनिए।', 'Devanagari digits'],
    ['आज raincoat ले लीजिए, सुबह 8 से 11 बारिश। चप्पल पहनिए।', 'numbers changed'],
    ['आज raincoat ले लीजिए, सुबह नौ से 11 बारिश। चप्पल पहनिए।', 'numbers changed'],
    ['सुबह 9 से 11 बारिश हो सकती है। चप्पल पहनिए।', 'raincoat mismatch'],
    ['आज raincoat और छाता ले लीजिए, सुबह 9 से 11 बारिश। चप्पल पहनिए।', 'unadvised item'],
    ['आज raincoat ले लीजिए, सुबह 9 से 11 और शाम को बारिश। चप्पल पहनिए।', 'time of day'],
  ])('rejects %s', (candidate, reason) => expect(verifyPhrasing(candidate, template, base, 'hinglish').reason).toContain(reason));

  it('a clear day must still say no rain', () => {
    const clear: Advice = { ...base, kind: 'clear', carryRaincoat: false, suggestSandals: false, rideOutRain: null, isNonTrivial: false };
    const t = 'Aaj kuch lene ki zaroorat nahi. 26 degree, baarish nahi. Aaram se nikliye.';
    expect(verifyPhrasing('आज कुछ नहीं चाहिए, 26 degree है। आराम से जाइए।', t, clear, 'hinglish').reason).toContain('no rain');
    expect(verifyPhrasing('आज कुछ लेने की ज़रूरत नहीं, 26 degree है और बारिश नहीं। आराम से निकलिए।', t, clear, 'hinglish').ok).toBe(true);
  });

  it('English lines stay in Latin script', () => {
    const clear: Advice = { ...base, kind: 'clear', carryRaincoat: false, suggestSandals: false, rideOutRain: null, isNonTrivial: false };
    const t = "You don't need to carry anything today. 26 degrees, no rain.";
    expect(verifyPhrasing('Nothing to carry today: 26 degrees and no rain.', t, clear, 'english').ok).toBe(true);
    expect(verifyPhrasing('आज कुछ नहीं, 26 degrees, no rain.', t, clear, 'english').reason).toContain('Devanagari');
  });
});
