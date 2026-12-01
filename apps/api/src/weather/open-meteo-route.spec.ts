import { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { OpenMeteoProvider } from './open-meteo.provider.js';

const hourly = (rain: number) => ({
  hourly: {
    time: ['2026-12-02T08:00', '2026-12-02T09:00'],
    precipitation_probability: [10, 80],
    precipitation: [0, rain],
    weather_code: [1, 61],
    temperature_2m: [24, 23],
    apparent_temperature: [25, 24],
    wind_gusts_10m: [12, 30],
    visibility: [24000, 8000],
    uv_index: [1, 2],
  },
});

describe('Open-Meteo route weather', () => {
  it('fetches every route point in ONE request with the route fields, in IST', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify([hourly(0.2), hourly(3.4), hourly(0)]), { status: 200 }));
    const provider = new OpenMeteoProvider(new ConfigService({}));
    const pts = [
      { latitude: 12.9352, longitude: 77.6245 },
      { latitude: 12.94, longitude: 77.65 },
      { latitude: 12.959, longitude: 77.6974 },
    ];
    const result = await provider.fetchPoints(pts, { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const url = new URL(String((fetchImpl.mock.calls[0] as unknown[])[0]));
    expect(url.searchParams.get('latitude')).toBe('12.9352,12.9400,12.9590');
    expect(url.searchParams.get('longitude')).toBe('77.6245,77.6500,77.6974');
    expect(url.searchParams.get('hourly')).toBe(
      'precipitation_probability,precipitation,weather_code,temperature_2m,apparent_temperature,wind_gusts_10m,visibility,uv_index',
    );
    expect(url.searchParams.get('timezone')).toBe('Asia/Kolkata');
    expect(result).toHaveLength(3);
    expect(result[1].get('2026-12-02T09:00')).toEqual({
      precipitationProbability: 80, precipitationMm: 3.4, weatherCode: 61, temperatureC: 23,
      apparentTemperatureC: 24, windGustsKmh: 30, visibilityM: 8000, uvIndex: 2,
    });
  });

  it('a single point (object, not array) works; a count mismatch fails', async () => {
    const provider = new OpenMeteoProvider(new ConfigService({}));
    const one = vi.fn(async () => new Response(JSON.stringify(hourly(0)), { status: 200 }));
    expect(await provider.fetchPoints([{ latitude: 1, longitude: 2 }], { fetchImpl: one as unknown as typeof fetch })).toHaveLength(1);
    const short = vi.fn(async () => new Response(JSON.stringify([hourly(0)]), { status: 200 }));
    await expect(
      provider.fetchPoints([{ latitude: 1, longitude: 2 }, { latitude: 3, longitude: 4 }], { fetchImpl: short as unknown as typeof fetch }),
    ).rejects.toThrow(/1 results for 2 points/);
  });
});
