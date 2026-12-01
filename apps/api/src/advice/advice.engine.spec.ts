import type { Forecast, HourlyPoint } from '../weather/forecast.types.js';
import { decideAdvice, feltCondition } from './advice.engine.js';
import { composeDailyScript } from '../script/daily-script.js';

const DAY = '2026-12-01';

function forecast(overrides: Record<number, Partial<HourlyPoint>> = {}, base: Partial<HourlyPoint> = {}): Forecast {
  const hourly: HourlyPoint[] = Array.from({ length: 24 }, (_, h) => ({
    time: `${DAY}T${String(h).padStart(2, '0')}:00`,
    temperatureC: 26,
    apparentTemperatureC: 26,
    precipitationProbability: 5,
    precipitationMm: 0,
    weatherCode: 1,
    ...base,
    ...overrides[h],
  }));
  return {
    source: 'open-meteo',
    resolution: 'hourly',
    fetchedAt: `${DAY}T02:00:00Z`,
    latitude: 19.11,
    longitude: 72.86,
    current: { temperatureC: 26, precipitationMm: 0, weatherCode: 1, isDay: true },
    hourly,
    daily: [],
  };
}

describe('decideAdvice', () => {
  it('normal day: nothing to carry', () => {
    const a = decideAdvice({ forecast: forecast(), dayKey: DAY, leavingTime: '08:30' });
    expect(a.kind).toBe('clear');
    expect(a.carryRaincoat).toBe(false);
    expect(a.isNonTrivial).toBe(false);
    expect(a.temperatureC).toBe(26);
  });

  it('rain at leaving: raincoat + sandals with window', () => {
    const a = decideAdvice({
      // Open-Meteo labels rain by the END of its hour: 10:00 = 09:00-10:00.
      forecast: forecast({ 10: { precipitationMm: 1.2, precipitationProbability: 70 }, 11: { precipitationMm: 0.8 } }),
      dayKey: DAY,
      leavingTime: '08:30',
    });
    expect(a.kind).toBe('rain_ride_out');
    expect(a.rideOutRain).toMatchObject({ startHour: 9, endHour: 11, intensity: 'light' });
    expect(a.suggestSandals).toBe(true);
  });

  it('evening only: 5-9 pm default window', () => {
    const a = decideAdvice({
      forecast: forecast({ 19: { precipitationMm: 9, precipitationProbability: 90 }, 20: { precipitationMm: 4 } }),
      dayKey: DAY,
      leavingTime: '08:30',
    });
    expect(a.kind).toBe('rain_return');
    expect(a.returnRain).toMatchObject({ startHour: 18, endHour: 20, intensity: 'heavy' });
    expect(a.suggestSandals).toBe(false);
  });

  it('night departure (live case, leaving 23:10): no default 5-9 pm "return" before the rider leaves', () => {
    const f = forecast({ 18: { precipitationMm: 9, precipitationProbability: 90 } });
    const a = decideAdvice({ forecast: f, dayKey: DAY, leavingTime: '23:10' });
    expect(a.returnRain).toBeNull();
    expect(a.kind).toBe('clear');
    // An afternoon departure whose ride out runs past 5 pm: same.
    expect(decideAdvice({ forecast: f, dayKey: DAY, leavingTime: '16:00' }).returnRain).toBeNull();
  });

  it('reads rain by Open-Meteo valid time: the 09:00 value is rain from 08:00 to 09:00', () => {
    // Leaving 10:30: ride out 10:00-12:30. Rain labelled 10:00 fell 09:00-10:00, before the window.
    expect(decideAdvice({ forecast: forecast({ 10: { precipitationMm: 3, precipitationProbability: 90 } }), dayKey: DAY, leavingTime: '10:30' }).kind).toBe('clear');
    // Labelled 11:00 = 10:00-11:00: inside the ride out, spoken as "10 से 11".
    const a = decideAdvice({ forecast: forecast({ 11: { precipitationMm: 3, precipitationProbability: 90 } }), dayKey: DAY, leavingTime: '10:30' });
    expect(a.rideOutRain).toMatchObject({ startHour: 10, endHour: 11 });
  });

  it('afternoon departure with no return window: no jacket from the 00:00 temperature (review round 3)', () => {
    const a = decideAdvice({ forecast: forecast({ 0: { apparentTemperatureC: 8 } }, { apparentTemperatureC: 24 }), dayKey: DAY, leavingTime: '16:00' });
    expect(a.wearJacket).toBe('none');
    expect(a.isNonTrivial).toBe(false);
  });

  it('rain from 23:00 to 24:00 (labelled next day 00:00) is seen; today\'s 00:00 label (yesterday 23-24) is not', () => {
    const f = forecast({ 0: { precipitationMm: 9, precipitationProbability: 95 } });
    f.hourly.push({ ...f.hourly[1], time: '2026-12-02T00:00', precipitationMm: 6, precipitationProbability: 90 });
    const night = decideAdvice({ forecast: f, dayKey: DAY, leavingTime: '08:30', returnTime: '23:00' });
    expect(night.returnRain).toMatchObject({ startHour: 23, endHour: 24 });
    // A 00:15 departure must not read yesterday's 23-24 rain ("between 12 and 12").
    const early = decideAdvice({ forecast: f, dayKey: DAY, leavingTime: '00:15' });
    expect(early.rideOutRain).toBeNull();
  });

  it('uses a volunteered return time instead of the default window', () => {
    const f = forecast({ 16: { precipitationProbability: 80, precipitationMm: 3 } });
    expect(decideAdvice({ forecast: f, dayKey: DAY, leavingTime: '08:30' }).kind).toBe('clear');
    const a = decideAdvice({ forecast: f, dayKey: DAY, leavingTime: '08:30', returnTime: '16:00' });
    expect(a.kind).toBe('rain_return');
    expect(a.usesRiderReturnTime).toBe(true);
  });

  it('ignores low-probability trace rain (lean cautious, not noisy)', () => {
    const a = decideAdvice({
      forecast: forecast({ 9: { precipitationMm: 0.1, precipitationProbability: 20 } }),
      dayKey: DAY,
      leavingTime: '08:30',
    });
    expect(a.kind).toBe('clear');
  });

  it('warns on probability alone at the threshold', () => {
    const a = decideAdvice({
      forecast: forecast({ 9: { precipitationProbability: 40 } }),
      dayKey: DAY,
      leavingTime: '08:30',
    });
    expect(a.kind).toBe('rain_ride_out');
  });

  it('cold morning: jacket', () => {
    const a = decideAdvice({ forecast: forecast({}, { apparentTemperatureC: 9 }), dayKey: DAY, leavingTime: '07:30' });
    expect(a.wearJacket).toBe('warm_jacket');
    expect(a.isNonTrivial).toBe(true);
  });

  it('daily-only data gives a day-level warning', () => {
    const f: Forecast = {
      ...forecast(),
      resolution: 'daily',
      hourly: [],
      daily: [{ date: DAY, rainLikely: true, maxTemperatureC: 30, minTemperatureC: 22 }],
    };
    expect(decideAdvice({ forecast: f, dayKey: DAY, leavingTime: '08:30' }).kind).toBe('rain_day_unknown_time');
  });

  it('no data for the day', () => {
    const f: Forecast = { ...forecast(), hourly: [], daily: [] };
    expect(decideAdvice({ forecast: f, dayKey: DAY, leavingTime: '08:30' }).kind).toBe('no_data');
  });
});

describe('feltCondition', () => {
  it('maps current conditions to a felt word', () => {
    const f = forecast();
    expect(feltCondition(f)).toBe('dhoop');
    expect(feltCondition({ ...f, current: { ...f.current!, precipitationMm: 0.5 } })).toBe('baarish');
    expect(feltCondition({ ...f, current: { ...f.current!, temperatureC: 36 } })).toBe('garmi');
  });
});

describe('composeDailyScript', () => {
  const clear = decideAdvice({ forecast: forecast(), dayKey: DAY, leavingTime: '08:30' });

  it('normal day matches the PRD line and stays short', () => {
    const s = composeDailyScript({
      advice: clear,
      language: 'hinglish',
      answeredCallCount: 0,
      apologizeForMissedCall: false,
      askFeedback: false,
    });
    expect(s.opening).toBe('Hi, मैं साक्षी बोल रही हूँ।');
    expect(s.body).toBe('आज कुछ लेने की ज़रूरत नहीं। 26 degree, बारिश नहीं। आराम से निकलिए।');
    expect(s.closing).toBe('शुभ यात्रा!');
    // ~2.5 words/s spoken Hinglish => under 15 s.
    expect(s.fullText.split(' ').length).toBeLessThanOrEqual(30);
  });

  it('drops the intro after 4 answered calls', () => {
    const s = composeDailyScript({
      advice: clear,
      language: 'hinglish',
      answeredCallCount: 4,
      apologizeForMissedCall: false,
      askFeedback: false,
    });
    expect(s.opening).toBe('Hi.');
  });

  it('rain at leaving reads the window', () => {
    const a = decideAdvice({
      forecast: forecast({ 10: { precipitationMm: 1 }, 11: { precipitationMm: 1 } }),
      dayKey: DAY,
      leavingTime: '08:30',
    });
    const s = composeDailyScript({
      advice: a,
      language: 'hinglish',
      answeredCallCount: 5,
      apologizeForMissedCall: 'yesterday',
      askFeedback: true,
    });
    expect(s.body).toBe(
      'आज raincoat ले लीजिए। सुबह 9 से 11 के बीच हल्की बारिश हो सकती है। जूते भीग सकते हैं, चप्पल बेहतर रहेगी।',
    );
    expect(s.opening).toContain('कल call नहीं कर पाई');
    expect(s.feedbackQuestion).toBe('कल forecast में बारिश थी। भीगे तो नहीं?');
  });

  it('evening-only line', () => {
    const a = decideAdvice({
      forecast: forecast({ 19: { precipitationMm: 9 }, 20: { precipitationMm: 9 } }),
      dayKey: DAY,
      leavingTime: '08:30',
    });
    const s = composeDailyScript({
      advice: a,
      language: 'hinglish',
      answeredCallCount: 5,
      apologizeForMissedCall: false,
      askFeedback: false,
    });
    expect(s.body).toBe('आज raincoat साथ रखिए। शाम 6 से 8 के बीच तेज़ बारिश हो सकती है। जाते वक़्त मौसम ठीक रहेगा।');
  });

  it('refuses to phrase a no-data day', () => {
    const f: Forecast = { ...forecast(), hourly: [], daily: [] };
    const a = decideAdvice({ forecast: f, dayKey: DAY, leavingTime: '08:30' });
    expect(() =>
      composeDailyScript({ advice: a, language: 'hinglish', answeredCallCount: 0, apologizeForMissedCall: false, askFeedback: false }),
    ).toThrow();
  });
});
