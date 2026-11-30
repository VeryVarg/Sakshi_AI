import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import type { Forecast } from './forecast.types.js';

export type ForecastCacheDocument = HydratedDocument<ForecastCache>;

/**
 * Last good forecast per ~1 km grid cell. Written by the prefetch job and by
 * every successful live fetch; read as the fallback when live fetches fail.
 */
@Schema({ collection: 'forecast_cache', timestamps: true })
export class ForecastCache {
  /** "lat,lon" rounded to 2 decimals (~1.1 km). */
  @Prop({ required: true, unique: true })
  cellKey: string;

  @Prop({ type: Object, required: true })
  forecast: Forecast;

  @Prop({ required: true })
  fetchedAt: Date;
}

export const ForecastCacheSchema = SchemaFactory.createForClass(ForecastCache);
// Drop cells nobody has refreshed for 3 days.
ForecastCacheSchema.index({ fetchedAt: 1 }, { expireAfterSeconds: 3 * 86_400 });
