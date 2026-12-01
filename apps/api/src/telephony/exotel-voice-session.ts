import { setTimeout as delay } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { WebSocket } from 'ws';
import type { CallsService } from '../calls/calls.service.js';
import type { DialogReply } from '../conversation/dialog.engine.js';
import type { DialogService } from '../conversation/dialog.service.js';
import { shouldBargeIn } from '../conversation/hinglish.js';
import type { VoiceTurnDto } from '../conversation/voice-turn.dto.js';
import type { SarvamService } from '../sarvam/sarvam.service.js';
import { EXOTEL_PLAYBACK_CHUNK_BYTES, EXOTEL_SAMPLE_RATE, readTelephoneWav, writeExotelMedia, type ExotelStreamStart } from './exotel-stream.protocol.js';

const START_BUFFER_BYTES = 48_000;
const SEND_BUFFER_BYTES = 256_000;
const PCM_BYTES_PER_MS = EXOTEL_SAMPLE_RATE * 2 / 1000;
const ASR_CHUNK_BYTES = 1600;
const HELLO_WAIT_MS = 3000;
const MAX_UTTERANCE_MS = 15_000;

type CallContext = Pick<VoiceTurnDto, 'callSid' | 'from' | 'direction'>;
type Playback = { name: string; next: DialogReply['next']; listenMs: number };

export class ExotelVoiceSession {
  private readonly logger = new Logger(ExotelVoiceSession.name);
  private readonly stt: WebSocket;
  private phase: 'starting' | 'thinking' | 'listening' | 'playing' | 'closed' = 'starting';
  private readyForAudio = false;
  private bufferedAudio = Buffer.alloc(0);
  private context?: CallContext;
  private timer?: ReturnType<typeof setTimeout>;
  private playback?: Playback;
  private sequence = 0;
  private started = false;
  private nudged = false;
  private task = Promise.resolve();

  constructor(
    private readonly exotel: WebSocket,
    private readonly stream: ExotelStreamStart,
    private readonly dialog: DialogService,
    private readonly sarvam: SarvamService,
    private readonly calls: CallsService,
    private readonly direction?: CallContext['direction'],
    private readonly routingSid?: string,
  ) {
    this.stt = sarvam.openRealtimeStt(EXOTEL_SAMPLE_RATE);
    this.stt.on('error', () => this.fail('Sarvam recognition socket failed'));
    this.stt.on('close', () => this.fail('Sarvam recognition socket closed'));
    this.stt.on('message', (raw, binary) => {
      if (!binary && Buffer.isBuffer(raw)) this.onRecognition(raw.toString('utf8'));
    });
    this.setTimer(8000, () => this.fail('Sarvam recognition did not start'));
  }

  private run(operation: () => Promise<void>) {
    this.task = this.task.then(operation).catch((error: unknown) => {
      this.fail(error instanceof Error ? error.name : 'Voice operation failed');
    });
  }

  private async initialize() {
    const callSid = this.routingSid ?? this.stream.callSid;
    let log = await this.calls.findByProviderSid(callSid);
    if (!log && this.direction === 'outbound') {
      // Exotel can answer before the dispatch request has persisted CallSid.
      for (let attempt = 0; attempt < 3 && !log && this.phase !== 'closed'; attempt++) {
        await delay(300);
        log = await this.calls.findByProviderSid(callSid);
      }
    }
    if (this.phase === 'closed') return;
    const daily = log?.purpose === 'daily' ? log : undefined;
    const outgoing = Boolean(daily);
    const from = daily?.phone ?? this.stream.from;
    if (!from || (this.direction === 'outbound' && !outgoing) || (this.direction === 'inbound' && outgoing)) {
      this.fail('Exotel call context did not match a caller');
      return;
    }
    this.context = { callSid, from, direction: outgoing ? 'outbound' : 'inbound' };
    if (outgoing) this.listen(HELLO_WAIT_MS);
    else await this.applyTurn('start');
    this.readyForAudio = true;
    const buffered = this.bufferedAudio;
    this.bufferedAudio = Buffer.alloc(0);
    if (buffered.length) this.audio(buffered);
  }

  audio(pcm: Buffer) {
    if (this.phase === 'closed') return;
    if (!this.readyForAudio) {
      // Speech recognition can take a few seconds to open. Keep only the most
      // recent audio (where the rider's "hello" is) instead of dropping the
      // call; the 8 s "did not start" timer is the hard limit.
      const joined = Buffer.concat([this.bufferedAudio, pcm]);
      this.bufferedAudio = joined.length > START_BUFFER_BYTES ? joined.subarray(joined.length - START_BUFFER_BYTES) : joined;
      return;
    }
    for (let offset = 0; offset < pcm.length; offset += ASR_CHUNK_BYTES) {
      if (this.stt.bufferedAmount > SEND_BUFFER_BYTES) {
        this.fail('Sarvam recognition backpressure');
        return;
      }
      this.send(this.stt, { event: 'audio_input', audio: pcm.subarray(offset, offset + ASR_CHUNK_BYTES).toString('base64') });
    }
  }

  private onRecognition(raw: string) {
    if (this.phase === 'closed') return;
    let message: { event?: string; text?: string; is_fatal?: boolean };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      this.fail('Invalid Sarvam recognition message');
      return;
    }
    if (!message) return;
    if (message.event === 'error' && message.is_fatal) {
      this.fail('Sarvam rejected realtime recognition');
      return;
    }
    if (message.event === 'session.begin' && this.phase === 'starting') {
      this.phase = 'thinking';
      this.run(() => this.initialize());
      return;
    }
    if (message.event === 'vad.speech_start' && this.phase === 'listening') {
      this.setTimer(MAX_UTTERANCE_MS, () => this.onSilence());
      return;
    }
    const final = message.event === 'transcript.final';
    if (!final && message.event !== 'transcript.partial') return;
    const text = typeof message.text === 'string' ? message.text.trim().slice(0, 1000) : '';
    if (!text) return;
    if (this.phase === 'playing' && this.playback?.next === 'listen' && shouldBargeIn(text)) {
      this.playback = undefined;
      this.send(this.exotel, { event: 'clear', stream_sid: this.stream.streamSid });
      this.listen(MAX_UTTERANCE_MS);
    }
    if (final && this.phase === 'listening') {
      this.beginTurn(this.started ? 'utterance' : 'start', text);
    }
  }

  private onSilence() {
    if (this.phase !== 'listening') return;
    if (this.started) {
      this.beginTurn('silence');
    } else if (this.nudged) {
      this.beginTurn('no_hello');
    } else {
      this.phase = 'thinking';
      this.nudged = true;
      this.run(async () => this.play({ say: ['Hello?'], next: 'listen', listenMs: HELLO_WAIT_MS }, 'english'));
    }
  }

  private beginTurn(event: VoiceTurnDto['event'], text?: string) {
    clearTimeout(this.timer);
    this.phase = 'thinking';
    this.run(() => this.applyTurn(event, text));
  }

  private async applyTurn(event: VoiceTurnDto['event'], text?: string) {
    if (this.phase === 'closed' || !this.context) return;
    if (event === 'start') this.started = true;
    const { reply, language } = await this.dialog.turnWithLanguage({ ...this.context, event, text });
    await this.play(reply, language);
  }

  private async play(reply: DialogReply, language: 'hinglish' | 'english') {
    const rendered = await Promise.all(reply.say.map(async (line) => readTelephoneWav(await this.sarvam.synthesize(line, language))));
    if (this.phase === 'closed') return;
    if (!rendered.length) {
      this.afterPlayback(reply);
      return;
    }
    const pcm = Buffer.concat(rendered);
    for (let offset = 0; offset < pcm.length; offset += EXOTEL_PLAYBACK_CHUNK_BYTES) {
      if (this.exotel.bufferedAmount > SEND_BUFFER_BYTES) {
        this.fail('Exotel playback backpressure');
        return;
      }
      const part = pcm.subarray(offset, offset + EXOTEL_PLAYBACK_CHUNK_BYTES);
      const frame = part.length === EXOTEL_PLAYBACK_CHUNK_BYTES ? part : Buffer.concat([part, Buffer.alloc(EXOTEL_PLAYBACK_CHUNK_BYTES - part.length)]);
      if (this.exotel.readyState === WebSocket.OPEN) this.exotel.send(writeExotelMedia(this.stream.streamSid, frame));
    }
    const { next, listenMs } = reply;
    this.playback = { name: `sakshi-${++this.sequence}`, next, listenMs };
    this.phase = 'playing';
    this.send(this.exotel, { event: 'mark', stream_sid: this.stream.streamSid, mark: { name: this.playback.name } });
    const duration = Math.ceil(pcm.length / EXOTEL_PLAYBACK_CHUNK_BYTES) * EXOTEL_PLAYBACK_CHUNK_BYTES / PCM_BYTES_PER_MS;
    this.setTimer(duration + 1500, () => this.mark(this.playback?.name));
  }

  mark(name?: string) {
    const pending = this.playback;
    if (!pending || pending.name !== name) return;
    this.playback = undefined;
    this.afterPlayback(pending);
  }

  private afterPlayback({ next, listenMs }: Pick<DialogReply, 'next' | 'listenMs'>) {
    if (next === 'hangup') {
      this.finish();
      this.exotel.close(1000);
    } else {
      this.listen(listenMs);
    }
  }

  private listen(ms: number) {
    this.phase = 'listening';
    this.setTimer(ms, () => this.onSilence());
  }

  private setTimer(ms: number, run: () => void) {
    clearTimeout(this.timer);
    this.timer = setTimeout(run, ms);
  }

  private send(socket: WebSocket, message: object) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  private fail(reason: string) {
    if (this.phase === 'closed') return;
    this.logger.warn(`${reason} on Exotel call ${this.stream.callSid}`);
    this.finish();
    this.exotel.close(1011, 'Voice session failed');
  }

  finish() {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
    clearTimeout(this.timer);
    if (this.stt.readyState === WebSocket.OPEN) this.send(this.stt, { event: 'end' });
    this.stt.close();
    const context = this.context;
    if (context && this.started) {
      this.run(async () => { await this.dialog.turnWithLanguage({ ...context, event: 'hangup' }); });
    }
  }
}
