import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { WebSocket, WebSocketServer } from 'ws';
import { CallsService } from '../calls/calls.service.js';
import { secretsMatch } from '../common/auth/auth.js';
import { DialogService } from '../conversation/dialog.service.js';
import { SarvamService } from '../sarvam/sarvam.service.js';
import { ExotelVoiceSession } from './exotel-voice-session.js';
import {
  EXOTEL_PLAYBACK_CHUNK_BYTES,
  EXOTEL_STREAM_PATH,
  EXOTEL_STREAM_USERNAME,
  MAX_MESSAGE_BYTES,
  readExotelStreamEvent,
  writeExotelMedia,
  type ExotelStreamStart,
} from './exotel-stream.protocol.js';

const START_TIMEOUT_MS = 10_000;
const MAX_SEND_BUFFER_BYTES = 64 * 1024;

@Injectable()
export class ExotelStreamGateway implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ExotelStreamGateway.name);
  private detach?: () => void;

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly config: ConfigService,
    private readonly calls: CallsService,
    private readonly dialog: DialogService,
    private readonly sarvam: SarvamService,
  ) {}

  onApplicationBootstrap() {
    const password = this.config.get<string>('EXOTEL_STREAM_PASSWORD')?.trim();
    if (!password) return;

    const credentials = `${EXOTEL_STREAM_USERNAME}:${password}`;
    const mode = this.config.get<string>('EXOTEL_STREAM_MODE', 'echo');
    const accountSid = this.config.getOrThrow<string>('EXOTEL_ACCOUNT_SID');
    const http = this.adapterHost.httpAdapter.getHttpServer() as Server;
    const server = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });
    const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (request.url?.split('?', 1)[0] !== EXOTEL_STREAM_PATH) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const basic = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(request.headers.authorization ?? '');
      if (!basic || !secretsMatch(Buffer.from(basic[1], 'base64').toString('utf8'), credentials)) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="Exotel stream"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const routing = new URLSearchParams(request.url?.split('?', 2)[1]);
      server.handleUpgrade(request, socket, head, (client) => this.stream(client, accountSid, mode, routing));
    };

    http.on('upgrade', onUpgrade);
    this.detach = () => {
      http.off('upgrade', onUpgrade);
      for (const client of server.clients) client.terminate();
      server.close();
    };
    this.logger.log(`Exotel ${mode} enabled on ${EXOTEL_STREAM_PATH}`);
  }

  onModuleDestroy() {
    this.detach?.();
  }

  private stream(client: WebSocket, accountSid: string, mode: string, routing: URLSearchParams) {
    let stream: ExotelStreamStart | undefined;
    let voice: ExotelVoiceSession | undefined;
    let pendingAudio: Buffer = Buffer.alloc(0);
    let received = 0;
    let echoed = 0;

    this.logger.log('Exotel WebSocket connected');
    const startTimeout = setTimeout(() => client.close(1008, 'Missing Exotel start event'), START_TIMEOUT_MS);
    client.on('error', (error) => this.logger.warn(`Exotel WebSocket error: ${error.message}`));
    client.once('close', (code) => {
      clearTimeout(startTimeout);
      voice?.finish();
      this.logger.log(`Exotel WebSocket closed call=${stream?.callSid ?? '-'} stream=${stream?.streamSid ?? '-'} code=${code} received=${received} echoed=${echoed}`);
    });

    client.on('message', (data, isBinary) => {
      if (client.readyState !== WebSocket.OPEN) return;
      const message = !isBinary && Buffer.isBuffer(data)
        ? readExotelStreamEvent(data.toString('utf8'))
        : { error: 'expected a WebSocket text frame' };
      if ('error' in message) {
        this.logger.warn(`Rejected Exotel frame (${stream ? 'streaming' : 'before start'}): ${message.error}`);
        client.close(1007, 'Invalid Exotel event or audio format');
        return;
      }
      if (message.event === 'connected') return;
      if (message.event === 'start') {
        if (stream || message.accountSid !== accountSid) {
          client.close(1008, 'Unexpected Exotel start event');
          return;
        }
        stream = message;
        clearTimeout(startTimeout);
        this.logger.log(`Exotel stream started call=${stream.callSid} stream=${stream.streamSid}`);
        if (mode === 'dialog') {
          const direction = routing.get('direction');
          const routingSid = routing.get('callSid');
          voice = new ExotelVoiceSession(
            client, stream, this.dialog, this.sarvam, this.calls,
            direction === 'inbound' || direction === 'outbound' ? direction : undefined,
            routingSid && /^[A-Za-z0-9_.-]{1,128}$/.test(routingSid) ? routingSid : undefined,
          );
        }
        return;
      }
      if (message.streamSid !== stream?.streamSid) {
        client.close(1008, 'Unknown Exotel stream');
        return;
      }
      if (message.event === 'stop') {
        client.close(1000);
        return;
      }
      if (voice) {
        if (message.event === 'media') voice.audio(message.audio);
        if (message.event === 'mark') voice.mark(message.name);
        return;
      }
      if (message.event !== 'media') return;

      received++;
      const audio = pendingAudio.length ? Buffer.concat([pendingAudio, message.audio]) : message.audio;
      let offset = 0;
      while (offset + EXOTEL_PLAYBACK_CHUNK_BYTES <= audio.length) {
        if (client.bufferedAmount > MAX_SEND_BUFFER_BYTES) {
          client.close(1013, 'Exotel playback backpressure');
          return;
        }
        const end = offset + EXOTEL_PLAYBACK_CHUNK_BYTES;
        client.send(writeExotelMedia(message.streamSid, audio.subarray(offset, end)));
        echoed++;
        offset = end;
      }
      pendingAudio = audio.subarray(offset);
    });
  }
}
