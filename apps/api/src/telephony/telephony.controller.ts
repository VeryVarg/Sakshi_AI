import { Body, Controller, Get, Header, HttpCode, NotFoundException, Param, Post, Query, StreamableFile } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Auth } from '../common/auth/auth.js';
import { CallsService } from '../calls/calls.service.js';
import { SarvamService } from '../sarvam/sarvam.service.js';
import type { DailyScript } from '../script/daily-script.js';
import type { ExotelStatusPayload } from './exotel.service.js';
import { EXOTEL_STREAM_PATH, EXOTEL_STREAM_USERNAME } from './exotel-stream.protocol.js';

/**
 * Exotel-facing endpoints. Exotel cannot send auth headers, so each URL
 * configured in Exotel carries ?token=EXOTEL_WEBHOOK_TOKEN (over https).
 */
@Controller('telephony')
@Auth('exotel')
export class TelephonyController {
  constructor(
    private readonly calls: CallsService,
    private readonly tts: SarvamService,
    private readonly config: ConfigService,
  ) {}

  /** Terminal status callback requested on every outbound call. */
  @Post('exotel/status')
  @HttpCode(200)
  async status(@Body() payload: ExotelStatusPayload) {
    await this.calls.handleProviderStatus(payload ?? {});
    return { ok: true };
  }

  @Get('exotel/voicebot')
  @Header('Cache-Control', 'no-store')
  voicebot(@Query('CallSid') callSid?: string, @Query('Direction') direction?: string) {
    const password = this.config.get<string>('EXOTEL_STREAM_PASSWORD')?.trim();
    if (!password || this.config.get('EXOTEL_STREAM_MODE') !== 'dialog') throw new NotFoundException();
    const url = new URL(EXOTEL_STREAM_PATH, this.config.getOrThrow<string>('PUBLIC_BASE_URL'));
    url.protocol = 'wss:';
    url.username = EXOTEL_STREAM_USERNAME;
    url.password = password;
    if (typeof callSid === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(callSid)) url.searchParams.set('callSid', callSid);
    if (direction === 'incoming') url.searchParams.set('direction', 'inbound');
    // Calls placed through the Calls/connect API (daily calls) report outbound-api.
    if (direction === 'outbound-dial' || direction === 'outbound-api') url.searchParams.set('direction', 'outbound');
    return { url: url.href };
  }

  /**
   * Plain-text script for an Exotel Greeting applet with a dynamic URL.
   * This is the simple path for daily calls without the streaming voice
   * gateway: it plays the forecast but cannot wait for "hello" or listen.
   */
  @Get('exotel/greeting')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async greeting(@Query('CustomField') customField?: string, @Query('CallSid') callSid?: string) {
    const log = (customField ? await this.calls.findById(customField) : null) ?? (callSid ? await this.calls.findByProviderSid(callSid) : null);
    const script = log?.script as DailyScript | null | undefined;
    if (!log || !script) throw new NotFoundException();
    await this.calls.markAnswered(log.id);
    return script.fullText;
  }

  /** Pre-rendered Sakshi audio (WAV) for a call's full script, for an audio-URL greeting. */
  @Get('audio/:callLogId')
  @Header('Cache-Control', 'no-store')
  async audio(@Param('callLogId') callLogId: string) {
    const log = await this.calls.findById(callLogId.replace(/\.wav$/, ''));
    const script = log?.script as DailyScript | null | undefined;
    if (!log || !script) throw new NotFoundException();
    const audio = await this.tts.synthesize(script.fullText, log.language);
    return new StreamableFile(audio, { type: 'audio/wav' });
  }
}
