/** Devanagari (and mixed-script) rider input is understood like romanised Hinglish. */
import { isStopRequest, parseActiveDays, parseTimeOfDay, parseYesNo, quickPlaceGuess } from './hinglish.js';

describe('Devanagari input', () => {
  it.each([
    ['हाँ जी', 'yes'],
    ['बिल्कुल', 'yes'],
    ['ठीक है', 'yes'],
    ['नहीं', 'no'],
    ['हाँ ना, बोलो', 'yes'],
    ['सोचकर बताता हूँ', 'unsure'],
    ['देखते हैं', 'unsure'],
  ])('yes/no: %s -> %s', (t, want) => expect(parseYesNo(t)).toBe(want));

  it.each([
    ['साढ़े आठ बजे', '08:30'],
    ['पौने नौ बजे', '08:45'],
    ['९ बजे', '09:00'],
    ['सुबह 8:30', '08:30'],
    ['शाम 6 बजे', '18:00'],
  ])('time: %s -> %s', (t, want) => expect(parseTimeOfDay(t)?.hhmm).toBe(want));

  it.each<[string, number[]]>([
    ['रविवार को नहीं', [1, 2, 3, 4, 5, 6]],
    ['सिर्फ़ सोमवार से शुक्रवार', [1, 2, 3, 4, 5]],
    ['रोज़', [0, 1, 2, 3, 4, 5, 6]],
  ])('days: %s', (t, want) => expect(parseActiveDays(t)).toEqual(want));

  it('place guess strips Devanagari filler words', () => {
    expect(quickPlaceGuess('मैं अंधेरी ईस्ट में रहता हूँ।')).toBe('अंधेरी ईस्ट');
    expect(quickPlaceGuess('मैं Andheri East में रहता हूँ')).toBe('Andheri East');
  });

  it.each(['call बंद करो', 'कॉल बंद कर दीजिए', 'मुझे कॉल मत करो'])('stop: %s', (t) => expect(isStopRequest(t)).toBe(true));
  it('a scoped day-skip in Devanagari is not a stop', () => expect(isStopRequest('रविवार को call मत करना')).toBe(false));
});
