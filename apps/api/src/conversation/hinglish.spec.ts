import {
  describeDays,
  detectsEnglish,
  isStopRequest,
  parseActiveDays,
  parseTimeOfDay,
  parseYesNo,
  shouldBargeIn,
} from './hinglish.js';

describe('parseYesNo', () => {
  it.each([
    ['Haan', 'yes'],
    ['haan ji theek hai', 'yes'],
    ['ok kar do', 'yes'],
    ['bilkul', 'yes'],
    ['nahi', 'no'],
    ['nahi, kuch aur time', 'no'],
    ['galat hai', 'no'],
    ['dekhte hain', 'unsure'],
    ['pata nahi yaar', 'unsure'],
    ['हाँ', 'yes'],
  ])('%s -> %s', (text, expected) => {
    expect(parseYesNo(text)).toBe(expected);
  });

  it('returns null with no signal', () => {
    expect(parseYesNo('andheri east')).toBeNull();
  });
});

describe('parseTimeOfDay', () => {
  it.each([
    ['8:30', '08:30'],
    ['8.45 baje', '08:45'],
    ['saade aath', '08:30'],
    ['saade aath baje nikalta hoon', '08:30'],
    ['sawa nau', '09:15'],
    ['paune nau', '08:45'],
    ['8 baje', '08:00'],
    ['aath baje', '08:00'],
    ['9', '09:00'],
    ['half past 8', '08:30'],
    ['quarter to 9', '08:45'],
    ['7 am', '07:00'],
    ['shaam 6 baje', '18:00'],
    ['6 pm', '18:00'],
    ['dhai baje', '02:30'],
    ['8 bajke 20 minute', '08:20'],
  ])('%s -> %s', (text, expected) => {
    expect(parseTimeOfDay(text)?.hhmm).toBe(expected);
  });

  // Live call, 1 Dec 2026: these took Sakshi 6 tries.
  it.each([
    ['Nahi nahi nahi nahi, main aath baje nahi nikalta, main raat ko gyaarah bajkar paanch pe nikalta hoon.', '23:05'],
    ['Raat ko gyaarah bajkar das minute.', '23:10'],
    ['Gyarah bajkar das minute.', '11:10'],
    ['11 baj ke 10', '11:10'],
    ['Twenty three.', '23:00'],
    ['Twenty three ten.', '23:10'],
    ['Sakshi, mera calling ka time tum ten forty eight kar dijiye PM roz ka.', '22:48'],
    ['seven oh five', '07:05'],
    ['eleven thirty', '11:30'],
    ['9 baje nahi, 10 baje', '10:00'],
    ['raat ko, gyarah nahi, saade gyarah', '23:30'],
    ['subah nahi, shaam 6 baje', '18:00'],
  ])('live phrasing: %s -> %s', (text, expected) => {
    expect(parseTimeOfDay(text)?.hhmm).toBe(expected);
  });

  it('review round 3: corrections, "nai" = new, durations and counts are not clock times', () => {
    expect(parseTimeOfDay('aath baje nahi, nau baje nikalta hoon, usse pehle nahi')?.hhmm).toBe('09:00');
    expect(parseTimeOfDay('9 baje nikalta hoon nai office 10 baje khulti hai')?.hhmm).toBe('09:00');
    // ...but STT often writes "nahi" as "nai": a correction when a time follows (review round 4).
    expect(parseTimeOfDay('aath baje nai, nau baje')?.hhmm).toBe('09:00');
    expect(parseTimeOfDay('8 baje nai 9 baje')?.hhmm).toBe('09:00');
    expect(parseTimeOfDay('nai saade aath')?.hhmm).toBe('08:30');
    expect(parseTimeOfDay('haan, two three minute pehle call karna')).toBeNull();
    expect(parseTimeOfDay('seven eight minute')).toBeNull();
    expect(parseTimeOfDay('main sector twenty one mein rehta hoon')).toBeNull();
    // Still times:
    expect(parseTimeOfDay('Twenty three.')?.hhmm).toBe('23:00');
    expect(parseTimeOfDay('raat ko twenty three')?.hhmm).toBe('23:00');
    expect(parseTimeOfDay('at seven thirty')?.hhmm).toBe('07:30');
  });

  it('English number words are not a time unless at least two in a row', () => {
    expect(parseTimeOfDay('main two wheeler se jaata hoon')).toBeNull();
    expect(parseTimeOfDay('do din baad')).toBeNull();
    expect(parseTimeOfDay('nahi')).toBeNull();
  });

  it('flags inferred meridiem', () => {
    expect(parseTimeOfDay('8 baje')?.inferredMeridiem).toBe(true);
    expect(parseTimeOfDay('subah 8 baje')?.inferredMeridiem).toBe(false);
  });

  it('rejects junk', () => {
    expect(parseTimeOfDay('pata nahi')).toBeNull();
    expect(parseTimeOfDay('25:00')).toBeNull();
  });
});

describe('parseActiveDays', () => {
  it.each<[string, number[]]>([
    ['sunday ko nahi', [1, 2, 3, 4, 5, 6]],
    ['saturday sunday nahi', [1, 2, 3, 4, 5]],
    ['weekend chhod ke', [1, 2, 3, 4, 5]],
    ['sirf monday se friday', [1, 2, 3, 4, 5]],
    ['monday to saturday', [1, 2, 3, 4, 5, 6]],
    ['weekdays', [1, 2, 3, 4, 5]],
    ['roz', [0, 1, 2, 3, 4, 5, 6]],
    ['somvar se shukravar', [1, 2, 3, 4, 5]],
    ['ravivar ko chhutti hoti hai', [1, 2, 3, 4, 5, 6]],
    ['sirf tuesday aur thursday', [2, 4]],
  ])('%s', (text, expected) => {
    expect(parseActiveDays(text)).toEqual(expected);
  });

  it('returns null with no day info', () => {
    expect(parseActiveDays('pata nahi')).toBeNull();
  });
});

describe('describeDays', () => {
  it('reads back day sets naturally', () => {
    expect(describeDays([0, 1, 2, 3, 4, 5, 6], 'hinglish')).toBe('रोज़');
    expect(describeDays([1, 2, 3, 4, 5], 'hinglish')).toBe('Monday से Friday');
    expect(describeDays([1, 2, 3, 4, 5, 6], 'hinglish')).toBe('Sunday छोड़ के रोज़');
    expect(describeDays([2, 4], 'english')).toBe('Tuesday and Thursday');
  });
});

describe('isStopRequest', () => {
  it.each(['call band karo', 'Bas, call band kar do please', "don't call me again", 'stop', 'कॉल बंद करो'])(
    'detects %s',
    (text) => expect(isStopRequest(text)).toBe(true),
  );
  it.each(['8 baje call karna', 'haan', 'stop at andheri station'])('ignores %s', (text) =>
    expect(isStopRequest(text)).toBe(false),
  );
});

describe('shouldBargeIn', () => {
  it('ignores backchannels', () => {
    expect(shouldBargeIn('haan')).toBe(false);
    expect(shouldBargeIn('hmm haan')).toBe(false);
  });
  it('interrupts on commands or 2+ words', () => {
    expect(shouldBargeIn('ruko')).toBe(true);
    expect(shouldBargeIn('kal 8 baje')).toBe(true);
  });
});

describe('detectsEnglish', () => {
  it('switches only on clear English sentences', () => {
    expect(detectsEnglish('I leave at 8 in the morning')).toBe(true);
    expect(detectsEnglish('yes')).toBe(false);
    expect(detectsEnglish('main 8 baje nikalta hoon')).toBe(false);
  });
});
