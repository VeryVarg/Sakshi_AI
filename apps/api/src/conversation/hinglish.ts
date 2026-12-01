/**
 * Deterministic parsers for the short, closed answers Sakshi asks for
 * (PRD §5 "Short and closed"). They run before any LLM call: they are fast
 * (reply gap target < 2 s p95), testable, and cannot invent values. The LLM
 * is only a fallback when these return null.
 *
 * Input is ASR text, which arrives in Latin script (Hinglish), Devanagari or
 * English. Everything is lower-cased and punctuation-stripped first.
 */

export function normalizeUtterance(text: string): string {
  return ` ${text
    .toLowerCase()
    .normalize('NFKC')
    // Devanagari digits → ASCII, so "९ बजे" parses like "9 baje".
    .replace(/[०-९]/g, (d) => String('०१२३४५६७८९'.indexOf(d)))
    .replace(/['’]/g, '')
    .replace(/[.,!?;"()\-–—।॥]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()} `;
}

const has = (t: string, words: readonly string[]) =>
  words.some((w) => t.includes(` ${w} `));

// ---------------------------------------------------------------- stop intent

const STOP_PHRASES = [
  'stop calling', 'stop the calls', 'stop calls', 'stop it', 'please stop', 'dont call', 'do not call',
  'unsubscribe', 'no more calls', 'call nahi chahiye', 'calls nahi chahiye', 'call nahin chahiye',
];

/** "band" / "mat" + an imperative, in Latin script or Devanagari. */
const STOP_PATTERNS = [
  /\s(band|bandh)\s(karo|kar do|kardo|kar dijiye|kar dijie|kar dena|kijiye|kariye|karna|kar den)\s/,
  /\s(call|calls|phone|kol)\s(mat|na)\s(karo|karna|kijiye|kariye|kar)\s/,
  /\smat\s(karo|karna|kijiye|kariye)\s(call|phone)\s/,
  /\s(कॉल|फोन)?\s?बंद\s(करो|कर दो|कर दीजिए|कीजिए)\s/,
  /\s(कॉल|फोन)\sमत\s(करो|करना|कीजिए)\s/,
];

/**
 * A request scoped to a day or period ("Sunday ko call mat karna", "kal call
 * mat karna", "do din call mat karo") is a schedule change, not an opt-out.
 */
const SCOPE_WORDS = [
  'kal', 'aaj', 'parso', 'din', 'dino', 'hafte', 'week', 'weekend', 'weekends', 'tomorrow', 'today',
  'chutti', 'chhutti', 'कल', 'आज', 'दिन',
];

/**
 * Compliance-critical: an opt-out must never depend on the LLM. Matches the
 * PRD rule 'Rider says "call band karo": calls stop at once'.
 */
export function isStopRequest(text: string): boolean {
  const t = normalizeUtterance(text);
  const matched =
    STOP_PHRASES.some((p) => t.includes(` ${p} `)) || STOP_PATTERNS.some((r) => r.test(t)) || t.trim() === 'stop';
  if (!matched) return false;
  const scoped = findDays(t).length > 0 || has(t, SCOPE_WORDS);
  return !scoped;
}

// ------------------------------------------------------------------- yes / no

export type YesNo = 'yes' | 'no' | 'unsure';

const UNSURE = [
  'dekhte hain', 'dekhte hai', 'dekhenge', 'dekhta hoon', 'dekhta hu', 'dekhti hoon', 'dekhti hu', 'dekhunga',
  'dekhungi', 'sochenge', 'soch ke', 'sochke', 'soch kar', 'sochkar', 'sochta hoon', 'sochta hu', 'sochti hoon',
  'sochti hu', 'sochunga', 'sochungi', 'batata hoon', 'batata hu', 'batati hoon', 'batati hu', 'bataunga',
  'bataungi', 'baad mein', 'baad me', 'pata nahi', 'pata nahin', 'shayad', 'maybe', 'not sure', 'let me think',
  'think about it', 'ill think', 'ill let you know', 'later', 'abhi nahi pata', 'देखते हैं', 'देखते है', 'पता नहीं',
  'सोचकर', 'सोच के', 'सोचता हूँ', 'सोचती हूँ', 'सोचेंगे', 'देखता हूँ', 'देखती हूँ', 'देखेंगे', 'बाद में', 'शायद',
  'बताता हूँ', 'बताती हूँ', 'बताऊँगा', 'बताऊंगा',
];
/** Tag questions and idioms that contain a negation word but mean yes. */
const YES_IDIOMS = ['haan na', 'ha na', 'han na', 'haan ji na', 'hai na', 'kyun nahi', 'kyu nahi', 'kyon nahi', 'why not', 'of course', 'हाँ ना', 'हां ना', 'क्यों नहीं', 'हाँ जी ना'];
const NO = [
  'nahi', 'nahin', 'nai', 'na', 'no', 'nope', 'mat', 'galat', 'wrong', 'incorrect', 'not', 'नहीं', 'नही', 'ना', 'गलत',
  'मत', 'ग़लत',
];
const YES = [
  'haan', 'ha', 'han', 'haanji', 'haan ji', 'ji', 'ji haan', 'hanji', 'yes', 'yeah', 'yep', 'yup', 'ok', 'okay',
  'theek hai', 'thik hai', 'theek', 'thik', 'sahi', 'sahi hai', 'bilkul', 'kar do', 'kardo', 'kariye', 'karo',
  'chalega', 'correct', 'right', 'sure', 'done', 'perfect', 'हाँ', 'हां', 'हा', 'जी', 'जी हाँ', 'हाँ जी', 'ठीक है',
  'ठीक', 'सही', 'सही है', 'बिल्कुल', 'कर दो', 'करो', 'कीजिए', 'चलेगा',
];

/**
 * Classifies a reply to a yes/no question. Hedges ("dekhte hain", "sochke
 * batata hoon") are 'unsure', which the consent step treats as no (PRD §8
 * step 6). Hedges are checked first, so "haan, sochke batata hoon" is never
 * read as consent. Returns null when the reply has no yes/no signal.
 */
export function parseYesNo(text: string): YesNo | null {
  let t = normalizeUtterance(text);
  if (has(t, UNSURE)) return 'unsure';
  const idiom = has(t, YES_IDIOMS);
  if (idiom) for (const i of YES_IDIOMS) t = t.replaceAll(` ${i} `, ' haan ');
  if (has(t, NO)) return 'no';
  if (has(t, YES) || idiom) return 'yes';
  return null;
}

// ---------------------------------------------------------------- time of day

const NUMBER_WORDS: Record<string, number> = {
  ek: 1, one: 1, do: 2, two: 2, teen: 3, three: 3, char: 4, chaar: 4, four: 4,
  paanch: 5, panch: 5, five: 5, chhe: 6, chhah: 6, che: 6, chah: 6, six: 6,
  saat: 7, sat: 7, seven: 7, aath: 8, ath: 8, eight: 8, nau: 9, nine: 9,
  das: 10, dus: 10, ten: 10, gyarah: 11, gyaarah: 11, gyara: 11, eleven: 11,
  barah: 12, baarah: 12, bara: 12, twelve: 12,
  एक: 1, दो: 2, तीन: 3, चार: 4, पांच: 5, पाँच: 5, छह: 6, सात: 7, आठ: 8, नौ: 9,
  दस: 10, ग्यारह: 11, बारह: 12,
};

const HOUR_TOKEN = `(\\d{1,2}|${Object.keys(NUMBER_WORDS).join('|')})`;

/** Spoken minutes after "bajkar": "gyarah bajkar das (minute)". */
const MINUTE_WORDS: Record<string, number> = {
  paanch: 5, panch: 5, das: 10, dus: 10, pandrah: 15, pandra: 15, bees: 20, pachees: 25, pachchees: 25,
  tees: 30, paintees: 35, chalees: 40, chalis: 40, paintalis: 45, paintalees: 45, pachaas: 50, pachas: 50, pachpan: 55,
};
const MINUTE_TOKEN = `(\\d{1,2}|${Object.keys(MINUTE_WORDS).join('|')})`;

const EN_ONES: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const EN_TEENS: Record<string, number> = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const EN_TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50 };
const isEnNumber = (w: string) => w in EN_ONES || w in EN_TEENS || w in EN_TENS || w === 'oh';

/** Words after a number that make it a duration or a count, not a clock time. */
const NOT_A_TIME_AFTER = new Set(['minute', 'minutes', 'min', 'mins', 'mint', 'second', 'seconds', 'ghanta', 'ghante', 'hour', 'hours', 'din', 'days', 'km', 'kilometre', 'kilometer', 'saal', 'mahine', 'log', 'baar']);
const CLOCK_CONTEXT = ['baje', 'bje', 'am', 'pm', 'oclock', 'subah', 'shaam', 'sham', 'raat', 'dopahar', 'morning', 'evening', 'night', 'at', 'time', 'सुबह', 'शाम', 'रात', 'बजे'];
const FILLER = new Set(['main', 'mai', 'haan', 'ha', 'ji', 'toh', 'to', 'around', 'about', 'lagbhag', 'karib', 'kareeb', 'yes', 'ok', 'okay']);

/**
 * English clock words: "ten forty eight" → 10:48, "twenty three ten" → 23:10,
 * "seven oh five" → 07:05, "twenty three" → 23:00. Needs at least two number
 * words in a row ("two wheeler" is not a time), is not followed by a duration
 * word ("two three minute pehle"), and an hour without minutes needs a clock
 * word nearby or to be the whole answer ("sector twenty one" is not a time).
 */
function englishClock(t: string): { hour: number; minute: number } | null {
  const words = t.trim().split(' ');
  for (let i = 0; i < words.length; i++) {
    if (!isEnNumber(words[i]) || words[i] === 'oh') continue;
    let j = i;
    while (j < words.length && isEnNumber(words[j])) j++;
    const run = words.slice(i, j);
    if (run.length < 2) continue;
    if (NOT_A_TIME_AFTER.has(words[j] ?? '')) continue;
    const wholeAnswer = words.every((w, k) => (k >= i && k < j) || FILLER.has(w));
    let k = 0;
    let hour: number;
    if (run[0] === 'twenty' && run[1] in EN_ONES && 20 + EN_ONES[run[1]] <= 23) {
      hour = 20 + EN_ONES[run[1]];
      k = 2;
    } else if (run[0] in EN_ONES || run[0] in EN_TEENS) {
      hour = EN_ONES[run[0]] ?? EN_TEENS[run[0]];
      k = 1;
    } else {
      continue;
    }
    const rest = run.slice(k);
    let minute: number | null = null;
    if (rest.length === 0) minute = wholeAnswer || has(t, CLOCK_CONTEXT) ? 0 : null;
    else if (rest[0] === 'oh' && rest.length === 2 && rest[1] in EN_ONES) minute = EN_ONES[rest[1]];
    else if (rest.length === 1 && rest[0] in EN_TEENS) minute = EN_TEENS[rest[0]];
    else if (rest.length === 1 && rest[0] in EN_TENS) minute = EN_TENS[rest[0]];
    else if (rest.length === 2 && rest[0] in EN_TENS && rest[1] in EN_ONES) minute = EN_TENS[rest[0]] + EN_ONES[rest[1]];
    else if (rest.length === 1 && rest[0] in EN_ONES) minute = EN_ONES[rest[0]];
    if (minute !== null && hour <= 23 && minute <= 59) return { hour, minute };
  }
  return null;
}

const NEGATION = ['nahi', 'nahin', 'nai', 'not'];
/** Speech-to-text often writes "nahi" as "nai", which is also "new": it negates only when a time follows. */
const TIME_START = new RegExp(`^(?:\\d|saade|sade|saadhe|sawa|sava|paune|pone|dhai|dhaai|dedh|derh|half|quarter|${Object.keys(NUMBER_WORDS).join('|')})`);
const PM_MARKERS = ['pm', 'shaam', 'sham', 'raat', 'dopahar', 'dopehar', 'evening', 'night', 'शाम', 'रात', 'दोपहर'];
const AM_MARKERS = ['am', 'subah', 'savere', 'morning', 'सुबह'];

function hourValue(token: string): number | null {
  if (/^\d{1,2}$/.test(token)) return Number(token);
  return NUMBER_WORDS[token] ?? null;
}

export interface ParsedTime {
  hhmm: string;
  /** True when AM/PM had to be inferred rather than heard. */
  inferredMeridiem: boolean;
}

/**
 * Parses a spoken clock time: "8:30", "8 baje", "saade aath", "sawa 8",
 * "paune nau", "dhai baje", "half past 8", "quarter to 9", "7.45 am".
 * Bare hours default to the morning, because the question is "subah kitne
 * baje nikalte hain?"; evening markers (shaam, raat, pm) shift to PM.
 */
export function parseTimeOfDay(text: string, defaultPeriod: 'am' | 'pm' = 'am'): ParsedTime | null {
  const t = normalizeUtterance(text);
  // A correction ("aath baje nahi nikalta, raat ko gyarah bajkar paanch pe"): the time after the
  // last "nahi" is the one meant. Day-part words from the whole sentence still apply.
  // Try after each "nahi" from the last one back: "aath baje nahi, nau baje, usse pehle nahi" → nau.
  const negations = [...t.matchAll(new RegExp(` (?:${NEGATION.join('|')}) `, 'g'))].map((m) => m.index).reverse();
  for (const at of negations) {
    const [word, ...rest] = t.slice(at).trim().split(' ');
    if (word === 'nai' && !TIME_START.test(rest[0] ?? '')) continue; // "nai office" = new office
    const after = ` ${rest.join(' ')} `;
    const corrected = parseClock(after, t, defaultPeriod);
    if (corrected) return corrected;
  }
  return parseClock(t, t, defaultPeriod);
}

function parseClock(t: string, whole: string, defaultPeriod: 'am' | 'pm'): ParsedTime | null {
  let hour: number | null = null;
  let minute = 0;
  let m: RegExpExecArray | null;

  if ((m = /\s(\d{1,2})\s*[:.]\s*(\d{2})\s/.exec(t))) {
    hour = Number(m[1]);
    minute = Number(m[2]);
  } else if ((m = /\s(\d{1,2})\s(\d{2})\s(?:baje|am|pm|bje)\s/.exec(t))) {
    hour = Number(m[1]);
    minute = Number(m[2]);
  } else if ((m = /\s(\d{1,2})\s*baj(?:e|ke)\s(\d{1,2})\s*(?:minute|min|mint)/.exec(t))) {
    hour = Number(m[1]);
    minute = Number(m[2]);
  } else if ((m = new RegExp(`\\s${HOUR_TOKEN}\\s?baj\\s?(?:kar|ke)\\s${MINUTE_TOKEN}\\s`).exec(t))) {
    // "gyarah bajkar das (minute)", "11 baj ke 10".
    hour = hourValue(m[1]);
    minute = /^\d/.test(m[2]) ? Number(m[2]) : MINUTE_WORDS[m[2]];
  } else if (has(t, ['dhai', 'dhaai', 'ढाई'])) {
    hour = 2;
    minute = 30;
  } else if (has(t, ['dedh', 'derh', 'डेढ़'])) {
    hour = 1;
    minute = 30;
  } else if ((m = new RegExp(`\\s(?:saade|sade|saadhe|साढ़े)\\s${HOUR_TOKEN}\\s`).exec(t))) {
    hour = hourValue(m[1]);
    minute = 30;
  } else if ((m = new RegExp(`\\s(?:sawa|sava|सवा)\\s${HOUR_TOKEN}\\s`).exec(t))) {
    hour = hourValue(m[1]);
    minute = 15;
  } else if ((m = new RegExp(`\\s(?:paune|pone|पौने)\\s${HOUR_TOKEN}\\s`).exec(t))) {
    const h = hourValue(m[1]);
    hour = h === null ? null : h === 1 ? 12 : h - 1;
    minute = 45;
  } else if ((m = new RegExp(`\\shalf past ${HOUR_TOKEN}\\s`).exec(t))) {
    hour = hourValue(m[1]);
    minute = 30;
  } else if ((m = new RegExp(`\\squarter past ${HOUR_TOKEN}\\s`).exec(t))) {
    hour = hourValue(m[1]);
    minute = 15;
  } else if ((m = new RegExp(`\\squarter to ${HOUR_TOKEN}\\s`).exec(t))) {
    const h = hourValue(m[1]);
    hour = h === null ? null : h === 1 ? 12 : h - 1;
    minute = 45;
  } else if ((m = new RegExp(`\\s${HOUR_TOKEN}\\s?(?:baje|bje|बजे|o clock|oclock|am|pm)\\s`).exec(t))) {
    hour = hourValue(m[1]);
  } else if ((m = /^\s(\d{1,2})\s$/.exec(t))) {
    hour = Number(m[1]);
  } else if ((m = new RegExp(`^\\s${HOUR_TOKEN}\\s$`).exec(t))) {
    hour = hourValue(m[1]);
  } else {
    const en = englishClock(t);
    if (en) {
      hour = en.hour;
      minute = en.minute;
    }
  }

  if (hour === null || hour > 23 || minute > 59) return null;

  // The clause's own day-part word wins; else one from the whole sentence ("raat ko, 11 nahi, saade 11").
  const ownPm = has(t, PM_MARKERS);
  const ownAm = has(t, AM_MARKERS);
  const pmMarker = ownPm || (!ownAm && has(whole, PM_MARKERS));
  const amMarker = ownAm || (!ownPm && has(whole, AM_MARKERS));
  let inferredMeridiem = false;

  if (hour >= 1 && hour <= 12) {
    if (pmMarker && hour < 12) hour += 12;
    else if (amMarker && hour === 12) hour = 0;
    else if (!pmMarker && !amMarker) {
      inferredMeridiem = true;
      if (defaultPeriod === 'pm' && hour < 12) hour += 12;
    }
  }

  return {
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    inferredMeridiem,
  };
}

// ------------------------------------------------------------------------ days

const DAY_NAMES: Array<[number, readonly string[]]> = [
  [0, ['sunday', 'ravivar', 'raviwar', 'itvaar', 'itwar', 'itwaar', 'रविवार', 'इतवार', 'संडे']],
  [1, ['monday', 'somvar', 'somwar', 'सोमवार', 'मंडे']],
  [2, ['tuesday', 'mangalvar', 'mangalwar', 'mangal', 'मंगलवार']],
  [3, ['wednesday', 'budhvar', 'budhwar', 'budh', 'बुधवार']],
  [4, ['thursday', 'guruvar', 'guruwar', 'brihaspativar', 'veervar', 'गुरुवार']],
  [5, ['friday', 'shukravar', 'shukrawar', 'shukra', 'शुक्रवार']],
  [6, ['saturday', 'shanivar', 'shaniwar', 'shani', 'शनिवार']],
];

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];
const WEEKEND = [0, 6];

function findDays(t: string): number[] {
  const found: Array<{ day: number; index: number }> = [];
  for (const [day, names] of DAY_NAMES) {
    for (const name of names) {
      const idx = t.indexOf(` ${name} `);
      if (idx >= 0) {
        found.push({ day, index: idx });
        break;
      }
    }
  }
  return found.sort((a, b) => a.index - b.index).map((f) => f.day);
}

function dayRange(from: number, to: number): number[] {
  const out: number[] = [];
  for (let d = from; ; d = (d + 1) % 7) {
    out.push(d);
    if (d === to) break;
  }
  return out;
}

const EXCLUDE_MARKERS = [
  'नहीं', 'नही', 'छोड़', 'छोड़के', 'छोड़ के', 'छुट्टी', 'मत', 'बंद',
  'nahi', 'nahin', 'nai', 'chhod', 'chod', 'chhodke', 'chodke', 'chhod ke',
  'chod ke', 'except', 'off', 'chutti', 'chhutti', 'mat', 'not', 'no', 'band',
  'leave', 'holiday', 'nahi jata', 'nahi jaata', 'ghar pe', 'ghar par',
];
const ONLY_MARKERS = ['sirf', 'bas', 'only', 'just', 'keval', 'kewal', 'सिर्फ', 'सिर्फ़', 'बस', 'केवल'];

/**
 * Turns the rider's answer to "roz call karun?" into the set of call days.
 * The PRD flow proposes all seven days and the rider names the days to drop,
 * so "sunday ko nahi" means every day except Sunday. Returns null when no day
 * information was found, so the caller can repair.
 */
export function parseActiveDays(text: string): number[] | null {
  const t = normalizeUtterance(text);
  const sorted = (days: Iterable<number>) => [...new Set(days)].sort((a, b) => a - b);

  let named = findDays(t);
  const mentionsWeekend = has(t, ['weekend', 'weekends', 'week end', 'saturday sunday', 'shanivar ravivar']);
  const mentionsWeekdays = has(t, ['weekdays', 'weekday', 'working days', 'office days']);

  const range = /\s(\S+)\s(?:se|to|till|tak|से)\s(\S+)\s/.exec(t);
  if (range) {
    const from = findDays(` ${range[1]} `)[0];
    const to = findDays(` ${range[2]} `)[0];
    if (from !== undefined && to !== undefined) named = dayRange(from, to);
  }

  // A negation wins over "sirf/bas": "roz karo, bas sunday nahi" means every
  // day except Sunday. Only "baaki nahi" ("not the rest") keeps the list.
  const restExcluded = has(t, ['baaki nahi', 'baki nahi', 'aur koi din nahi', 'not the rest']);
  const excluding = has(t, EXCLUDE_MARKERS) && !restExcluded;
  const only = !excluding && (has(t, ONLY_MARKERS) || restExcluded || (range !== null && named.length > 1));

  if (has(t, ['roz', 'rozana', 'daily', 'every day', 'everyday', 'sab din', 'saare din', 'saton din', 'har din', 'रोज़', 'रोज', 'रोजाना', 'हर दिन', 'सब दिन']) && !excluding && named.length === 0) {
    return ALL_DAYS;
  }

  if (mentionsWeekdays && !excluding) return WEEKDAYS;
  if (mentionsWeekend && excluding && named.every((d) => WEEKEND.includes(d))) return WEEKDAYS;

  if (named.length === 0) {
    if (mentionsWeekend && !excluding) return WEEKEND;
    return null;
  }

  if (only) return sorted(named);
  if (excluding) {
    const drop = new Set([...named, ...(mentionsWeekend ? WEEKEND : [])]);
    const kept = ALL_DAYS.filter((d) => !drop.has(d));
    return kept.length > 0 ? kept : null;
  }
  return sorted(named);
}

const DAY_LABEL_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Read-back label for a day set: "Monday se Friday", "Sunday chhod ke roz". */
export function describeDays(days: number[], language: 'hinglish' | 'english'): string {
  const set = [...new Set(days)].sort((a, b) => a - b);
  const hi = language === 'hinglish';
  if (set.length === 7) return hi ? 'रोज़' : 'every day';
  if (set.length === 6) {
    const missing = ALL_DAYS.find((d) => !set.includes(d))!;
    return hi ? `${DAY_LABEL_EN[missing]} छोड़ के रोज़` : `every day except ${DAY_LABEL_EN[missing]}`;
  }
  // Contiguous run, possibly wrapping past Saturday.
  for (let start = 0; start < 7; start++) {
    const run = dayRange(start, (start + set.length - 1) % 7);
    if (set.length > 2 && run.every((d) => set.includes(d))) {
      const from = DAY_LABEL_EN[run[0]];
      const to = DAY_LABEL_EN[run[run.length - 1]];
      return hi ? `${from} से ${to}` : `${from} to ${to}`;
    }
  }
  const names = set.map((d) => DAY_LABEL_EN[d]);
  const last = names.pop()!;
  return names.length ? `${names.join(', ')} ${hi ? 'और' : 'and'} ${last}` : last;
}

// --------------------------------------------------------------- barge-in rule

const INTERRUPT_COMMANDS = ['ruko', 'rukiye', 'ruk', 'wait', 'stop', 'suno', 'ek minute', 'hold on', 'रुको'];
const BACKCHANNEL = ['haan', 'ha', 'hmm', 'hm', 'achha', 'accha', 'ok', 'okay', 'ji', 'haanji', 'han', 'uh', 'huh'];

/**
 * PRD §8: '"Haan" or "hmm" while Sakshi speaks: ignored. Only 2 or more
 * words, or a command like "ruko", interrupts.' The voice layer calls this on
 * partial transcripts to decide whether to stop TTS playback.
 */
export function shouldBargeIn(partialTranscript: string): boolean {
  const t = normalizeUtterance(partialTranscript);
  if (has(t, INTERRUPT_COMMANDS) || isStopRequest(partialTranscript)) return true;
  const words = t.trim().split(' ').filter((w) => w && !BACKCHANNEL.includes(w));
  return words.length >= 2;
}

// ------------------------------------------------------------- language switch

const ENGLISH_HINTS = ['the', 'is', 'i', 'my', 'am', 'what', 'please', 'leave', 'office', 'yes', 'no', 'at', 'in', 'live', 'from', 'to', 'it'];
const HINDI_HINTS = ['hai', 'hain', 'hoon', 'hu', 'mein', 'me', 'kya', 'nahi', 'haan', 'baje', 'mera', 'meri', 'aap', 'karo', 'ko', 'se', 'ka', 'ki', 'ke', 'rehta', 'rehti'];

/**
 * PRD §8: Hinglish by default; if the rider answers in English, keep it
 * English. Requires a few words so a lone "yes" or "ok" does not flip it.
 */
export function detectsEnglish(text: string): boolean {
  if (/[ऀ-ॿ]/.test(text)) return false;
  const words = normalizeUtterance(text).trim().split(' ');
  if (words.length < 3) return false;
  const en = words.filter((w) => ENGLISH_HINTS.includes(w)).length;
  const hi = words.filter((w) => HINDI_HINTS.includes(w)).length;
  return en >= 2 && hi === 0;
}

// ------------------------------------------------------------ place guessing

const PLACE_FILLER = new Set([
  'main', 'mai', 'mein', 'me', 'hum', 'ham', 'mera', 'meri', 'mere', 'ghar', 'rehta', 'rehti', 'rehte', 'rahta',
  'rahti', 'hoon', 'hu', 'hun', 'hai', 'hain', 'se', 'toh', 'to', 'ji', 'haan', 'ha', 'han', 'na', 'yaar',
  'area', 'location', 'basically', 'actually', 'abhi', 'wala', 'wali', 'waala', 'i', 'live', 'stay', 'in', 'at',
  'my', 'home', 'is', 'am', 'from', 'near', 'paas', 'ke', 'ki', 'ka', 'the', 'hello', 'hi', 'namaste', 'sir',
  'madam', 'ok', 'okay', 'please',
  'मैं', 'में', 'मे', 'हम', 'मेरा', 'मेरी', 'मेरे', 'घर', 'रहता', 'रहती', 'रहते', 'हूँ', 'हूं', 'हु', 'है', 'हैं',
  'से', 'तो', 'जी', 'हाँ', 'हां', 'ना', 'यार', 'के', 'की', 'का', 'पास', 'नमस्ते',
]);

/**
 * Fast rule-based guess at the place in "Main Malad West mein rehta hoon"
 * ("Malad West"). Used to start geocoding speculatively while the LLM does
 * the careful extraction; the LLM's answer always wins if they differ.
 */
export function quickPlaceGuess(text: string): string | null {
  const kept = text
    .replace(/[.,!?।॥]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !PLACE_FILLER.has(w.toLowerCase()));
  if (kept.length === 0 || kept.length > 5) return null;
  return kept.join(' ');
}

/**
 * Whether the LLM's place (`llm`) is the same as the rule-based guess, ignoring
 * case, punctuation and a ", City" the LLM may add. "Andheri East" vs "Andheri"
 * is NOT the same: the more precise LLM answer must win.
 */
export function samePlace(llm: string, guess: string): boolean {
  const n = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
  return n(llm) === n(guess) || n(llm.split(',')[0]) === n(guess);
}
