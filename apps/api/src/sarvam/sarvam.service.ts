import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WebSocket } from 'ws';
import { fetchWithRetry, UpstreamError } from '../common/http.js';

export interface Transcript {
  text: string;
  languageCode: string | null;
  ms: number;
}

/**
 * Sarvam speech services, measured from India on Nov 30 2026:
 *
 * - Speech-to-text (saaras:v4) in `translit` mode returns romanised Hinglish
 *   ("Main Andheri East mein rehta hoon") instead of Devanagari, which is what
 *   the deterministic parsers and the read-back lines use. ~0.5-0.9 s.
 * - Text-to-speech (bulbul:v4-flash) at 8 kHz, the telephone band, is ~37%
 *   faster than the 22 kHz default (1.25 s vs 1.98 s) and a third the size,
 *   with no audible loss on a phone line. Daily scripts and fixed prompts are
 *   pre-rendered, so the rider never waits on synthesis for them.
 *
 * The PRD asks for a female voice: SARVAM_TTS_SPEAKER defaults to a female
 * Hinglish speaker; have a native speaker approve it before launch.
 */
@Injectable()
export class SarvamService {
  private readonly logger = new Logger(SarvamService.name);
  private readonly apiKey: string;
  private readonly speaker: string;
  private readonly model: string;
  private readonly sampleRate: number;
  private readonly sttMode: string;
  private readonly cache = new Map<string, { audio: Buffer; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<Buffer>>();
  /**
   * Rendered audio is also kept on disk, keyed by everything that affects the
   * sound. Restarts (and every dev-watch reload) reuse it instead of paying
   * Sarvam again for the same line.
   */
  private readonly diskCacheDir: string | null;

  constructor(config: ConfigService) {
    this.apiKey = config.getOrThrow<string>('SARVAM_API_KEY');
    this.speaker = config.get<string>('SARVAM_TTS_SPEAKER') || 'ishita_enhi_customer';
    this.model = config.get<string>('SARVAM_TTS_MODEL', 'bulbul:v4-flash');
    this.sampleRate = Number(config.get('SARVAM_TTS_SAMPLE_RATE', 8000));
    this.sttMode = config.get<string>('SARVAM_STT_MODE', 'translit');
    const dir = config.get<string>('TTS_CACHE_DIR', '.cache/tts');
    this.diskCacheDir = dir === 'off' ? null : resolve(process.cwd(), dir);
  }

  private diskKey(text: string, language: string): string {
    return createHash('sha256').update(`${this.model}|${this.speaker}|${this.sampleRate}|${language}|${text}`).digest('hex');
  }

  private async readDisk(text: string, language: string): Promise<Buffer | null> {
    if (!this.diskCacheDir) return null;
    try {
      return await readFile(join(this.diskCacheDir, `${this.diskKey(text, language)}.wav`));
    } catch {
      return null;
    }
  }

  private async writeDisk(text: string, language: string, audio: Buffer): Promise<void> {
    if (!this.diskCacheDir) return;
    try {
      await mkdir(this.diskCacheDir, { recursive: true });
      await writeFile(join(this.diskCacheDir, `${this.diskKey(text, language)}.wav`), audio);
    } catch (err) {
      this.logger.warn(`TTS disk cache write failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  get voice() {
    return { speaker: this.speaker, model: this.model, sampleRate: this.sampleRate, sttMode: this.sttMode };
  }

  /** WAV audio for the text. Cached for 6 h per (language, text); concurrent requests share one synthesis. */
  async synthesize(text: string, language: 'hinglish' | 'english'): Promise<Buffer> {
    const key = `${language}|${text}`;
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.audio;
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const job = this.readDisk(text, language)
      .then(async (cached) => {
        if (cached) {
          this.cache.set(key, { audio: cached, expiresAt: Date.now() + 6 * 3_600_000 });
          return cached;
        }
        const audio = await this.render(text, language);
        await this.writeDisk(text, language, audio);
        return audio;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  isCached(text: string, language: 'hinglish' | 'english'): boolean {
    const hit = this.cache.get(`${language}|${text}`);
    return Boolean(hit && hit.expiresAt > Date.now());
  }

  private async render(text: string, language: 'hinglish' | 'english'): Promise<Buffer> {
    if (!text.trim() || text.length > 2500) throw new Error('TTS text must be 1-2500 characters');
    try {
      const res = await fetchWithRetry(
        'https://api.sarvam.ai/text-to-speech',
        {
          method: 'POST',
          headers: { 'api-subscription-key': this.apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            model: this.model,
            language_code: language === 'english' ? 'en-IN' : 'hi-IN',
            speaker: this.speaker,
            speech_sample_rate: this.sampleRate,
            output_audio_codec: 'wav',
          }),
        },
        { timeoutMs: 6000, retries: 1 },
      );
      const result = (await res.json()) as { audios?: string[] };
      const b64 = result.audios?.[0];
      if (!b64) throw new Error('Sarvam returned no audio');
      const audio = Buffer.from(b64, 'base64');
      this.evictExpired();
      this.cache.set(`${language}|${text}`, { audio, expiresAt: Date.now() + 6 * 3_600_000 });
      return audio;
    } catch (err) {
      this.logger.error(
        `Sarvam TTS failed: ${err instanceof Error ? err.message : err}` +
          (err instanceof UpstreamError && err.bodySnippet ? ` body=${err.bodySnippet}` : ''),
      );
      throw err;
    }
  }

  /** Speech-to-text for one rider turn. Romanised Hinglish by default (translit mode). */
  async transcribe(audio: Buffer, mimeType = 'audio/wav', languageCode = 'unknown'): Promise<Transcript> {
    const started = Date.now();
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio)], { type: mimeType }), 'turn.wav');
    form.append('model', 'saaras:v4');
    form.append('mode', this.sttMode);
    form.append('language_code', languageCode);
    const res = await fetchWithRetry(
      'https://api.sarvam.ai/speech-to-text',
      { method: 'POST', headers: { 'api-subscription-key': this.apiKey }, body: form },
      { timeoutMs: 6000, retries: 1 },
    );
    const body = (await res.json()) as { transcript?: string; language_code?: string };
    return { text: (body.transcript ?? '').trim(), languageCode: body.language_code ?? null, ms: Date.now() - started };
  }

  openRealtimeStt(sampleRate: 8000 | 16000): WebSocket {
    const url = new URL('wss://api.sarvam.ai/speech-to-text-realtime/ws');
    url.search = new URLSearchParams({
      model: 'saaras:v4', language_code: 'auto', encoding: 'linear16', sample_rate: String(sampleRate),
      mode: this.sttMode, stream_type: 'fast', endpointing: 'vad', silence_duration_ms: '650',
    }).toString();
    return new WebSocket(url, {
      headers: { 'api-subscription-key': this.apiKey },
      handshakeTimeout: 5000,
      maxPayload: 64 * 1024,
      perMessageDeflate: false,
    });
  }

  /** Pre-renders fixed prompts in the background so live replies don't wait on synthesis. */
  async prewarm(lines: Array<{ text: string; language: 'hinglish' | 'english' }>): Promise<number> {
    let ok = 0;
    // Bounded concurrency: be a polite API client.
    const queue = [...lines];
    const worker = async () => {
      for (let l = queue.shift(); l; l = queue.shift()) {
        try {
          await this.synthesize(l.text, l.language);
          ok += 1;
        } catch (err) {
          // Out of credits (402) or bad key (401/403): stop instead of firing the rest.
          if (err instanceof UpstreamError && [401, 402, 403].includes(err.status ?? 0)) {
            queue.length = 0;
            this.logger.error(`Voice pre-render stopped: Sarvam HTTP ${err.status} (${err.status === 402 ? 'no credits' : 'key rejected'})`);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: 3 }, worker));
    return ok;
  }

  private evictExpired() {
    const now = Date.now();
    for (const [k, v] of this.cache) if (v.expiresAt <= now) this.cache.delete(k);
    while (this.cache.size > 1000) this.cache.delete(this.cache.keys().next().value!);
  }
}
