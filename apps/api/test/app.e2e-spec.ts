import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import request from 'supertest';

/**
 * Boots the real controllers, global auth guard, validation pipe and full
 * provider graph over HTTP, with MongoDB models and outbound providers
 * replaced by fakes. Verifies DI wiring, auth on every surface, and input
 * validation without needing a database.
 */

const ADMIN = 'a'.repeat(40);
const VOICE = 'v'.repeat(40);
const HOOK = 'h'.repeat(40);

const ENV: Record<string, string> = {
  MONGODB_URI: 'mongodb://unused',
  OPENAI_API_KEY: 'test',
  OPENAI_MODEL: 'test',
  SARVAM_API_KEY: 'test',
  SARVAM_TTS_SPEAKER: 'test',
  EXOTEL_ACCOUNT_SID: 'test',
  EXOTEL_API_KEY: 'test',
  EXOTEL_API_TOKEN: 'test',
  EXOTEL_CALLER_ID: 'test',
  EXOTEL_APP_ID: 'test',
  PUBLIC_BASE_URL: 'https://example.invalid',
  ADMIN_API_KEY: ADMIN,
  VOICE_GATEWAY_KEY: VOICE,
  EXOTEL_WEBHOOK_TOKEN: HOOK,
  DISPATCH_ENABLED: 'false',
};

/** A Mongoose-model stand-in: every query chain resolves to an empty result. */
function emptyModel() {
  const query: Record<string, unknown> = {};
  for (const m of ['sort', 'limit', 'lean', 'select']) query[m] = () => query;
  query.exec = async () => [];
  // Mongoose queries are thenable; the mock has to be too.
  // oxlint-disable-next-line unicorn/no-thenable
  query.then = (res: (v: unknown) => unknown) => Promise.resolve([]).then(res);
  // oxlint-disable-next-line unicorn/no-thenable
  const single = { ...query, exec: async () => null, then: (res: (v: unknown) => unknown) => Promise.resolve(null).then(res) };
  return {
    find: () => query,
    findOne: () => single,
    findById: () => single,
    updateOne: () => ({ exec: async () => ({ matchedCount: 0 }) }),
    findOneAndUpdate: () => single,
    create: async () => {
      throw new Error('not used');
    },
  };
}

describe('Sakshi API (e2e, no database)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    Object.assign(process.env, ENV);
    const { APP_CONTROLLERS, APP_PROVIDERS } = await import('../src/app.module.js');
    const { LlmService } = await import('../src/llm/llm.service.js');
    const { SarvamService } = await import('../src/sarvam/sarvam.service.js');
    const { GeocodingService } = await import('../src/geocoding/geocoding.service.js');
    const { MapplsAuth } = await import('../src/geocoding/mappls-auth.js');
    const { OrsClient } = await import('../src/geocoding/ors.client.js');
    const { Rider } = await import('../src/riders/schemas/rider.schema.js');
    const { ConsentRecord } = await import('../src/riders/schemas/consent.schema.js');
    const { CallLog } = await import('../src/calls/call-log.schema.js');
    const { ForecastCache } = await import('../src/weather/forecast-cache.schema.js');
    const { Schedule } = await import('../src/schedules/schedule.schema.js');
    const { Conversation } = await import('../src/conversation/conversation.schema.js');

    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
      controllers: APP_CONTROLLERS,
      providers: [
        ...APP_PROVIDERS,
        { provide: LlmService, useValue: { extract: async () => null, generate: async () => null, lastCall: { provider: 'none', ms: 0, attempts: [] } } },
        { provide: SarvamService, useValue: { synthesize: async () => Buffer.from(''), transcribe: async () => ({ text: '', languageCode: null, ms: 0 }), prewarm: async () => 0, isCached: () => false, voice: {} } },
        { provide: GeocodingService, useValue: { geocode: async () => null } },
        MapplsAuth,
        OrsClient,
        { provide: getConnectionToken(), useValue: { db: { admin: () => ({ ping: async () => ({}) }) } } },
        ...[Rider, ConsentRecord, CallLog, ForecastCache, Schedule, Conversation].map((m) => ({ provide: getModelToken(m.name), useValue: emptyModel() })),
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('health is public', async () => {
    await request(app.getHttpServer()).get('/health').expect(200, { status: 'ok', database: 'up' });
  });

  describe('admin surface', () => {
    it('rejects missing and wrong keys', async () => {
      await request(app.getHttpServer()).get('/admin/metrics').expect(401);
      await request(app.getHttpServer()).get('/admin/metrics').set('x-api-key', 'wrong').expect(401);
      // The voice key must not open admin routes.
      await request(app.getHttpServer()).get('/admin/metrics').set('Authorization', `Bearer ${VOICE}`).expect(401);
    });

    it('serves metrics with the admin key', async () => {
      const res = await request(app.getHttpServer()).get('/admin/metrics').set('Authorization', `Bearer ${ADMIN}`).expect(200);
      expect(res.body.primary).toMatchObject({ killBar: 0.4, verdict: 'not_enough_data' });
    });

    it('validates query params', async () => {
      await request(app.getHttpServer()).get('/admin/calls?dayKey=yesterday').set('x-api-key', ADMIN).expect(400);
      await request(app.getHttpServer()).get('/admin/calls?dayKey=2026-12-01&unreviewed=true').set('x-api-key', ADMIN).expect(200, []);
    });

    it('cannot resume a rider (only pause or stop)', async () => {
      await request(app.getHttpServer())
        .post('/admin/riders/000000000000000000000000/status')
        .set('x-api-key', ADMIN)
        .send({ status: 'active', actor: 'ops' })
        .expect(400);
    });
  });

  describe('voice gateway surface', () => {
    it('requires the voice key', async () => {
      await request(app.getHttpServer()).post('/voice/turn').send({}).expect(401);
      await request(app.getHttpServer()).post('/voice/turn').set('x-api-key', ADMIN).send({}).expect(401);
    });

    it('validates turn payloads', async () => {
      await request(app.getHttpServer())
        .post('/voice/turn')
        .set('x-api-key', VOICE)
        .send({ callSid: 'abcd', from: '+919876543210', direction: 'inbound', event: 'dance' })
        .expect(400);
      await request(app.getHttpServer())
        .post('/voice/turn')
        .set('x-api-key', VOICE)
        .send({ callSid: 'abcd', from: '+919876543210', direction: 'inbound', event: 'start', injected: 1 })
        .expect(400);
    });

    it('rejects non-Indian caller numbers', async () => {
      await request(app.getHttpServer())
        .post('/voice/turn')
        .set('x-api-key', VOICE)
        .send({ callSid: 'abcd', from: '+15551234567', direction: 'inbound', event: 'start' })
        .expect(400);
    });
  });

  describe('Exotel webhooks', () => {
    it('require the webhook token', async () => {
      await request(app.getHttpServer()).post('/telephony/exotel/status').send({ CallSid: 'x' }).expect(401);
      await request(app.getHttpServer()).post(`/telephony/exotel/status?token=${ADMIN}`).send({ CallSid: 'x' }).expect(401);
    });

    it('accept a status callback for an unknown call without error', async () => {
      await request(app.getHttpServer())
        .post(`/telephony/exotel/status?token=${HOOK}`)
        .send({ CallSid: 'unknown', Status: 'completed', ConversationDuration: 20 })
        .expect(200, { ok: true });
    });
  });

  it('old open endpoints are gone', async () => {
    for (const path of ['/openai/generate', '/gemini/generate', '/database-test/run', '/exotel/calls/outbound']) {
      const res = await request(app.getHttpServer()).post(path).set('x-api-key', ADMIN).send({});
      expect(res.status).toBe(404);
    }
  });

  // Keep last: it uses up the admin key's window.
  it('returns 429 once the admin key exceeds its limit', async () => {
    const call = () => request(app.getHttpServer()).get('/admin/riders').set('Authorization', `Bearer ${ADMIN}`);
    let status = 200;
    for (let i = 0; i <= 600 && status !== 429; i++) status = (await call()).status;
    expect(status).toBe(429);
  });
});
