import { Module } from '@nestjs/common';
import { GeocodingService } from './geocoding.service.js';
import { MapplsAuth } from './mappls-auth.js';

@Module({
  providers: [GeocodingService, MapplsAuth],
  exports: [GeocodingService, MapplsAuth],
})
export class GeocodingModule {}
