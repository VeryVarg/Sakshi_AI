import type { FeltCondition } from '../advice/advice.engine.js';
import { describeDays } from '../conversation/hinglish.js';
import type { Language } from './daily-script.js';

/**
 * Everything Sakshi says outside the daily forecast body, in one place so a
 * native Hinglish speaker can review it before launch (PRD §8). Persona:
 * polite, direct, "आप", short sentences, no jokes.
 *
 * Script policy (Hinglish): Hindi words in Devanagari, English words in Latin
 * script ("आप किस area में रहते हैं?"). This is what the dashboard shows and
 * what Sarvam's Hindi voice reads. English-mode lines are plain English.
 */

const HOUR_WORDS = ['बारह', 'एक', 'दो', 'तीन', 'चार', 'पाँच', 'छह', 'सात', 'आठ', 'नौ', 'दस', 'ग्यारह', 'बारह'];

/** Spoken read-back of a clock time: "08:30" → "साढ़े आठ बजे" / "8:30 a.m.". */
export function speakTime(hhmm: string, lang: Language): string {
  const [h24, m] = hhmm.split(':').map(Number);
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  if (lang === 'english') {
    const suffix = h24 < 12 ? 'a.m.' : 'p.m.';
    return m === 0 ? `${h12} ${suffix}` : `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
  }
  const next12 = (h12 % 12) + 1;
  if (m === 0) return `${HOUR_WORDS[h12]} बजे`;
  if (m === 30) return h12 === 1 ? 'डेढ़ बजे' : h12 === 2 ? 'ढाई बजे' : `साढ़े ${HOUR_WORDS[h12]} बजे`;
  if (m === 15) return `सवा ${HOUR_WORDS[h12]} बजे`;
  if (m === 45) return `पौने ${HOUR_WORDS[next12]} बजे`;
  return `${h12} बजकर ${m} मिनट`;
}

function periodWord(hhmm: string, lang: Language): string {
  const h = Number(hhmm.slice(0, 2));
  if (lang === 'english') return h < 5 ? 'night' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening';
  return h < 5 ? 'रात' : h < 12 ? 'सुबह' : h < 17 ? 'दोपहर' : h < 20 ? 'शाम' : 'रात';
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** "कल सुबह साढ़े आठ बजे" / "tomorrow morning at 8:30 a.m." */
export function speakNextCall(daysAhead: number, weekday: number, callTime: string, lang: Language): string {
  const t = speakTime(callTime, lang);
  const p = periodWord(callTime, lang);
  if (lang === 'english') {
    const day = daysAhead === 0 ? 'today' : daysAhead === 1 ? 'tomorrow' : `on ${DAY_NAMES[weekday]}`;
    return `${day} ${p} at ${t}`;
  }
  const day = daysAhead === 0 ? 'आज' : daysAhead === 1 ? 'कल' : `${DAY_NAMES[weekday]} को`;
  return `${day} ${p} ${t}`;
}

const FELT_HI: Record<FeltCondition, string> = {
  baarish: 'बारिश हो रही होगी',
  dhoop: 'धूप निकली होगी',
  garmi: 'गर्मी हो रही होगी',
  thand: 'ठंड हो रही होगी',
  badal: 'बादल छाए होंगे',
  mausam_accha: 'मौसम अच्छा होगा',
};
const FELT_EN: Record<FeltCondition, string> = {
  baarish: "it's probably raining there right now",
  dhoop: "it's probably sunny there right now",
  garmi: "it's probably hot there right now",
  thand: "it's probably cold there right now",
  badal: "it's probably cloudy there right now",
  mausam_accha: 'the weather is probably pleasant there right now',
};

type L = Language;
const pick = (lang: L, hi: string, en: string) => (lang === 'english' ? en : hi);

export const Lines = {
  // Call 1, step 1. PRD rule: states that Sakshi is an AI and the promise, in ~8 s.
  open: (l: L) =>
    pick(
      l,
      'नमस्ते! मैं साक्षी बोल रही हूँ, एक AI assistant। Office जाते time मैं आपको बारिश और मौसम से बचा सकती हूँ।',
      "Hello! I'm Sakshi, an AI assistant. I can help you stay dry and dressed right for your ride to work.",
    ),
  // Step 2.
  askLocation: (l: L, city: string | null) =>
    city
      ? pick(l, `आप ${city} में किस area में रहते हैं?`, `Which area of ${city} do you live in?`)
      : pick(l, 'आप किस area में रहते हैं? Area और शहर बताइए।', 'Which area and city do you live in?'),
  askLocationAgain: (l: L) => pick(l, 'तो क्या लिखूँ? अपने area का नाम बताइए।', 'What should I note down? Tell me your area.'),
  locationChoices: (l: L) =>
    pick(l, 'बस अपने area का नाम बोलिए, जैसे "Andheri East"।', 'Just say the name of your area, like "Andheri East".'),
  locationLastTry: (l: L) =>
    pick(l, 'एक बार और, धीरे से अपने area का नाम बोलिए।', 'One more time, please say your area slowly.'),
  confirmLocation: (l: L, label: string) => pick(l, `${label}, सही है?`, `${label}, is that right?`),
  // Step 3: value before asks, as a felt word, not a number.
  value: (l: L, area: string, felt: FeltCondition | null) =>
    felt
      ? pick(l, `अच्छा, आप ${area} में रहते हैं! वहाँ तो अभी ${FELT_HI[felt]} ना।`, `Got it, ${area}! ${FELT_EN[felt]}.`)
      : pick(l, `अच्छा, आप ${area} में रहते हैं!`, `Got it, ${area}!`),
  // Step 3b (v1): where the rider rides to.
  askDestination: (l: L) =>
    pick(l, 'और आप रोज़ कहाँ जाते हैं? Office या college का area बताइए।', 'And where do you ride to every day? Tell me the area of your office or college.'),
  askDestinationAgain: (l: L) =>
    pick(l, 'तो कहाँ जाते हैं? Office या college का area और शहर बताइए।', 'So where do you ride to? Tell me the area and the city.'),
  noProblem: (l: L) => pick(l, 'कोई बात नहीं।', 'No problem.'),
  // Step 4.
  askLeaving: (l: L) => pick(l, 'वैसे आप सुबह कितने बजे निकलते हैं?', 'What time do you usually leave in the morning?'),
  leavingRephrase: (l: L) =>
    pick(l, 'आप घर से कितने बजे निकलते हैं? जैसे आठ बजे।', 'When do you leave home? For example, 8 a.m.'),
  leavingChoices: (l: L) => pick(l, 'सात, आठ या नौ बजे?', '7, 8 or 9 a.m.?'),
  leavingLastTry: (l: L) => pick(l, 'बस इतना बोलिए, जैसे "साढ़े आठ बजे"।', 'Just say the time, like "8:30".'),
  askLeavingAgain: (l: L) => pick(l, 'तो कितने बजे निकलते हैं?', 'So what time do you leave?'),
  // Outside 5-11 a.m. the part of day is said too: "दोपहर दो बजे?".
  confirmTime: (l: L, hhmm: string) => {
    const h = Number(hhmm.slice(0, 2));
    const t = h >= 5 && h < 12 || l === 'english' ? speakTime(hhmm, l) : `${periodWord(hhmm, l)} ${speakTime(hhmm, l)}`;
    return pick(l, `${t}?`, `${t}, right?`);
  },
  // Step 5.
  proposeDays: (l: L) =>
    pick(
      l,
      'ठीक है, मैं आपको रोज़ office जाते time weather बताऊँगी। किसी दिन call नहीं चाहिए तो बताइए।',
      "Okay, I'll call you every day before you leave. Tell me if there are days you don't want a call.",
    ),
  daysRephrase: (l: L) => pick(l, 'किस दिन call नहीं चाहिए? जैसे Sunday।', "Which days don't you want a call? For example, Sunday."),
  daysChoices: (l: L) => pick(l, 'रोज़ call करूँ, या सिर्फ़ Monday से Friday?', 'Every day, or only Monday to Friday?'),
  confirmDays: (l: L, days: number[]) =>
    pick(l, `तो ${describeDays(days, l)}, सही?`, `So ${describeDays(days, l)}, right?`),
  // Step 6.
  askPermission: (l: L, callTime: string) =>
    pick(
      l,
      `क्या मैं निकलने से आधा घंटा पहले, यानी ${speakTime(callTime, l)}, call करूँ? या आप किसी और time पे call चाहते हैं?`,
      `Shall I call you half an hour before you leave, at ${speakTime(callTime, l)}? Or would you like a different time?`,
    ),
  askPermissionAgain: (l: L, callTime: string) =>
    pick(l, `बस हाँ या ना बताइए: क्या मैं रोज़ ${speakTime(callTime, l)} call करूँ?`, `Just yes or no: shall I call you at ${speakTime(callTime, l)}?`),
  askWhichCallTime: (l: L) => pick(l, 'तो किस time call करूँ?', 'What time should I call?'),
  callTimeChoices: (l: L) => pick(l, 'जैसे सात बजे, या साढ़े सात?', 'For example 7 or 7:30 a.m.?'),
  noConsentClose: (l: L) =>
    pick(l, 'कोई बात नहीं। जब चाहें, इसी number पे call कर लीजिए। Bye!', 'No problem. Call this number whenever you like. Bye!'),
  // Step 7. PRD rule: shows how to change or stop.
  close: (l: L, nextCall: string) =>
    pick(
      l,
      `ठीक है, ${nextCall} बात करते हैं! Time बदलना हो या call बंद करनी हो, बस call पे बता दीजिए या इसी number पे call कीजिए। Bye!`,
      `Great, talk to you ${nextCall}! To change the time or stop calls, just tell me on a call or call this number. Bye!`,
    ),

  // Repair, silence, edges (PRD §8).
  silencePrompt: (l: L) => pick(l, 'Hello? क्या आपने call छोड़ दी है?', 'Hello? Are you still there?'),
  silenceClose: (l: L) =>
    pick(l, 'लगता है अभी बात नहीं हो पा रही। बाद में इसी number पे call कर लीजिए। Bye!', "Seems we can't talk right now. Call this number later. Bye!"),
  couldNotUnderstandClose: (l: L) =>
    pick(
      l,
      'माफ़ कीजिए, मुझे ठीक से समझ नहीं आया। थोड़ी देर बाद इसी number पे दोबारा call कर लीजिए। Bye!',
      "Sorry, I couldn't catch that. Please call this number again in a little while. Bye!",
    ),
  stopped: (l: L) =>
    pick(
      l,
      'ठीक है, calls बंद कर दी हैं। पर अगर आपको याद आए तो मेरा number आपके पास ही है।',
      "Okay, I've stopped the calls. If you change your mind, you have my number.",
    ),
  paused: (l: L) =>
    pick(
      l,
      'ठीक है, अभी के लिए calls रोक दी हैं। दोबारा शुरू करनी हो तो इसी number पे call कर लीजिए।',
      "Okay, I've paused the calls. Call this number when you want them back.",
    ),
  whoIsThis: (l: L) =>
    pick(l, 'मैं साक्षी बोल रही हूँ। आपने weather call के लिए हाँ कहा था ना?', "It's Sakshi. You asked me for morning weather calls, right?"),
  wrongPerson: (l: L) =>
    pick(l, 'माफ़ कीजिए, गलती से call लग गया। अब इस number पे call नहीं करूँगी।', "Sorry, my mistake. I won't call this number again."),
  outOfScope: (l: L) =>
    pick(
      l,
      'माफ़ कीजिए, अभी मैं सिर्फ़ मौसम और क्या पहनें या साथ ले जाएँ, यह बता सकती हूँ।',
      'Sorry, for now I can only help with the weather and what to wear or carry.',
    ),
  confirmNewCallTime: (l: L, hhmm: string) =>
    pick(l, `तो अब से ${speakTime(hhmm, l)} call करूँ, सही?`, `So I'll call at ${speakTime(hhmm, l)} from now on, right?`),
  callTimeChanged: (l: L, hhmm: string) =>
    pick(l, `ठीक है, अब से ${speakTime(hhmm, l)} call करूँगी।`, `Done, I'll call at ${speakTime(hhmm, l)} from now on.`),
  confirmNewLeaving: (l: L, leave: string, call: string) =>
    pick(
      l,
      `तो आप ${speakTime(leave, l)} निकलेंगे, और मैं ${speakTime(call, l)} call करूँगी, सही?`,
      `So you leave at ${speakTime(leave, l)} and I'll call at ${speakTime(call, l)}, right?`,
    ),
  askNewPlace: (l: L) => pick(l, 'नई location क्या लिखूँ?', "What's your new area?"),
  locationChanged: (l: L, label: string) =>
    pick(l, `ठीक है, अब से ${label} का मौसम बताऊँगी।`, `Done, I'll use the weather for ${label} from now on.`),
  returnTimeNoted: (l: L, hhmm: string) =>
    pick(l, `ठीक है, ${speakTime(hhmm, l)} आते वक़्त का मौसम भी बताऊँगी।`, `Got it, I'll include the weather for your ride back at ${speakTime(hhmm, l)}.`),
  feedbackWet: (l: L) => pick(l, 'ओह, sorry! आगे से और ध्यान रखूँगी।', "Oh, sorry about that! I'll be more careful."),
  feedbackDry: (l: L) => pick(l, 'अच्छा लगा सुनके!', 'Glad to hear it!'),
  greetingActive: (l: L) =>
    pick(l, 'नमस्ते! मैं साक्षी। बोलिए, क्या मदद करूँ?', "Hello, it's Sakshi. How can I help?"),
  anythingElse: (l: L) => pick(l, 'और कुछ?', 'Anything else?'),
  okBye: (l: L) => pick(l, 'ठीक है। Bye!', 'Okay. Bye!'),
  greetingResume: (l: L) => pick(l, 'नमस्ते! मैं साक्षी बोल रही हूँ।', "Hello, it's Sakshi."),
  askResume: (l: L, callTime: string) =>
    pick(l, `Call दोबारा शुरू करूँ, ${periodWord(callTime, l)} ${speakTime(callTime, l)}?`, `Shall I restart your calls at ${speakTime(callTime, l)}?`),
  sayAgain: (l: L) => pick(l, 'माफ़ कीजिए, फिर से बोलिए?', 'Sorry, could you say that again?'),

  // Conversation fallbacks (used when the LLM's reply is missing or fails its guardrail).
  howCanIHelp: (l: L) =>
    pick(
      l,
      'मैं रोज़ सुबह आपको बताती हूँ कि मौसम के हिसाब से क्या पहनें और साथ ले जाएँ। आज का मौसम सुनाऊँ, या call का time बदलना है?',
      'Every morning I tell you what to wear and carry for the weather. Shall I tell you today\'s, or change your call time?',
    ),
  scheduleSummary: (l: L, s: { label: string | null; callTime: string; days: number[] }) =>
    pick(
      l,
      `आपकी call ${describeDays(s.days, l)} ${periodWord(s.callTime, l)} ${speakTime(s.callTime, l)} आती है${s.label ? `, ${s.label} के मौसम के साथ` : ''}। कुछ बदलना है?`,
      `I call you ${describeDays(s.days, l)} at ${speakTime(s.callTime, l)}${s.label ? ` with the weather for ${s.label}` : ''}. Want to change anything?`,
    ),
  notSetUp: (l: L) =>
    pick(l, 'आपकी daily call अभी set नहीं है। चलिए set करते हैं।', "Your daily call isn't set up yet. Let's set it up."),
  noForecastNow: (l: L) =>
    pick(l, 'माफ़ कीजिए, अभी forecast नहीं मिल पाया। थोड़ी देर में फिर पूछिए।', "Sorry, I couldn't get the forecast right now. Please ask again in a bit."),
  idleGoodbye: (l: L) =>
    pick(l, 'ठीक है, जब भी ज़रूरत हो, इसी number पे call कीजिए। Bye!', 'Okay, call this number whenever you need me. Bye!'),
};
