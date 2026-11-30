export const EXOTEL_STREAM_PATH = '/telephony/exotel/stream';
export const EXOTEL_STREAM_USERNAME = 'sakshi-exotel';
export const EXOTEL_SAMPLE_RATE = 8000;
export const EXOTEL_PLAYBACK_CHUNK_BYTES = 3200;
const MAX_PCM_BYTES = 100_000;
const MAX_BASE64_CHARS = Math.ceil(MAX_PCM_BYTES / 3) * 4;
export const MAX_MESSAGE_BYTES = MAX_BASE64_CHARS + 4096;

export type ExotelStreamStart = {
  event: 'start';
  streamSid: string;
  callSid: string;
  accountSid: string;
  from?: string;
};

type ExotelStreamEvent =
  | { event: 'connected' }
  | ExotelStreamStart
  | { event: 'media'; streamSid: string; audio: Buffer }
  | { event: 'mark'; streamSid: string; name?: string }
  | { event: 'stop' | 'dtmf'; streamSid: string };

const PCM_ENCODINGS = new Set<unknown>(['audio/x-raw', 'raw', 'slin', 'base64']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSid(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(value);
}

export function readExotelStreamEvent(text: string): ExotelStreamEvent | { error: string } {
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return { error: 'invalid JSON' };
  }
  if (!isRecord(message)) return { error: 'expected a JSON object' };
  if (message.event === 'connected') return { event: 'connected' };

  const streamSid = message.stream_sid;
  if (!isSid(streamSid)) return { error: 'invalid stream SID' };

  switch (message.event) {
    case 'start': {
      const start = message.start;
      if (!isRecord(start) || start.stream_sid !== streamSid || !isSid(start.call_sid) || !isSid(start.account_sid)) {
        return { error: 'invalid start identifiers' };
      }
      const format = start.media_format;
      if (!isRecord(format)) return { error: 'missing start media format' };
      if (format.sample_rate !== EXOTEL_SAMPLE_RATE && format.sample_rate !== String(EXOTEL_SAMPLE_RATE)) {
        return { error: 'expected 8 kHz in start media format' };
      }
      // Some Exotel Voicebot variants report the transport encoding of the PCM payload.
      if (!PCM_ENCODINGS.has(format.encoding)) return { error: 'unsupported start media encoding' };
      return {
        event: 'start', streamSid, callSid: start.call_sid, accountSid: start.account_sid,
        from: typeof start.from === 'string' && start.from.length <= 32 ? start.from : undefined,
      };
    }
    case 'media': {
      const payload = isRecord(message.media) ? message.media.payload : undefined;
      if (typeof payload !== 'string' || payload.length > MAX_BASE64_CHARS) return { error: 'missing or oversized media payload' };
      const audio = Buffer.from(payload, 'base64');
      if (!audio.length || audio.length > MAX_PCM_BYTES || audio.length % 2 !== 0 || audio.toString('base64') !== payload) {
        return { error: 'invalid base64 PCM payload' };
      }
      return { event: 'media', streamSid, audio };
    }
    case 'mark':
      return { event: 'mark', streamSid, name: isRecord(message.mark) && isSid(message.mark.name) ? message.mark.name : undefined };
    case 'stop':
    case 'dtmf':
      return { event: message.event, streamSid };
    default:
      return { error: 'unsupported event type' };
  }
}

export function writeExotelMedia(streamSid: string, audio: Buffer): string {
  return JSON.stringify({ event: 'media', stream_sid: streamSid, media: { payload: audio.toString('base64') } });
}

export function readTelephoneWav(wav: Buffer): Buffer {
  if (wav.length < 12 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Expected WAV audio from Sarvam');
  }
  let hasTelephoneFormat = false;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const id = wav.toString('ascii', offset, offset + 4);
    const length = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (end > wav.length) break;
    if (id === 'fmt ' && length >= 16) {
      hasTelephoneFormat = wav.readUInt16LE(start) === 1 && wav.readUInt16LE(start + 2) === 1 &&
        wav.readUInt32LE(start + 4) === EXOTEL_SAMPLE_RATE && wav.readUInt16LE(start + 14) === 16;
    }
    if (id === 'data' && hasTelephoneFormat && length > 0 && length % 2 === 0) return wav.subarray(start, end);
    offset = end + (length % 2);
  }
  throw new Error('Expected 8 kHz mono 16-bit PCM audio');
}
