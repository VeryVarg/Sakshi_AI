export interface HourlyPoint {
  /** IST wall-clock hour, "YYYY-MM-DDTHH:00". */
  time: string;
  temperatureC: number;
  apparentTemperatureC: number;
  /** 0-100, null when the provider has no probability for the hour. */
  precipitationProbability: number | null;
  /** Precipitation in mm for the hour. */
  precipitationMm: number;
  weatherCode: number | null;
}

export interface CurrentConditions {
  temperatureC: number;
  precipitationMm: number;
  weatherCode: number | null;
  isDay: boolean;
}

export interface DailySummary {
  date: string;
  rainLikely: boolean;
  maxTemperatureC: number | null;
  minTemperatureC: number | null;
}

export type ForecastSource = 'open-meteo' | 'cache' | 'secondary';

export interface Forecast {
  source: ForecastSource;
  /** 'hourly' allows time windows; 'daily' only supports a day-level warning. */
  resolution: 'hourly' | 'daily';
  fetchedAt: string;
  latitude: number;
  longitude: number;
  current: CurrentConditions | null;
  hourly: HourlyPoint[];
  daily: DailySummary[];
}

export interface Coordinates {
  latitude: number;
  longitude: number;
}

export interface ForecastProvider {
  readonly name: ForecastSource;
  fetch(coords: Coordinates): Promise<Forecast>;
}
