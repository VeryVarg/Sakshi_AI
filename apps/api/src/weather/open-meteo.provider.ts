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

/** Hourly fields read for every route point (v1 route weather). */
export const ROUTE_HOURLY_FIELDS = [
  'precipitation_probability',
  'precipitation',
  'weather_code',
  'temperature_2m',
  'apparent_temperature',
  'wind_gusts_10m',
  'visibility',
  'uv_index',
] as const;

interface RouteHourlyResponse {
  hourly?: { time: string[] } & Partial<Record<(typeof ROUTE_HOURLY_FIELDS)[number], Array<number | null>>>;
}

/** One hour of route weather at one point (wind in km/h, visibility in m). */
export interface RouteHourWeather {
  precipitationProbability: number | null;
  precipitationMm: number | null;
  weatherCode: number | null;
  temperatureC: number | null;
  apparentTemperatureC: number | null;
  windGustsKmh: number | null;
  visibilityM: number | null;
  uvIndex: number | null;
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

  /**
   * Hourly route weather for many points in ONE request (Open-Meteo accepts
   * comma-separated coordinates and returns one result per point, in order).
   * Two forecast days cover a ride that crosses midnight.
   */
  async fetchPoints(points: Coordinates[], opts: FetchRetryOptions = {}): Promise<Array<Map<string, RouteHourWeather>>> {
    if (!points.length) return [];
    const url = new URL(this.apiKey ? 'https://customer-api.open-meteo.com/v1/forecast' : 'https://api.open-meteo.com/v1/forecast');
    url.searchParams.set('latitude', points.map((p) => p.latitude.toFixed(4)).join(','));
    url.searchParams.set('longitude', points.map((p) => p.longitude.toFixed(4)).join(','));
    url.searchParams.set('hourly', ROUTE_HOURLY_FIELDS.join(','));
    url.searchParams.set('timezone', IST_TIME_ZONE);
    url.searchParams.set('forecast_days', '2');
    if (this.apiKey) url.searchParams.set('apikey', this.apiKey);
    const data = await fetchJsonWithRetry<RouteHourlyResponse | RouteHourlyResponse[]>(url, {}, { timeoutMs: 5000, retries: 2, ...opts });
    const list = Array.isArray(data) ? data : [data];
    if (list.length !== points.length) throw new Error(`Open-Meteo returned ${list.length} results for ${points.length} points`);
    return list.map((d) => OpenMeteoProvider.parseRouteHourly(d));
  }

  static parseRouteHourly(d: RouteHourlyResponse): Map<string, RouteHourWeather> {
    const h = d.hourly;
    if (!h?.time?.length) throw new Error('Open-Meteo response has no hourly data');
    const at = (arr: Array<number | null> | undefined, i: number) => (arr?.[i] ?? null);
    return new Map(
      h.time.map((time, i) => [
        time,
        {
          precipitationProbability: at(h.precipitation_probability, i),
          precipitationMm: at(h.precipitation, i),
          weatherCode: at(h.weather_code, i),
          temperatureC: at(h.temperature_2m, i),
          apparentTemperatureC: at(h.apparent_temperature, i),
          windGustsKmh: at(h.wind_gusts_10m, i),
          visibilityM: at(h.visibility, i),
          uvIndex: at(h.uv_index, i),
        },
      ]),
    );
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
