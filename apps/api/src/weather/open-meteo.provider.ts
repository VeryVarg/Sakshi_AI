import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fetchJsonWithRetry, type FetchRetryOptions } from '../common/http.js';
import { IST_TIME_ZONE } from '../common/time.js';
import type { Coordinates, Forecast, ForecastProvider, HourlyPoint } from './forecast.types.js';

interface OpenMeteoResponse {
  latitude: number;
  longitude: number;
  current?: {
    temperature_2m: number;
    precipitation: number;
    weather_code: number;
    is_day: number;
  };
  hourly?: {
    time: string[];
    temperature_2m: Array<number | null>;
    apparent_temperature: Array<number | null>;
    precipitation_probability: Array<number | null>;
    precipitation: Array<number | null>;
    weather_code: Array<number | null>;
  };
  daily?: {
    time: string[];
    precipitation_probability_max: Array<number | null>;
    precipitation_sum: Array<number | null>;
    temperature_2m_max: Array<number | null>;
    temperature_2m_min: Array<number | null>;
  };
}

/**
 * Open-Meteo hourly forecast (PRD §2). The free endpoint is for
 * non-commercial use; set OPEN_METEO_API_KEY to use the commercial
 * customer endpoint with the same response shape.
 */
@Injectable()
export class OpenMeteoProvider implements ForecastProvider {
  readonly name = 'open-meteo' as const;
  private readonly apiKey: string | undefined;

  constructor(config: ConfigService) {
    this.apiKey = config.get<string>('OPEN_METEO_API_KEY') || undefined;
  }

  buildUrl(coords: Coordinates): URL {
    const url = new URL(
      this.apiKey ? 'https://customer-api.open-meteo.com/v1/forecast' : 'https://api.open-meteo.com/v1/forecast',
    );
    url.searchParams.set('latitude', coords.latitude.toFixed(4));
    url.searchParams.set('longitude', coords.longitude.toFixed(4));
    url.searchParams.set(
      'hourly',
      'temperature_2m,apparent_temperature,precipitation_probability,precipitation,weather_code',
    );
    url.searchParams.set('current', 'temperature_2m,precipitation,weather_code,is_day');
    url.searchParams.set(
      'daily',
      'precipitation_probability_max,precipitation_sum,temperature_2m_max,temperature_2m_min',
    );
    url.searchParams.set('timezone', IST_TIME_ZONE);
    url.searchParams.set('forecast_days', '2');
    // Yesterday's modelled weather, used to score yesterday's advice (PRD §6 forecast accuracy).
    url.searchParams.set('past_days', '1');
    if (this.apiKey) url.searchParams.set('apikey', this.apiKey);
    return url;
  }

  async fetch(coords: Coordinates, opts: FetchRetryOptions = {}): Promise<Forecast> {
    const data = await fetchJsonWithRetry<OpenMeteoResponse>(this.buildUrl(coords), {}, { timeoutMs: 4000, retries: 2, ...opts });
    return OpenMeteoProvider.parse(data, new Date());
  }

  static parse(data: OpenMeteoResponse, fetchedAt: Date): Forecast {
    const h = data.hourly;
    if (!h?.time?.length) throw new Error('Open-Meteo response has no hourly data');

    const hourly: HourlyPoint[] = [];
    h.time.forEach((time, i) => {
      const temp = h.temperature_2m[i];
      if (temp === null || temp === undefined) return;
      hourly.push({
        time,
        temperatureC: temp,
        apparentTemperatureC: h.apparent_temperature[i] ?? temp,
        precipitationProbability: h.precipitation_probability[i] ?? null,
        precipitationMm: h.precipitation[i] ?? 0,
        weatherCode: h.weather_code[i] ?? null,
      });
    });

    const d = data.daily;
    const daily =
      d?.time.map((date, i) => ({
        date,
        rainLikely: (d.precipitation_probability_max[i] ?? 0) >= 40 || (d.precipitation_sum[i] ?? 0) >= 1,
        maxTemperatureC: d.temperature_2m_max[i] ?? null,
        minTemperatureC: d.temperature_2m_min[i] ?? null,
      })) ?? [];

    return {
      source: 'open-meteo',
      resolution: 'hourly',
      fetchedAt: fetchedAt.toISOString(),
      latitude: data.latitude,
      longitude: data.longitude,
      current: data.current
        ? {
            temperatureC: data.current.temperature_2m,
            precipitationMm: data.current.precipitation,
            weatherCode: data.current.weather_code,
            isDay: data.current.is_day === 1,
          }
        : null,
      hourly,
      daily,
    };
  }
}
