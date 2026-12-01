/**
 * Regressions from the independent review (Nov 30, 2026). Each case is the
 * reviewer's own trigger input.
 */
import { parseActiveDays, parseYesNo, isStopRequest } from './hinglish.js';
import { DialogEngine, newSession, type DialogPorts } from './dialog.engine.js';
import { nextCallOffset, firstCallInstant } from '../common/schedule.js';
import { Lines, speakNextCall } from '../script/lines.js';

describe('#1 a scoped "don\'t call on X" is a day change, not an opt-out', () => {
  it.each(['Sunday ko call mat karna', 'Sunday call nahi chahiye', 'dont call on sunday', 'saturday sunday band karo', 'kal call mat karna'])(
    '%s',
    (t) => expect(isStopRequest(t)).toBe(false),
  );
  it('still drops the day in set-up', () => {
    expect(parseActiveDays('Sunday ko call mat karna')).toEqual([1, 2, 3, 4, 5, 6]);
    expect(parseActiveDays('saturday sunday band karo')).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('#6 polite and Devanagari stops are honoured', () => {
  it.each(['call band kar dijiye', 'mujhe call mat kijiye', 'कॉल बंद कर दो', 'please stop', 'band karo', 'please stop calling on this number'])(
    '%s',
    (t) => expect(isStopRequest(t)).toBe(true),
  );
});

describe('#2 tag questions mean yes', () => {
  it.each(['haan na, bolo', 'haan kyun nahi', 'ha na'])('%s', (t) => expect(parseYesNo(t)).toBe('yes'));
  it('a plain "na" is still no', () => expect(parseYesNo('na, rehne do')).toBe('no'));
});

describe('#3 hedges are never consent', () => {
  it.each(['haan sochke batata hoon', 'haan dekhta hoon', 'ji sochunga', "ok I'll think about it"])('%s', (t) =>
    expect(parseYesNo(t)).toBe('unsure'),
  );
});

describe('#5 day parsing keeps the rider\'s meaning', () => {
  it('"roz karo bas sunday nahi" = every day except Sunday', () =>
    expect(parseActiveDays('roz karo bas sunday nahi')).toEqual([1, 2, 3, 4, 5, 6]));
  it('"sun lo, roz karo" = every day', () => expect(parseActiveDays('sun lo, roz karo')).toEqual([0, 1, 2, 3, 4, 5, 6]));
  it('"sirf monday aur tuesday, baaki nahi" = only those', () =>
    expect(parseActiveDays('sirf monday aur tuesday, baaki nahi')).toEqual([1, 2]));
});

describe('#4 the promise and the dispatcher agree', () => {
  const ALL = [0, 1, 2, 3, 4, 5, 6];

  it('opting in at 07:05 for 07:06 (under the 2-minute lead) starts tomorrow, and the dispatcher waits', () => {
    const now = new Date('2026-12-01T01:35:00Z'); // 07:05 IST Tuesday
    expect(nextCallOffset(ALL, '07:06', now).daysAhead).toBe(1);
    expect(firstCallInstant(ALL, '07:06', now).toISOString()).toBe('2026-12-02T01:35:00.000Z');
    expect(nextCallOffset(ALL, '07:00', now).daysAhead).toBe(1);
  });

  it('opting in at 22:35:03 for 22:40 starts today (live call, 1 Dec 2026)', () => {
    const now = new Date('2026-12-01T17:05:03Z'); // 22:35:03 IST
    const next = nextCallOffset(ALL, '22:40', now);
    expect(next.daysAhead).toBe(0);
    expect(speakNextCall(next.daysAhead, next.weekday, '22:40', 'hinglish')).toMatch(/^आज रात/);
    // Dispatcher may dial from 22:39 IST today.
    expect(firstCallInstant(ALL, '22:40', now).toISOString()).toBe('2026-12-01T17:09:00.000Z');
  });

  it('the lead is measured in seconds, not floored minutes', () => {
    // 07:05:59 for 07:08 → 2 min 1 s ahead → today; 07:06:01 → 1 min 59 s → tomorrow.
    expect(nextCallOffset(ALL, '07:08', new Date('2026-12-01T01:35:59Z')).daysAhead).toBe(0);
    expect(nextCallOffset(ALL, '07:08', new Date('2026-12-01T01:36:01Z')).daysAhead).toBe(1);
  });
});

describe('#7 and #10 in the dialog', () => {
  const noop = async () => {};
  const recorded: unknown[] = [];
  const ports = {
    pilotCity: null,
    now: () => new Date('2026-12-01T14:00:00Z'),
    geocode: async () => null,
    forecastNow: async () => null,
    todaysAdviceBody: async () => null,
    extractPlace: async () => null,
    extractTime: async () => null,
    extractDays: async () => null,
    classifyRequest: async () => ({ intent: 'change_leaving_time', time: null, place: null }),
    saveLocation: noop, saveDestination: noop, markDestinationFailed: noop, optIn: noop, optOut: noop, pause: noop, setCallTime: noop, setReturnTime: noop, setLanguage: noop,
    setLeavingAndCallTime: async (...a: unknown[]) => void recorded.push(a),
    recordFeedback: async (l: unknown) => void recorded.push(l),
    recordRequest: noop, flag: noop,
  } as unknown as DialogPorts;
  const rider = { status: 'active' as const, language: 'hinglish' as const, location: null, leavingTime: '08:30', callTime: '08:00', activeDays: [1] };

  it('#7 "bheeg gaya, umbrella nahi tha" is wet', async () => {
    const e = new DialogEngine(newSession('daily', 'hinglish'), rider, ports);
    await e.handle({ type: 'start', dailyScript: { opening: 'Hi.', body: 'x', feedbackQuestion: 'q', closing: 'c', fullText: '' } });
    await e.handle({ type: 'utterance', text: 'bheeg gaya, umbrella nahi tha' });
    expect(recorded).toContain('got_wet');
  });

  it('#10 a leaving-time change without a time asks for the leaving time and updates it', async () => {
    const e = new DialogEngine(newSession('requests', 'hinglish'), rider, { ...ports, extractTime: async (t: string) => (t.includes('9') ? '09:00' : null) });
    await e.handle({ type: 'start' });
    const a = await e.handle({ type: 'utterance', text: 'mera nikalne ka time badal gaya' });
    expect(a.say).toEqual(['तो कितने बजे निकलते हैं?']);
    const b = await e.handle({ type: 'utterance', text: '9 baje' });
    expect(b.say[0]).toContain('नौ बजे निकलेंगे');
    await e.handle({ type: 'utterance', text: 'haan' });
    expect(recorded).toContainEqual(['09:00', '08:30']);
  });
});

describe('#11 an unmarked 1-4 o\'clock is read back with its part of day', () => {
  it('"दोपहर दो बजे?"', () => expect(Lines.confirmTime('hinglish', '14:00')).toBe('दोपहर दो बजे?'));
  it('morning times stay short', () => expect(Lines.confirmTime('hinglish', '08:30')).toBe('साढ़े आठ बजे?'));
});

describe('#11 NLU: unmarked "do baje" for a commute is 2 p.m.', async () => {
  const { NluService } = await import('./nlu.service.js');
  const nlu = new NluService({ extract: async () => null } as never);
  it('do baje → 14:00, subah do baje stays 02:00, 8 baje stays 08:00', async () => {
    expect(await nlu.extractTime('do baje')).toBe('14:00');
    expect(await nlu.extractTime('subah do baje')).toBe('02:00');
    expect(await nlu.extractTime('8 baje')).toBe('08:00');
  });
});

describe('stored sessions survive Mongo minimize (empty objects dropped)', async () => {
  const { hydrateSession, newSession: fresh, DialogEngine: Engine } = await import('./dialog.engine.js');
  it('repair works after a round-trip that lost attempts/draft', async () => {
    const stored = JSON.parse(JSON.stringify({ ...fresh('onboarding', 'hinglish'), state: 'ask_location' }));
    delete stored.attempts;
    delete stored.draft;
    const s = hydrateSession(stored, fresh('onboarding', 'hinglish'));
    const ports = { pilotCity: null, extractPlace: async () => 'Nowhere', geocode: async () => null, flag: async () => {}, setLanguage: async () => {} };
    const reply = await new Engine(s, null, ports as never).handle({ type: 'utterance', text: 'Nowhere' });
    expect(reply.say).toEqual(['तो क्या लिखूँ? अपने area का नाम बताइए।']);
  });
});

describe('speculative place guess', async () => {
  const { quickPlaceGuess, samePlace } = await import('./hinglish.js');
  it.each([
    ['Main Malad West mein rehta hoon', 'Malad West'],
    ['I live in Koramangala, Bangalore', 'Koramangala Bangalore'],
    ['haan ji Powai', 'Powai'],
  ])('%s -> %s', (t, g) => expect(quickPlaceGuess(t)).toBe(g));
  it('agrees with LLM output that adds a city', () => {
    expect(samePlace('Malad West, Mumbai', 'Malad West')).toBe(true);
    expect(samePlace('Andheri East', 'Andheri')).toBe(false);
    expect(samePlace('Koramangala, Bangalore', 'Koramangala Bangalore')).toBe(true);
    expect(samePlace('Powai', 'Bandra')).toBe(false);
  });
});
