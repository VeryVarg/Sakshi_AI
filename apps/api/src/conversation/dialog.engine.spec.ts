import type { GeocodedLocation } from '../geocoding/geocoding.service.js';
import type { Forecast } from '../weather/forecast.types.js';
import { DialogEngine, newSession, inboundMode, type DialogPorts, type DialogRider, type Session } from './dialog.engine.js';
import { parseActiveDays, parseTimeOfDay } from './hinglish.js';
import type { ClassifiedRequest } from './nlu.service.js';

const ANDHERI: GeocodedLocation = {
  label: 'Andheri East, Mumbai',
  area: 'Andheri East',
  formattedAddress: 'Andheri East, Mumbai, Maharashtra, India',
  latitude: 19.11,
  longitude: 72.87,
  city: 'Mumbai',
};

const BKC: GeocodedLocation = {
  label: 'Bandra Kurla Complex, Mumbai',
  area: 'Bandra Kurla Complex',
  formattedAddress: 'Bandra Kurla Complex, Bandra East, Mumbai, Maharashtra, India',
  latitude: 19.065,
  longitude: 72.868,
  city: 'Mumbai',
};

/** Start area confirmed, then the destination (v1), then the existing questions. */
const SETUP = ['Andheri East', 'haan', 'BKC', 'haan'];

const RAINY_NOW: Forecast = {
  source: 'open-meteo',
  resolution: 'hourly',
  fetchedAt: '2026-11-30T14:00:00Z',
  latitude: 19.11,
  longitude: 72.87,
  current: { temperatureC: 27, precipitationMm: 1.2, weatherCode: 61, isDay: false },
  hourly: [],
  daily: [],
};

function makePorts(overrides: Partial<DialogPorts> = {}) {
  const calls: Record<string, unknown[]> = {};
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      (calls[name] ??= []).push(args);
    };
  const ports: DialogPorts = {
    pilotCity: 'Mumbai',
    // 2026-11-30 20:00 IST, a Monday.
    now: () => new Date('2026-11-30T14:30:00Z'),
    geocode: async (place) => (/andheri/i.test(place) ? ANDHERI : /bkc|bandra/i.test(place) ? BKC : null),
    forecastNow: async () => RAINY_NOW,
    todaysAdviceBody: async () => 'Aaj kuch lene ki zaroorat nahi. 24 degree, baarish nahi. Aaram se nikliye.',
    extractPlace: async (t) => (t.split(' ').length <= 4 ? t : null),
    extractTime: async (t, p) => parseTimeOfDay(t, p)?.hhmm ?? null,
    extractDays: async (t) => parseActiveDays(t),
    classifyRequest: async (t): Promise<ClassifiedRequest> =>
      /cricket/.test(t)
        ? { intent: 'out_of_scope', time: null, place: null }
        : /kal se/.test(t)
          ? { intent: 'change_call_time', time: parseTimeOfDay(t)?.hhmm ?? null, place: null }
          : { intent: 'nothing', time: null, place: null },
    saveLocation: record('saveLocation'),
    saveDestination: record('saveDestination'),
    markDestinationFailed: record('markDestinationFailed'),
    optIn: record('optIn'),
    optOut: record('optOut'),
    pause: record('pause'),
    setCallTime: record('setCallTime'),
    setLeavingAndCallTime: record('setLeavingAndCallTime'),
    setReturnTime: record('setReturnTime'),
    setLanguage: record('setLanguage'),
    recordFeedback: record('recordFeedback'),
    recordRequest: record('recordRequest'),
    flag: record('flag'),
    ...overrides,
  };
  return { ports, calls };
}

async function run(engine: DialogEngine, utterances: string[]) {
  const replies = [];
  for (const text of utterances) replies.push(await engine.handle({ type: 'utterance', text }));
  return replies;
}

describe('call 1 onboarding', () => {
  it('happy path: location → value → destination → leaving → days → yes → opt-in', async () => {
    const { ports, calls } = makePorts();
    const session = newSession('onboarding', 'hinglish');
    const engine = new DialogEngine(session, null, ports);

    const first = await engine.handle({ type: 'start' });
    expect(first.say).toEqual([]); // rider speaks first
    const intro = await engine.handle({ type: 'utterance', text: 'hello' });
    expect(intro.say[0]).toContain('AI assistant');
    expect(intro.say[1]).toBe('आप Mumbai में किस area में रहते हैं?');

    const r = await run(engine, [...SETUP, 'saade aath', 'haan', 'sunday ko nahi', 'haan', 'haan theek hai']);
    expect(r[0].say).toEqual(['Andheri East, Mumbai, सही है?']);
    expect(r[1].say[0]).toBe('अच्छा, आप Andheri East में रहते हैं! वहाँ तो अभी बारिश हो रही होगी ना।');
    expect(r[1].say[1]).toBe('और आप रोज़ कहाँ जाते हैं? Office या college का area बताइए।');
    expect(r[2].say).toEqual(['Bandra Kurla Complex, Mumbai, सही है?']);
    expect(r[3].say).toEqual(['वैसे आप सुबह कितने बजे निकलते हैं?']);
    expect(r[4].say).toEqual(['साढ़े आठ बजे?']);
    expect(r[5].say[0]).toContain('रोज़ office जाते time');
    expect(r[6].say).toEqual(['तो Sunday छोड़ के रोज़, सही?']);
    expect(r[7].say[0]).toContain('आठ बजे');
    expect(r[8].next).toBe('hangup');
    expect(r[8].say[0]).toContain('कल सुबह आठ बजे बात करते हैं');

    expect(calls.saveLocation).toHaveLength(1);
    expect(calls.saveDestination).toEqual([[BKC]]);

    expect(calls.optIn).toHaveLength(1);
    const [schedule, evidence, action] = calls.optIn[0] as [Record<string, unknown>, Record<string, unknown>, string];
    expect(schedule).toEqual({ leavingTime: '08:30', callTime: '08:00', activeDays: [1, 2, 3, 4, 5, 6] });
    expect(evidence.utterance).toBe('haan theek hai');
    expect(String(evidence.prompt)).toContain('आधा घंटा पहले');
    expect(action).toBe('opt_in');
    expect(session.flags).toEqual([]);
  });

  it('skips the value line when the forecast fails (PRD step 3)', async () => {
    const { ports } = makePorts({ forecastNow: async () => null });
    const engine = new DialogEngine(newSession('onboarding', 'hinglish'), null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' });
    const r = await run(engine, ['Andheri East', 'haan']);
    expect(r[1].say).toEqual(['और आप रोज़ कहाँ जाते हैं? Office या college का area बताइए।']);
  });

  it('"dekhte hain" is not consent; asked once more, then closes without opt-in', async () => {
    const { ports, calls } = makePorts();
    const engine = new DialogEngine(newSession('onboarding', 'hinglish'), null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' });
    const r = await run(engine, [...SETUP, '8 baje', 'haan', 'haan', 'dekhte hain', 'pata nahi']);
    expect(r[7].say[0]).toContain('बस हाँ या ना');
    expect(r[8].next).toBe('hangup');
    expect(calls.optIn).toBeUndefined();
  });

  it('accepts a different call time with read-back', async () => {
    const { ports, calls } = makePorts();
    const engine = new DialogEngine(newSession('onboarding', 'hinglish'), null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' });
    const r = await run(engine, [...SETUP, '9 baje', 'haan', 'roz', 'nahi 8 baje karna', 'haan']);
    expect(r[7].say).toEqual(['आठ बजे?']);
    expect(r[8].next).toBe('hangup');
    expect((calls.optIn[0] as [{ callTime: string }])[0].callTime).toBe('08:00');
  });

  it('"haan, saade saat baje" at the ask is read back, not ignored', async () => {
    const { ports, calls } = makePorts();
    const engine = new DialogEngine(newSession('onboarding', 'hinglish'), null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' });
    const r = await run(engine, [...SETUP, '9 baje', 'haan', 'haan', 'haan, saade saat baje karna', 'haan']);
    expect(r[7].say).toEqual(['साढ़े सात बजे?']);
    expect((calls.optIn[0] as [{ callTime: string }])[0].callTime).toBe('07:30');
  });

  it('a bare "haan" to the days proposal does not call the LLM', async () => {
    let llmCalls = 0;
    const { ports } = makePorts({ extractDays: async () => (llmCalls++, null) });
    const engine = new DialogEngine(newSession('onboarding', 'hinglish'), null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' });
    const r = await run(engine, [...SETUP, '8 baje', 'haan', 'haan']);
    expect(r[6].say[0]).toContain('आधा घंटा पहले');
    expect(llmCalls).toBe(0);
  });

  it('repair ladder: rephrase → choices → last try → skip and flag', async () => {
    const { ports, calls } = makePorts();
    const session = newSession('onboarding', 'hinglish');
    const engine = new DialogEngine(session, null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' });
    const r = await run(engine, [...SETUP, 'pata nahi', 'umm', 'kuch bhi', 'hmm']);
    expect(r[4].say).toEqual(['आप घर से कितने बजे निकलते हैं? जैसे आठ बजे।']);
    expect(r[5].say).toEqual(['सात, आठ या नौ बजे?']);
    expect(r[6].say[0]).toContain('साढ़े आठ बजे');
    expect(r[7].next).toBe('hangup');
    expect(session.flags).toContain('slot_unparsed_leaving');
    expect(calls.flag).toBeDefined();
  });

  it('destination "no" re-asks; a corrected place is read back and saved', async () => {
    const { ports, calls } = makePorts();
    const engine = new DialogEngine(newSession('onboarding', 'hinglish'), null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' });
    const r = await run(engine, ['Andheri East', 'haan', 'Andheri', 'nahi', 'BKC', 'haan']);
    expect(r[2].say).toEqual(['Andheri East, Mumbai, सही है?']);
    expect(r[3].say).toEqual(['तो कहाँ जाते हैं? Office या college का area और शहर बताइए।']);
    expect(r[4].say).toEqual(['Bandra Kurla Complex, Mumbai, सही है?']);
    expect(r[5].say).toEqual(['वैसे आप सुबह कितने बजे निकलते हैं?']);
    expect(calls.saveDestination).toEqual([[BKC]]);
    expect(calls.markDestinationFailed).toBeUndefined();
  });

  it('destination not understood after 2 retries: carries on location-only and flags the rider', async () => {
    const { ports, calls } = makePorts();
    const session = newSession('onboarding', 'hinglish');
    const engine = new DialogEngine(session, null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' });
    // Asked once + 2 retries. "Xyz" geocodes to nothing; a "no" to a read-back also counts.
    const r = await run(engine, ['Andheri East', 'haan', 'Xyz', 'Andheri', 'nahi', 'Xyz', '8 baje', 'haan', 'haan', 'haan']);
    expect(r[2].say).toEqual(['तो कहाँ जाते हैं? Office या college का area और शहर बताइए।']); // retry 1
    expect(r[3].say).toEqual(['Andheri East, Mumbai, सही है?']);
    expect(r[4].say).toEqual(['तो कहाँ जाते हैं? Office या college का area और शहर बताइए।']); // retry 2
    expect(r[5].say).toEqual(['कोई बात नहीं।', 'वैसे आप सुबह कितने बजे निकलते हैं?']); // give up
    expect(calls.markDestinationFailed).toHaveLength(1);
    expect(calls.saveDestination).toBeUndefined();
    expect(session.flags).toContain('destination_failed');
    // The rest of set-up is unchanged and still opts in.
    expect(r[9].next).toBe('hangup');
    expect(calls.optIn).toHaveLength(1);
  });

  it('English: destination is asked, read back and re-asked in English', async () => {
    const { ports, calls } = makePorts();
    const engine = new DialogEngine(newSession('onboarding', 'english'), null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' });
    const r = await run(engine, ['Andheri East', 'yes', 'BKC', 'no', 'BKC please', 'yes']);
    expect(r[1].say.at(-1)).toBe('And where do you ride to every day? Tell me the area of your office or college.');
    expect(r[2].say).toEqual(['Bandra Kurla Complex, Mumbai, is that right?']);
    expect(r[3].say).toEqual(['So where do you ride to? Tell me the area and the city.']);
    expect(r[4].say).toEqual(['Bandra Kurla Complex, Mumbai, is that right?']);
    expect(r[5].say).toEqual(['What time do you usually leave in the morning?']);
    expect(calls.saveDestination).toEqual([[BKC]]);
  });

  it('"call band karo" mid-setup stops at once', async () => {
    const { ports, calls } = makePorts();
    const engine = new DialogEngine(newSession('onboarding', 'hinglish'), null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' });
    const r = await engine.handle({ type: 'utterance', text: 'call band karo' });
    expect(r.next).toBe('hangup');
    expect(r.say[0]).toContain('मेरा number आपके पास ही है');
    expect(calls.optOut).toHaveLength(1);
  });

  it('silence: "Hello?" once, then closes and flags', async () => {
    const { ports } = makePorts();
    const session = newSession('onboarding', 'hinglish');
    const engine = new DialogEngine(session, null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' }); // intro
    const a = await engine.handle({ type: 'silence' });
    expect(a.say).toEqual(['Hello? क्या आपने call छोड़ दी है?']);
    expect(a.listenMs).toBe(10_000);
    const b = await engine.handle({ type: 'silence' });
    expect(b.next).toBe('hangup');
    expect(session.flags).toContain('incomplete_silence');
  });

  it('switches to English when the rider answers in English', async () => {
    const { ports, calls } = makePorts();
    const session = newSession('onboarding', 'hinglish');
    const engine = new DialogEngine(session, null, ports);
    await engine.handle({ type: 'start' });
    await engine.handle({ type: 'silence' });
    const r = await engine.handle({ type: 'utterance', text: 'I live in Andheri' });
    expect(session.language).toBe('english');
    expect(calls.setLanguage).toHaveLength(1);
    expect(r.say[0]).toBe('Andheri East, Mumbai, is that right?');
  });
});

const ACTIVE: DialogRider = {
  status: 'active',
  language: 'hinglish',
  location: { label: 'Andheri East, Mumbai', latitude: 19.11, longitude: 72.87 },
  leavingTime: '08:30',
  callTime: '08:00',
  activeDays: [1, 2, 3, 4, 5],
};

describe('inbound modes', () => {
  it('routes callers by rider state', () => {
    expect(inboundMode(null)).toBe('onboarding');
    expect(inboundMode(ACTIVE)).toBe('requests');
    expect(inboundMode({ ...ACTIVE, status: 'paused' })).toBe('resume');
    expect(inboundMode({ ...ACTIVE, status: 'stopped' })).toBe('resume');
    expect(inboundMode({ ...ACTIVE, status: 'onboarding', leavingTime: null })).toBe('onboarding');
  });

  it('resume: forecast, then ask, then fresh consent', async () => {
    const { ports, calls } = makePorts();
    const engine = new DialogEngine(newSession('resume', 'hinglish'), { ...ACTIVE, status: 'paused' }, ports);
    const start = await engine.handle({ type: 'start' });
    expect(start.say[1]).toContain('Aaj kuch lene ki zaroorat nahi');
    expect(start.say[2]).toBe('Call दोबारा शुरू करूँ, सुबह आठ बजे?');
    const r = await engine.handle({ type: 'utterance', text: 'haan' });
    expect(r.next).toBe('hangup');
    expect((calls.optIn[0] as unknown[])[2]).toBe('resume');
  });
});

describe('daily call', () => {
  const script = {
    opening: 'Hi.',
    body: 'Aaj kuch lene ki zaroorat nahi. 26 degree, baarish nahi. Aaram se nikliye.',
    feedbackQuestion: 'Kal forecast mein baarish thi. Bheege toh nahi?',
    closing: 'शुभ यात्रा!',
    fullText: '',
  };

  it('feedback then 2 s window then Shubh yatra', async () => {
    const { ports, calls } = makePorts();
    const engine = new DialogEngine(newSession('daily', 'hinglish'), ACTIVE, ports);
    const a = await engine.handle({ type: 'start', dailyScript: script });
    expect(a.say).toEqual([script.opening, script.body, script.feedbackQuestion]);
    const b = await engine.handle({ type: 'utterance', text: 'nahi bach gaye' });
    expect((calls.recordFeedback[0] as unknown[])[0]).toBe('stayed_dry');
    expect(b.listenMs).toBe(2000);
    const c = await engine.handle({ type: 'silence' });
    expect(c).toEqual({ say: ['शुभ यात्रा!'], next: 'hangup', listenMs: 0 });
  });

  it('unprompted "kal se 7 baje call karna" in the closing window', async () => {
    const { ports, calls } = makePorts();
    const engine = new DialogEngine(newSession('daily', 'hinglish'), ACTIVE, ports);
    await engine.handle({ type: 'start', dailyScript: { ...script, feedbackQuestion: null } });
    const r = await engine.handle({ type: 'utterance', text: 'kal se 7 baje call karna' });
    expect(r.say).toEqual(['तो अब से सात बजे call करूँ, सही?']);
    await engine.handle({ type: 'utterance', text: 'haan' });
    expect((calls.setCallTime[0] as unknown[])[0]).toBe('07:00');
  });

  it('"kaun?" → explains; a rider who never signed up is opted out', async () => {
    const { ports, calls } = makePorts();
    const engine = new DialogEngine(newSession('daily', 'hinglish'), ACTIVE, ports);
    const a = await engine.handle({ type: 'start', text: 'haan kaun', dailyScript: script });
    expect(a.say).toEqual(['मैं साक्षी बोल रही हूँ। आपने weather call के लिए हाँ कहा था ना?']);
    const b = await engine.handle({ type: 'utterance', text: 'nahi' });
    expect(b.next).toBe('hangup');
    expect(calls.optOut).toHaveLength(1);
  });

  it('out-of-scope question is declined and logged', async () => {
    const { ports, calls } = makePorts();
    const engine = new DialogEngine(newSession('daily', 'hinglish'), ACTIVE, ports);
    await engine.handle({ type: 'start', dailyScript: { ...script, feedbackQuestion: null } });
    const r = await engine.handle({ type: 'utterance', text: 'aaj cricket match hai kya' });
    expect(r.say[0]).toContain('सिर्फ़ मौसम');
    expect((calls.recordRequest[0] as unknown[])[0]).toBe('out_of_scope');
  });
});

// Keeps the Session type in the public surface checked by tsc.
export type _S = Session;
