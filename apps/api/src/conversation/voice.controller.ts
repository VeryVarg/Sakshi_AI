import { BadRequestException, Body, Controller, HttpCode, Post, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Auth } from '../common/auth/auth.js';
import { SarvamService } from '../sarvam/sarvam.service.js';
import { DialogService } from './dialog.service.js';
import { VoiceTurnDto } from './voice-turn.dto.js';

class SpeakDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  text: string;

  @IsOptional()
  @IsIn(['hinglish', 'english'])
  language?: 'hinglish' | 'english';
}

/**
 * Called by the voice gateway once per call event. The response tells the
 * gateway what Sakshi says next and whether to keep listening. `speak` and
 * `transcribe` give the gateway Sakshi's configured voice and speech-to-text
 * settings, with server-side caching of every line.
 */
@Controller('voice')
@Auth('voice')
export class VoiceController {
  constructor(
    private readonly dialog: DialogService,
    private readonly sarvam: SarvamService,
  ) {}

  @Post('turn')
  @HttpCode(200)
  turn(@Body() dto: VoiceTurnDto) {
    return this.dialog.turn(dto);
  }

  /** Sakshi's voice for a line (8 kHz WAV). Fixed lines are pre-rendered at boot. */
  @Post('speak')
  @HttpCode(200)
  async speak(@Body() dto: SpeakDto) {
    const audio = await this.sarvam.synthesize(dto.text, dto.language ?? 'hinglish');
    return new StreamableFile(audio, { type: 'audio/wav' });
  }

  /** Romanised Hinglish transcript of one rider turn (multipart field "file"). */
  @Post('transcribe')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  async transcribe(@UploadedFile() file?: { buffer: Buffer; mimetype: string }) {
    if (!file?.buffer?.length) throw new BadRequestException('Audio file is required (multipart field "file")');
    return this.sarvam.transcribe(file.buffer, file.mimetype || 'audio/wav');
  }
}
