import { secretsMatch } from './auth/auth.js';
import { fetchWithRetry, UpstreamError } from './http.js';
import { maskPhone, normalizeIndianMobile } from './phone.js';
import { addMinutes, istInstant, istNow, shiftDayKey, toMinuteOfDay } from './time.js';
import { validateEnv } from '../config/env.validation.js';
import { ExotelService } from '../telephony/exotel.service.js';
import { OpenMeteoProvider } from '../weather/open-meteo.provider.js';
import { nextCallOffset } from '../conversation/dialog.engine.js';
import { speakNextCall, speakTime } from '../script/lines.js';

describe('time (IST)', () => {
  it('derives the IST day and minute from UTC', () => {
    // 2026-11-30 20:00 UTC = 2026-12-01 01:30 IST (Tuesday).
    expect(istNow(new Date('2026-11-30T20:00:00Z'))).toEqual({ dayKey: '2026-12-01', weekday: 2, minuteOfDay: 90 });
  });
  it('round-trips wall clock to instant', () => {
    expect(istInstant('2026-12-01', '08:00').toISOString()).toBe('2026-12-01T02:30:00.000Z');
  });
  it('wraps minutes and days', () => {
    expect(addMinutes('00:15', -30)).toBe('23:45');
    expect(shiftDayKey('2026-12-31', 1)).toBe('2027-01-01');
    expect(() => toMinuteOfDay('8:30')).toThrow();
  });
});

describe('phone', () => {
  it.each([
    ['09876543210', '+919876543210'],
    ['9876543210', '+919876543210'],
    ['+91 98765 43210', '+919876543210'],
    ['919876543210', '+919876543210'],
    ['5876543210', null],
    ['+15551234567', null],
  ])('%s -> %s', (raw, expected) => expect(normalizeIndianMobile(raw)).toBe(expected));
  it('masks for logs', () => expect(maskPhone('+919876543210')).toBe('+91XXXXXX3210'));
});

describe('secretsMatch', () => {
  it('compares in constant time and rejects empties', () => {
    expect(secretsMatch('abc', 'abc')).toBe(true);
    expect(secretsMatch('abc', 'abd')).toBe(false);
    expect(secretsMatch('ab', 'abc')).toBe(false);
    expect(secretsMatch(undefined, 'abc')).toBe(false);
    expect(secretsMatch('', '')).toBe(false);
  });
});

describe('fetchWithRetry', () => {
  const ok = () => new Response('{"a":1}', { status: 200 });
  const noSleep = async () => {};

  it('retries 5xx then succeeds', async () => {
    let n = 0;
    const fetchImpl = (async () => (++n < 3 ? new Response('busy', { status: 503 }) : ok())) as typeof fetch;
    const res = await fetchWithRetry('https://x', {}, { fetchImpl, sleep: noSleep, retries: 2 });
    expect(res.status).toBe(200);
    expect(n).toBe(3);
  });

  it('does not retry 4xx and keeps the body out of the message', async () => {
    let n = 0;
    const fetchImpl = (async () => (n++, new Response('secret upstream detail', { status: 400 }))) as typeof fetch;
    const err = await fetchWithRetry('https://x', {}, { fetchImpl, sleep: noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err.message).not.toContain('secret');
    expect(err.bodySnippet).toContain('secret');
    expect(n).toBe(1);
  });

  it('retries network errors and gives up', async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n++;
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await expect(fetchWithRetry('https://x', {}, { fetchImpl, sleep: noSleep, retries: 2 })).rejects.toBeInstanceOf(UpstreamError);
    expect(n).toBe(3);
  });
});

describe('OpenMeteoProvider.parse', () => {
  it('maps hourly, current and daily blocks', () => {
    const f = OpenMeteoProvider.parse(
      {
        latitude: 19.1,
        longitude: 72.9,
        current: { temperature_2m: 28, precipitation: 0, weather_code: 1, is_day: 1 },
        hourly: {
          time: ['2026-12-01T08:00', '2026-12-01T09:00'],
          temperature_2m: [26, null],
          apparent_temperature: [27, 28],
          precipitation_probability: [10, 80],
          precipitation: [0, 2],
          weather_code: [1, 61],
        },
        daily: {
          time: ['2026-12-01'],
          precipitation_probability_max: [80],
          precipitation_sum: [4],
          temperature_2m_max: [31],
          temperature_2m_min: [22],
        },
      },
      new Date('2026-12-01T00:00:00Z'),
    );
    expect(f.hourly).toHaveLength(1); // null temperature hour dropped
    expect(f.hourly[0]).toMatchObject({ time: '2026-12-01T08:00', apparentTemperatureC: 27, precipitationProbability: 10 });
    expect(f.current).toEqual({ temperatureC: 28, precipitationMm: 0, weatherCode: 1, isDay: true });
    expect(f.daily[0].rainLikely).toBe(true);
  });

  it('rejects a response without hourly data', () => {
    expect(() => OpenMeteoProvider.parse({ latitude: 0, longitude: 0 }, new Date())).toThrow();
  });
});

describe('ExotelService.talkSeconds', () => {
  it('reads either payload shape', () => {
    expect(ExotelService.talkSeconds({ ConversationDuration: '22' })).toBe(22);
    expect(ExotelService.talkSeconds({ Legs: [{ OnCallDuration: 9 }] })).toBe(9);
    expect(ExotelService.talkSeconds({})).toBeNull();
  });

  it('takes the largest duration: a single-leg call reports conversation 0 but the leg was on the call (1 Dec test call)', () => {
    expect(ExotelService.talkSeconds({ ConversationDuration: 0, Legs: [{ OnCallDuration: 32 }] })).toBe(32);
    expect(ExotelService.talkSeconds({ ConversationDuration: '21', Legs: [{ Leg: { OnCallDuration: 32 } }, { Leg: { OnCallDuration: 21 } }] })).toBe(32);
    expect(ExotelService.talkSeconds({ ConversationDuration: '0' })).toBe(0);
  });
});

describe('validateEnv', () => {
  const good = {
    MONGODB_URI: 'm', SARVAM_API_KEY: 's', EXOTEL_ACCOUNT_SID: 'e', EXOTEL_API_KEY: 'e', EXOTEL_API_TOKEN: 'e',
    EXOTEL_CALLER_ID: 'e', EXOTEL_APP_ID: 'e', PUBLIC_BASE_URL: 'https://x',
    ADMIN_API_KEY: 'a'.repeat(32), VOICE_GATEWAY_KEY: 'v'.repeat(32), EXOTEL_WEBHOOK_TOKEN: 'w'.repeat(32),
  };
  it('accepts a complete config', () => expect(() => validateEnv(good)).not.toThrow());
  it('lists every problem at once', () => {
    expect(() => validateEnv({ ...good, MONGODB_URI: '', ADMIN_API_KEY: 'short', DISPATCH_ENABLED: 'yes' })).toThrow(
      /MONGODB_URI is required[\s\S]*ADMIN_API_KEY[\s\S]*DISPATCH_ENABLED/,
    );
  });
  it('rejects reused secrets and http in production', () => {
    expect(() => validateEnv({ ...good, VOICE_GATEWAY_KEY: good.ADMIN_API_KEY })).toThrow(/must all differ/);
    expect(() => validateEnv({ ...good, NODE_ENV: 'production', PUBLIC_BASE_URL: 'http://x' })).toThrow(/https/);
  });
  it('accepts a dedicated URL-safe stream password or a disabled stream', () => {
    expect(() => validateEnv({ ...good, EXOTEL_STREAM_PASSWORD: '' })).not.toThrow();
    expect(() => validateEnv({ ...good, EXOTEL_STREAM_PASSWORD: 's'.repeat(32) })).not.toThrow();
  });
  it('rejects a weak, URL-unsafe or reused stream password', () => {
    expect(() => validateEnv({ ...good, EXOTEL_STREAM_PASSWORD: 'short' })).toThrow(/EXOTEL_STREAM_PASSWORD/);
    expect(() => validateEnv({ ...good, EXOTEL_STREAM_PASSWORD: `${'s'.repeat(32)}@` })).toThrow(/URL-safe/);
    expect(() => validateEnv({ ...good, EXOTEL_STREAM_PASSWORD: good.EXOTEL_WEBHOOK_TOKEN })).toThrow(/must differ/);
  });
});

describe('spoken times', () => {
  it.each([
    ['08:00', 'आठ बजे'],
    ['08:30', 'साढ़े आठ बजे'],
    ['08:15', 'सवा आठ बजे'],
    ['08:45', 'पौने नौ बजे'],
    ['01:30', 'डेढ़ बजे'],
    ['02:30', 'ढाई बजे'],
    ['12:45', 'पौने एक बजे'],
    ['08:20', '8 बजकर 20 मिनट'],
  ])('%s -> %s', (t, expected) => expect(speakTime(t, 'hinglish')).toBe(expected));

  it('English', () => {
    expect(speakTime('07:00', 'english')).toBe('7 a.m.');
    expect(speakTime('18:30', 'english')).toBe('6:30 p.m.');
  });

  it('names the next call day correctly', () => {
    // Saturday 2026-12-05 21:00 IST; rider has weekdays only → Monday.
    const now = new Date('2026-12-05T15:30:00Z');
    const next = nextCallOffset([1, 2, 3, 4, 5], '08:00', now);
    expect(next).toEqual({ daysAhead: 2, weekday: 1 });
    expect(speakNextCall(next.daysAhead, next.weekday, '08:00', 'hinglish')).toBe('Monday को सुबह आठ बजे');
    // Same morning, before call time → today.
    expect(nextCallOffset([6], '08:00', new Date('2026-12-05T01:00:00Z'))).toEqual({ daysAhead: 0, weekday: 6 });
  });
});
