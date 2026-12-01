/**
 * Conversations must not end on anything short of a goodbye or silence.
 * Cases replay the rider's own test calls (Nov 30, 2026 screenshots).
 */
import { DialogEngine, newSession, type DialogPorts, type DialogRider } from './dialog.engine.js';
import type { ClassifiedRequest } from './nlu.service.js';
import { parseTimeOfDay } from './hinglish.js';
import { verifyFreeReply } from '../script/free-reply.js';

const ACTIVE: DialogRider = {
  status: 'active',
  language: 'hinglish',
  location: { label: 'Andheri East, Mumbai', latitude: 19.11, longitude: 72.87 },
  leavingTime: '08:30',
  callTime: '08:00',
  activeDays: [0, 1, 2, 3, 4, 5, 6],
};

function ports(classify: (t: string, ctx: { currentQuestion?: string | null }) => ClassifiedRequest, extra: Partial<DialogPorts> = {}) {
  const noop = async () => {};
  const seen: string[] = [];
  const p = {
    pilotCity: 'Mumbai',
    now: () => new Date('2026-12-01T14:00:00Z'),
    geocode: async () => null,
    forecastNow: async () => null,
    todaysAdviceBody: async () => 'आज कुछ लेने की ज़रूरत नहीं। 26 degree, बारिश नहीं। आराम से निकलिए।',
    extractPlace: async () => null,
    extractTime: async (t: string) => parseTimeOfDay(t)?.hhmm ?? null,
    extractDays: async () => null,
    classifyRequest: async (t: string, ctx: { currentQuestion?: string | null }) => classify(t, ctx),
    saveLocation: noop, saveDestination: noop, markDestinationFailed: noop, optIn: noop, optOut: noop, pause: noop, setCallTime: noop, setLeavingAndCallTime: noop,
    setReturnTime: noop, setLanguage: noop, recordFeedback: noop,
    recordRequest: async (type: string) => void seen.push(type),
    flag: noop,
    ...extra,
  } as DialogPorts;
  return { p, seen };
}

const c = (intent: ClassifiedRequest['intent'], reply: string | null = null): ClassifiedRequest => ({ intent, time: null, place: null, reply });

describe('screenshot 1: "set a weather call everyday" → "haa yhi btado"', () => {
  it('answers with the schedule, then the forecast, and keeps the call open', async () => {
    const replies: Record<string, ClassifiedRequest> = {
      'set a weather call everyday': c('ask_schedule'),
      'haa yhi btado': c('ask_forecast'),
    };
    const { p } = ports((t) => replies[t]);
    const e = new DialogEngine(newSession('requests', 'hinglish'), ACTIVE, p);
    await e.handle({ type: 'start' });
    const a = await e.handle({ type: 'utterance', text: 'set a weather call everyday' });
    expect(a.next).toBe('listen');
    expect(a.say[0]).toBe('आपकी call रोज़ सुबह आठ बजे आती है, Andheri East, Mumbai के मौसम के साथ। कुछ बदलना है?');
    const b = await e.handle({ type: 'utterance', text: 'haa yhi btado' });
    expect(b.next).toBe('listen');
    expect(b.say[0]).toContain('बारिश नहीं');
    expect(b.say[1]).toBe('और कुछ?');
  });
});

describe('screenshot 2: "kaisi ho"', () => {
  it('replies and keeps listening instead of hanging up', async () => {
    const { p } = ports(() => c('smalltalk', 'मैं ठीक हूँ, शुक्रिया! आज का मौसम सुनना चाहेंगे?'));
    const e = new DialogEngine(newSession('requests', 'hinglish'), ACTIVE, p);
    await e.handle({ type: 'start' });
    const r = await e.handle({ type: 'utterance', text: 'kaisi ho' });
    expect(r).toEqual({ say: ['मैं ठीक हूँ, शुक्रिया! आज का मौसम सुनना चाहेंगे?'], next: 'listen', listenMs: 5000 });
  });

  it('an unclear turn ("nothing") also keeps the call open with an offer of help', async () => {
    const { p } = ports(() => c('nothing'));
    const e = new DialogEngine(newSession('requests', 'hinglish'), ACTIVE, p);
    await e.handle({ type: 'start' });
    const r = await e.handle({ type: 'utterance', text: 'hmm accha' });
    expect(r.next).toBe('listen');
    expect(r.say[0]).toContain('आज का मौसम सुनाऊँ');
  });
});

describe('ending the call', () => {
  it('ends only on a real goodbye', async () => {
    const { p } = ports(() => c('goodbye'));
    const e = new DialogEngine(newSession('requests', 'hinglish'), ACTIVE, p);
    await e.handle({ type: 'start' });
    expect((await e.handle({ type: 'utterance', text: 'bas itna hi, bye' })).next).toBe('hangup');
  });

  it('wraps up politely after too much small talk', async () => {
    const { p } = ports(() => c('smalltalk', 'अच्छा! आज का मौसम सुनना चाहेंगे?'));
    const e = new DialogEngine(newSession('requests', 'hinglish'), ACTIVE, p);
    await e.handle({ type: 'start' });
    let last;
    for (let i = 0; i < 7; i++) last = await e.handle({ type: 'utterance', text: `baat ${i}` });
    expect(last!.next).toBe('hangup');
    expect(last!.say[0]).toContain('इसी number पे call कीजिए');
  });
});

describe('guardrail on the LLM reply', () => {
  it('replaces a reply that states weather or claims an action', async () => {
    const { p } = ports(() => c('smalltalk', 'आज 30 degree है, धूप रहेगी!'));
    const e = new DialogEngine(newSession('requests', 'hinglish'), ACTIVE, p);
    await e.handle({ type: 'start' });
    const r = await e.handle({ type: 'utterance', text: 'mausam kaisa hai yaar' });
    expect(r.say[0]).toContain('आज का मौसम सुनाऊँ');
  });

  it.each([
    ['मैं ठीक हूँ! आज का मौसम सुनना चाहेंगे?', true],
    ['आज बारिश नहीं होगी।', false],
    ['ठीक है, मैंने आपकी call बदल दी है।', false],
    ['main theek hoon, aaj ka mausam sunenge?', false],
    ['Kal 8 बजे call करूँगी', false],
  ])('%s → %s', (reply, ok) => expect(verifyFreeReply(reply, 'hinglish').ok).toBe(ok));
});

describe('set-up bridging', () => {
  it('answers a question during set-up and repeats the question without counting a failed attempt', async () => {
    const { p } = ports((t, ctx) => {
      expect(ctx.currentQuestion).toBe('वैसे आप सुबह कितने बजे निकलते हैं?');
      return c('out_of_scope', 'यह service अभी pilot में free है।');
    });
    const s = newSession('onboarding', 'hinglish');
    s.state = 'ask_leaving';
    s.lastPrompt = 'वैसे आप सुबह कितने बजे निकलते हैं?';
    const e = new DialogEngine(s, null, p);
    const r = await e.handle({ type: 'utterance', text: 'iske paise lagenge kya' });
    expect(r.say).toEqual(['यह service अभी pilot में free है।', 'वैसे आप सुबह कितने बजे निकलते हैं?']);
    expect(s.attempts.leaving).toBeUndefined();
    const next = await e.handle({ type: 'utterance', text: '8 baje' });
    expect(next.say).toEqual(['आठ बजे?']);
  });

  it('a question at the consent ask is answered without counting as a "no"', async () => {
    const { p } = ports(() => c('smalltalk', 'Call सिर्फ़ आधे minute की होगी।'));
    const s = newSession('onboarding', 'hinglish');
    s.state = 'ask_permission';
    s.draft.leavingTime = '08:30';
    s.lastPrompt = 'क्या मैं निकलने से आधा घंटा पहले, यानी आठ बजे, call करूँ? या आप किसी और time पे call चाहते हैं?';
    const e = new DialogEngine(s, null, p);
    const r = await e.handle({ type: 'utterance', text: 'call kitni lambi hogi' });
    expect(r.next).toBe('listen');
    expect(r.say[1]).toBe(s.lastPrompt);
    expect(s.consentAsks).toBe(0);
  });
});
