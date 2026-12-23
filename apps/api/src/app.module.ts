import { resolve } from 'node:path';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';

import { AdminController } from './admin/admin.controller.js';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { CallLog, CallLogSchema } from './calls/call-log.schema.js';
import { CallsService } from './calls/calls.service.js';
import { DispatcherService } from './calls/dispatcher.service.js';
import { AuthGuard } from './common/auth/auth.js';
import { validateEnv } from './config/env.validation.js';
import { Conversation, ConversationSchema } from './conversation/conversation.schema.js';
import { ConversationsService } from './conversation/conversations.service.js';
import { DialogService } from './conversation/dialog.service.js';
import { NluService } from './conversation/nlu.service.js';
import { VoiceController } from './conversation/voice.controller.js';
import { GeocodingModule } from './geocoding/geocoding.module.js';
import { MetricsService } from './metrics/metrics.service.js';
import { LlmModule } from './llm/llm.module.js';
import { ScriptPhraser } from './script/script-phraser.js';
import { ChainDiagnosticsService } from './diagnostics/chain-diagnostics.service.js';
import { VoicePrewarmService } from './sarvam/voice-prewarm.service.js';
import { ConnectionWarmer } from './common/connection-warmer.js';
import { CredentialRateLimitGuard, IpRateLimitGuard } from './common/rate-limit/rate-limit.guard.js';
import { RidersService } from './riders/riders.service.js';
import { ConsentRecord, ConsentRecordSchema } from './riders/schemas/consent.schema.js';
import { Rider, RiderSchema } from './riders/schemas/rider.schema.js';
import { SarvamModule } from './sarvam/sarvam.module.js';
import { Schedule, ScheduleSchema } from './schedules/schedule.schema.js';
import { MapplsRouteClient } from './route/mappls-route.client.js';
import { RouteService } from './route/route.service.js';
import { SchedulesService } from './schedules/schedules.service.js';
import { ExotelStreamGateway } from './telephony/exotel-stream.gateway.js';
import { ExotelService } from './telephony/exotel.service.js';
import { TelephonyController } from './telephony/telephony.controller.js';
import { ForecastCache, ForecastCacheSchema } from './weather/forecast-cache.schema.js';
import { ForecastService } from './weather/forecast.service.js';
import { OpenMeteoProvider } from './weather/open-meteo.provider.js';

/** Exported so the e2e test boots exactly the same wiring with mocked models. */
export const APP_CONTROLLERS = [AppController, AdminController, TelephonyController, VoiceController];
export const APP_PROVIDERS = [
  // Guard order matters: the IP cap runs before auth, the token/session cap after it.
  { provide: APP_GUARD, useClass: IpRateLimitGuard },
  { provide: APP_GUARD, useClass: AuthGuard },
  { provide: APP_GUARD, useClass: CredentialRateLimitGuard },
  AppService,
  RidersService,
  SchedulesService,
  ConversationsService,
  MapplsRouteClient,
  RouteService,
  CallsService,
  DispatcherService,
  ExotelService,
  ExotelStreamGateway,
  OpenMeteoProvider,
  ForecastService,
  NluService,
  DialogService,
  MetricsService,
  ScriptPhraser,
  ChainDiagnosticsService,
  VoicePrewarmService,
  ConnectionWarmer,
];

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      // Works whether the API is started from the repo root or from apps/api.
      envFilePath: [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')],
      validate: validateEnv,
    }),
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        uri: config.getOrThrow<string>('MONGODB_URI'),
        serverSelectionTimeoutMS: 5000,
        // Indexes back the exactly-once dispatch guarantee; build them at boot.
        autoIndex: true,
      }),
    }),
    MongooseModule.forFeature([
      { name: Rider.name, schema: RiderSchema },
      { name: ConsentRecord.name, schema: ConsentRecordSchema },
      { name: CallLog.name, schema: CallLogSchema },
      { name: ForecastCache.name, schema: ForecastCacheSchema },
      { name: Schedule.name, schema: ScheduleSchema },
      { name: Conversation.name, schema: ConversationSchema },
    ]),
    LlmModule,
    SarvamModule,
    GeocodingModule,
  ],
  controllers: APP_CONTROLLERS,
  providers: APP_PROVIDERS,
})
export class AppModule {}
