import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { Auth } from '../common/auth/auth.js';
import { CallsService } from '../calls/calls.service.js';
import { DispatcherService } from '../calls/dispatcher.service.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { ChainDiagnosticsService } from '../diagnostics/chain-diagnostics.service.js';
import { RidersService } from '../riders/riders.service.js';
import { SchedulesService } from '../schedules/schedules.service.js';
import { ConversationsService } from '../conversation/conversations.service.js';
import { ROUTE_CONFIG } from '../route/route.config.js';

class ListRidersQuery {
  @IsOptional()
  @IsIn(['onboarding', 'active', 'paused', 'stopped'])
  status?: string;
}

class ListCallsQuery {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  dayKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(24)
  riderId?: string;

  @IsOptional()
  @IsIn(['daily', 'inbound'])
  purpose?: string;

  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  unreviewed?: boolean;
}

class ListSchedulesQuery {
  @IsOptional()
  @IsIn(['pending_consent', 'active', 'paused', 'stopped'])
  status?: string;
}

class ListConversationsQuery {
  @IsOptional()
  @IsString()
  @MaxLength(24)
  riderId?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  dayKey?: string;
}

/** Fake weather at one route point (dry run only), e.g. { point: 3, precipitationMm: 8 }. */
class WeatherOverrideDto {
  /** Route point index, as listed by the dry run (at most ROUTE_CONFIG.maxPoints). */
  @IsInt()
  @Min(0)
  @Max(ROUTE_CONFIG.maxPoints - 1)
  point: number;

  @IsOptional() @IsNumber() @Min(0) @Max(100) precipitationProbability?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(500) precipitationMm?: number;
  @IsOptional() @IsInt() @Min(0) @Max(99) weatherCode?: number;
  @IsOptional() @IsNumber() @Min(-30) @Max(60) temperatureC?: number;
  @IsOptional() @IsNumber() @Min(-40) @Max(70) apparentTemperatureC?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(300) windGustsKmh?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100_000) visibilityM?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(20) uvIndex?: number;
}

class RouteDryRunDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => WeatherOverrideDto)
  overrides?: WeatherOverrideDto[];

  /** Recompute and STORE the rider's route first (calls Mappls; a failure never replaces a working route). */
  @IsOptional()
  @IsBoolean()
  refixRoute?: boolean;
}

class ReviewDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
}

class ChainCheckDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  utterance?: string;

  @IsOptional()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  leavingTime?: string;

  @IsOptional()
  @IsIn(['hinglish', 'english'])
  language?: 'hinglish' | 'english';

  @IsOptional()
  @IsBoolean()
  includeAudio?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  cityHint?: string;
}

class StatusDto {
  @IsIn(['paused', 'stopped'])
  status: 'paused' | 'stopped';

  /** Who is making the change, for the consent ledger. */
  @IsString()
  @MaxLength(100)
  actor: string;
}

/**
 * Ops endpoints for the 30-rider pilot: manual review of every call (PRD §6
 * G3), rider state, and the metrics that decide the kill bar. No rider-facing
 * screens (PRD §6 non-goal).
 */
@Controller('admin')
@Auth('admin')
export class AdminController {
  constructor(
    private readonly riders: RidersService,
    private readonly calls: CallsService,
    private readonly metrics: MetricsService,
    private readonly dispatcher: DispatcherService,
    private readonly chain: ChainDiagnosticsService,
    private readonly schedules: SchedulesService,
    private readonly conversations: ConversationsService,
  ) {}

  @Get('riders')
  listRiders(@Query() q: ListRidersQuery) {
    return this.riders.list({ status: q.status });
  }

  @Get('riders/:id')
  async getRider(@Param('id') id: string) {
    const rider = await this.riders.getById(id);
    const [consent, schedule, conversations] = await Promise.all([
      this.riders.consentHistory(id),
      this.schedules.findByRider(rider._id),
      this.conversations.list({ riderId: id }),
    ]);
    return { rider, consent, schedule, conversations };
  }

  /** Pause or stop only; resuming needs the rider's own fresh consent on a call. */
  @Post('riders/:id/status')
  @HttpCode(204)
  async setStatus(@Param('id') id: string, @Body() body: StatusDto) {
    await this.riders.adminSetStatus(id, body.status, body.actor);
  }

  @Post('riders/:id/clear-flags')
  @HttpCode(204)
  async clearFlags(@Param('id') id: string) {
    await this.riders.getById(id);
    await this.riders.clearFlags(id);
  }

  /**
   * Places today's daily call now (rings the rider). For testing and for a
   * retry after our own failure; refuses if today's call already rang.
   */
  @Post('riders/:id/call-now')
  @HttpCode(200)
  async callNow(@Param('id') id: string) {
    return this.calls.callNow(await this.riders.getById(id));
  }

  /**
   * Dry run of today's call with route weather: route points and offsets,
   * the weather used at each, flagged points, segments and the exact script.
   * Never dials and writes no call log. `overrides` fake weather at points.
   */
  @Post('riders/:id/route-dry-run')
  @HttpCode(200)
  async routeDryRun(@Param('id') id: string, @Body() body: RouteDryRunDto) {
    return this.calls.dryRun(await this.riders.getById(id), { overrides: body.overrides, refixRoute: body.refixRoute });
  }

  /** Today's forecast, advice and script for this rider. Never dials. */
  @Get('riders/:id/preview-daily')
  async previewDaily(@Param('id') id: string) {
    return this.calls.previewDaily(await this.riders.getById(id));
  }

  /** Outbound-call schedules, soonest nextCallAt first. */
  @Get('schedules')
  listSchedules(@Query() q: ListSchedulesQuery) {
    return this.schedules.list({ status: q.status });
  }

  @Get('conversations')
  listConversations(@Query() q: ListConversationsQuery) {
    return this.conversations.list(q);
  }

  @Get('calls/:id/conversation')
  getConversation(@Param('id') id: string) {
    return this.conversations.findByCallLog(id);
  }

  @Get('calls')
  listCalls(@Query() q: ListCallsQuery) {
    return this.calls.list(q);
  }

  @Get('calls/:id')
  getCall(@Param('id') id: string) {
    return this.calls.get(id);
  }

  @Patch('calls/:id/review')
  @HttpCode(204)
  async review(@Param('id') id: string, @Body() body: ReviewDto) {
    await this.calls.markReviewed(id, body.note ?? null);
  }

  @Get('metrics')
  getMetrics() {
    return this.metrics.current();
  }

  /**
   * End-to-end check of the live chain against real providers: rider voice →
   * STT → understanding → MapmyIndia → Open-Meteo → decision → phrasing → TTS.
   * Writes nothing and places no call.
   */
  @Post('diagnostics/chain')
  @HttpCode(200)
  chainCheck(@Body() body: ChainCheckDto) {
    return this.chain.run(body);
  }

  /** Runs one dispatcher tick now (idempotent: never double-dials). */
  @Post('dispatch/run')
  @HttpCode(200)
  runDispatch() {
    return this.dispatcher.tick();
  }
}
