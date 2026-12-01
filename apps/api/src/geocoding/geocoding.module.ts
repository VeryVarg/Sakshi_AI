import { Module } from '@nestjs/common';
import { GeocodingService } from './geocoding.service.js';
import { MapplsAuth } from './mappls-auth.js';
import { OrsClient } from './ors.client.js';

@Module({
  providers: [GeocodingService, MapplsAuth, OrsClient],
  exports: [GeocodingService, MapplsAuth, OrsClient],
})
export class GeocodingModule {}
