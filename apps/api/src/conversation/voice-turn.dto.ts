import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/**
 * One turn from the voice gateway (the component that streams call audio,
 * runs speech-to-text, plays Sakshi's audio, and detects "hello" and
 * silence). The gateway posts each event here and plays back `say`.
 */
export class VoiceTurnDto {
  @IsString()
  @MinLength(4)
  @MaxLength(128)
  callSid: string;

  /** Rider's number as the telephony provider reports it. */
  @IsString()
  @MaxLength(32)
  from: string;

  @IsIn(['inbound', 'outbound'])
  direction: 'inbound' | 'outbound';

  /**
   * start: call connected (outbound: after the rider said hello, with that text);
   * utterance: final transcript of a rider turn; silence: listen timeout;
   * no_hello: outbound call answered but nobody spoke (voicemail/screening);
   * hangup: call ended.
   */
  @IsIn(['start', 'utterance', 'silence', 'no_hello', 'hangup'])
  event: 'start' | 'utterance' | 'silence' | 'no_hello' | 'hangup';

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  text?: string;

  /** Exotel CustomField: our call-log id, present on outbound daily calls. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  customField?: string;
}
