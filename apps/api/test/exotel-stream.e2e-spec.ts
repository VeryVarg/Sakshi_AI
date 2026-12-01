import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { WebSocket, type RawData } from 'ws';
import { ExotelStreamGateway } from '../src/telephony/exotel-stream.gateway.js';
import { CallsService } from '../src/calls/calls.service.js';
import { DialogService } from '../src/conversation/dialog.service.js';
import { SarvamService } from '../src/sarvam/sarvam.service.js';

const PASSWORD = 's'.repeat(32);
const ACCOUNT_SID = 'account-test';
const STREAM_PATH = '/telephony/exotel/stream';
const STREAM_SID = 'stream-test';
const AUTH = `Basic ${Buffer.from(`sakshi-exotel:${PASSWORD}`).toString('base64')}`;

function start(
  socket: WebSocket,
  { streamSid = STREAM_SID, sampleRate = '8000', accountSid = ACCOUNT_SID, encoding = 'audio/x-raw', from = '+919999900001' } = {},
) {
  socket.send(JSON.stringify({ event: 'connected' }));
  socket.send(JSON.stringify({
    event: 'start',
    sequence_number: '1',
    stream_sid: streamSid,
    start: {
      call_sid: `call-${streamSid}`,
      stream_sid: streamSid,
      account_sid: accountSid,
      from,
      media_format: { encoding, sample_rate: sampleRate, bit_rate: '16' },
    },
  }));
}

function media(socket: WebSocket, payload: string, streamSid = STREAM_SID) {
  socket.send(JSON.stringify({ event: 'media', stream_sid: streamSid, media: { chunk: '1', timestamp: '100', payload } }));
}

function playback(socket: WebSocket, count: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const messages: string[] = [];
    const onMessage = (data: RawData, isBinary: boolean) => {
      if (isBinary || !Buffer.isBuffer(data)) {
        socket.off('message', onMessage);
        reject(new Error('Expected a JSON text frame'));
        return;
      }
      messages.push(data.toString('utf8'));
      if (messages.length === count) {
        socket.off('message', onMessage);
        resolve(messages);
      }
    };
    socket.on('message', onMessage);
  });
}

function expectedMedia(bytes: Buffer, streamSid = STREAM_SID): string {
  return JSON.stringify({ event: 'media', stream_sid: streamSid, media: { payload: bytes.toString('base64') } });
}

describe('Exotel bidirectional echo', () => {
  let app: INestApplication;
  let origin: string;
  const sockets = new Set<WebSocket>();

  beforeAll(async () => {
    const nestModule = await Test.createTestingModule({
      providers: [
        ExotelStreamGateway,
        { provide: CallsService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: SarvamService, useValue: {} },
        { provide: ConfigService, useValue: new ConfigService({ EXOTEL_STREAM_PASSWORD: PASSWORD, EXOTEL_ACCOUNT_SID: ACCOUNT_SID }) },
      ],
    }).compile();
    app = nestModule.createNestApplication();
    await app.listen(0, '127.0.0.1');
    const address = (app.getHttpServer() as Server).address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    origin = `ws://127.0.0.1:${address.port}`;
  });

  afterEach(() => {
    for (const socket of sockets) socket.terminate();
    sockets.clear();
  });

  afterAll(async () => {
    await app?.close();
  });

  async function connect(path = STREAM_PATH, authorization: string | null = AUTH): Promise<WebSocket> {
    const socket = new WebSocket(`${origin}${path}`, { headers: authorization ? { Authorization: authorization } : {} });
    sockets.add(socket);
    await once(socket, 'open');
    return socket;
  }

  it('returns PCM byte-for-byte across multiple playback frames and closes on stop', async () => {
    const socket = await connect(`${STREAM_PATH}?sample-rate=8000`);
    start(socket);
    const first = Buffer.alloc(1600, 0x17);
    const second = Buffer.alloc(1600, 0x82);
    const third = Buffer.alloc(3200, 0x53);
    const reply = playback(socket, 2);
    media(socket, first.toString('base64'));
    media(socket, Buffer.concat([second, third]).toString('base64'));
    expect(await reply).toEqual([expectedMedia(Buffer.concat([first, second])), expectedMedia(third)]);

    const closed = once(socket, 'close');
    socket.send(JSON.stringify({ event: 'stop', stream_sid: STREAM_SID, stop: { call_sid: `call-${STREAM_SID}`, reason: 'callended' } }));
    expect(await closed).toEqual([1000, Buffer.alloc(0)]);
  });

  it('uses only the bound stream ID and audio on each simultaneous socket', async () => {
    const [left, right] = await Promise.all([connect(), connect()]);
    const leftPcm = Buffer.alloc(3200, 0x45);
    const rightPcm = Buffer.alloc(3200, 0x23);
    start(left, { streamSid: 'stream-left' });
    start(right, { streamSid: 'stream-right' });
    const leftReply = playback(left, 1);
    const rightReply = playback(right, 1);
    media(left, leftPcm.toString('base64'), 'stream-left');
    media(right, rightPcm.toString('base64'), 'stream-right');
    expect(await leftReply).toEqual([expectedMedia(leftPcm, 'stream-left')]);
    expect(await rightReply).toEqual([expectedMedia(rightPcm, 'stream-right')]);
  });

  it('echoes PCM when Exotel describes the media encoding as base64', async () => {
    const socket = await connect();
    start(socket, { encoding: 'base64' });
    const pcm = Buffer.alloc(3200, 0xa5);
    const reply = playback(socket, 1);
    media(socket, pcm.toString('base64'));
    expect(await reply).toEqual([expectedMedia(pcm)]);
  });

  it('rejects unknown upgrade paths and missing or invalid credentials', async () => {
    await expect(connect('/telephony/exotel/greeting')).rejects.toThrow('Unexpected server response: 404');
    await expect(connect(STREAM_PATH, null)).rejects.toThrow('Unexpected server response: 401');
    await expect(connect(STREAM_PATH, 'Basic d3Jvbmc6d3Jvbmc=')).rejects.toThrow('Unexpected server response: 401');
  });

  it('rejects media before start or for another stream', async () => {
    const first = await connect();
    const firstClosed = once(first, 'close');
    const audio = Buffer.alloc(3200).toString('base64');
    media(first, audio);
    expect(await firstClosed).toEqual([1008, Buffer.from('Unknown Exotel stream')]);

    const second = await connect();
    const secondClosed = once(second, 'close');
    start(second);
    media(second, audio, 'stream-other');
    expect(await secondClosed).toEqual([1008, Buffer.from('Unknown Exotel stream')]);
  });

  it('rejects another Exotel account, unsupported sample rates and invalid audio', async () => {
    const wrongAccount = await connect();
    const wrongAccountClosed = once(wrongAccount, 'close');
    start(wrongAccount, { accountSid: 'account-other' });
    expect(await wrongAccountClosed).toEqual([1008, Buffer.from('Unexpected Exotel start event')]);

    const wrongRate = await connect();
    const wrongRateClosed = once(wrongRate, 'close');
    start(wrongRate, { sampleRate: '16000' });
    expect(await wrongRateClosed).toEqual([1007, Buffer.from('Invalid Exotel event or audio format')]);

    const wrongAudio = await connect();
    const wrongAudioClosed = once(wrongAudio, 'close');
    start(wrongAudio);
    media(wrongAudio, 'not base64');
    expect(await wrongAudioClosed).toEqual([1007, Buffer.from('Invalid Exotel event or audio format')]);
  });
});

describe('Exotel Sakshi dialog', () => {
  function telephoneWav(pcm: Buffer): Buffer {
    const wav = Buffer.alloc(44);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + pcm.length, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([wav, pcm]);
  }

  it('streams caller PCM to Sarvam, forwards final text to the dialog, then plays the reply and ends after its mark', async () => {
    const stt = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
    });
    const receivedAudio = new Promise<void>((resolve) => stt.send.mockImplementation((wire: string) => {
      if ((JSON.parse(wire) as { event: string }).event === 'audio_input') resolve();
    }));
    const turnWithLanguage = vi.fn((event: { event: string }) => Promise.resolve({
      reply: event.event === 'start'
        ? { say: [], next: 'listen', listenMs: 5000 }
        : { say: ['Sahi hai?'], next: 'hangup', listenMs: 0 },
      language: 'hinglish',
    }));
    const replyPcm = Buffer.alloc(3200, 0x16);
    const sttOpened = Promise.withResolvers<void>();
    const fixture = await Test.createTestingModule({ providers: [
      ExotelStreamGateway,
      { provide: ConfigService, useValue: new ConfigService({ EXOTEL_STREAM_PASSWORD: PASSWORD, EXOTEL_ACCOUNT_SID: ACCOUNT_SID, EXOTEL_STREAM_MODE: 'dialog' }) },
      { provide: CallsService, useValue: { findByProviderSid: vi.fn().mockResolvedValue(null) } },
      { provide: DialogService, useValue: { turnWithLanguage } },
      { provide: SarvamService, useValue: {
        openRealtimeStt: () => { sttOpened.resolve(); return stt; },
        synthesize: () => Promise.resolve(telephoneWav(replyPcm)),
      } },
    ] }).compile();
    const app = fixture.createNestApplication();
    await app.listen(0, '127.0.0.1');
    const address = (app.getHttpServer() as Server).address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}${STREAM_PATH}`, { headers: { Authorization: AUTH } });
    try {
      await once(socket, 'open');
      start(socket);
      const callerPcm = Buffer.alloc(1600, 0x43);
      media(socket, callerPcm.toString('base64'));
      await sttOpened.promise;
      stt.emit('message', Buffer.from(JSON.stringify({ event: 'session.begin' })), false);
      await receivedAudio;
      expect(stt.send).toHaveBeenCalledWith(JSON.stringify({ event: 'audio_input', audio: callerPcm.toString('base64') }));

      const played = playback(socket, 2);
      stt.emit('message', Buffer.from(JSON.stringify({ event: 'transcript.final', text: 'Andheri East' })), false);
      expect(await played).toEqual([expectedMedia(replyPcm), JSON.stringify({ event: 'mark', stream_sid: STREAM_SID, mark: { name: 'sakshi-1' } })]);
      expect(turnWithLanguage).toHaveBeenNthCalledWith(2, { event: 'utterance', text: 'Andheri East', callSid: `call-${STREAM_SID}`, from: '+919999900001', direction: 'inbound' });

      const closed = once(socket, 'close');
      socket.send(JSON.stringify({ event: 'mark', stream_sid: STREAM_SID, mark: { name: 'sakshi-1' } }));
      expect(await closed).toEqual([1000, Buffer.alloc(0)]);
      expect(stt.send).toHaveBeenCalledWith(JSON.stringify({ event: 'end' }));
    } finally {
      socket.terminate();
      await app.close();
    }
  });

  it('keeps the call when recognition opens late: buffers the latest 3 s of caller audio instead of hanging up', async () => {
    const stt = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, bufferedAmount: 0, send: vi.fn(), close: vi.fn() });
    const turnWithLanguage = vi.fn(() => Promise.resolve({ reply: { say: [], next: 'listen', listenMs: 5000 }, language: 'hinglish' }));
    const sttOpened = Promise.withResolvers<void>();
    const fixture = await Test.createTestingModule({ providers: [
      ExotelStreamGateway,
      { provide: ConfigService, useValue: new ConfigService({ EXOTEL_STREAM_PASSWORD: PASSWORD, EXOTEL_ACCOUNT_SID: ACCOUNT_SID, EXOTEL_STREAM_MODE: 'dialog' }) },
      { provide: CallsService, useValue: { findByProviderSid: vi.fn().mockResolvedValue(null) } },
      { provide: DialogService, useValue: { turnWithLanguage } },
      { provide: SarvamService, useValue: { openRealtimeStt: () => { sttOpened.resolve(); return stt; }, synthesize: vi.fn() } },
    ] }).compile();
    const app = fixture.createNestApplication();
    await app.listen(0, '127.0.0.1');
    const address = (app.getHttpServer() as Server).address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}${STREAM_PATH}`, { headers: { Authorization: AUTH } });
    let closedEarly = false;
    socket.once('close', () => { closedEarly = true; });
    try {
      await once(socket, 'open');
      start(socket);
      await sttOpened.promise;
      // 4 s of caller audio (40 × 100 ms frames) before Sarvam says session.begin.
      for (let i = 0; i < 40; i++) media(socket, Buffer.alloc(1600, i).toString('base64'));
      await new Promise((r) => setTimeout(r, 150));
      expect(closedEarly).toBe(false);

      stt.emit('message', Buffer.from(JSON.stringify({ event: 'session.begin' })), false);
      await vi.waitFor(() => expect(turnWithLanguage).toHaveBeenCalled());
      await vi.waitFor(() => expect(stt.send.mock.calls.length).toBeGreaterThanOrEqual(30));
      const sent = stt.send.mock.calls.map(([wire]) => JSON.parse(wire as string) as { event: string; audio?: string }).filter((m) => m.event === 'audio_input');
      // Only the newest 3 s survive: frames 10..39, in order.
      expect(sent).toHaveLength(30);
      expect(Buffer.from(sent[0].audio!, 'base64')[0]).toBe(10);
      expect(Buffer.from(sent[29].audio!, 'base64')[0]).toBe(39);
      expect(closedEarly).toBe(false);
    } finally {
      socket.terminate();
      await app.close();
    }
  });
});
