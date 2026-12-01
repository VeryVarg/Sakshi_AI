# Sakshi API

Backend for the Morning Weather Voice Bot pilot (PRD, Nov 25 2026). One loop:
a rider calls once to set up, then gets a ~15-second call before leaving each
morning saying what to wear and carry. Every call is logged for manual review,
and the Day-7 pickup metric decides whether to continue.

## How it fits together

The Exotel stream endpoint supports echo for transport tests and dialog mode
for live calls. Dialog mode feeds Sarvam Realtime STT into the existing dialog
service and plays 8 kHz Sarvam TTS back on the Voicebot stream.

```
 Rider phone ──► Exotel ──► voice gateway (STT/TTS, hello + silence detection)
                   │                 │
                   │ status callback │ POST /voice/turn  (one per call event)
                   ▼                 ▼
              TelephonyController   VoiceController ──► DialogService ──► DialogEngine (state machine)
                   │                                          │
                   ▼                                          ├─ NluService: deterministic Hinglish parsers, LLM fallback
              CallsService ◄── DispatcherService (30 s tick)  ├─ GeocodingService: MapmyIndia area → coordinates (Open-Meteo fallback)
                   │                                          └─ RidersService: schedule, consent ledger, call state
                   ├─ ForecastService: Open-Meteo → cache → silent skip
                   ├─ decideAdvice(): rules decide what to wear and carry
                   ├─ composeDailyScript(): fixed Hinglish/English lines
                   └─ SarvamService: pre-rendered TTS
```

- **Rules decide, language phrases.** `advice/advice.engine.ts` is the only place
  that decides advice. Daily lines are templates (`script/`). The LLM only maps
  free-form speech to typed slots, through a strict JSON schema with a 2.5 s
  timeout. It never says anything to the rider.
- **Exactly-once dispatch.** A unique index on `(riderId, dayKey, purpose=daily)`
  means a restart or a second instance can never ring a rider twice.
- **Consent is a ledger.** `consent_records` is append-only. It stores the exact
  question Sakshi asked and the rider's exact words. Only the rider can turn calls
  back on, by calling in. Admins can pause or stop, never start.

## MongoDB collections

| Collection | One document per | Written when |
| --- | --- | --- |
| `riders` | phone number | profile, location, schedule and call state change |
| `schedules` | rider with a call time | every schedule change on the rider (opt-in, new time, pause, stop, ring-out auto-pause), plus after each dispatch. `nextCallAt` is the exact next call instant, indexed with `status` for the outbound scheduler |
| `conversations` | call that reached the dialog | every turn, appended as it happens: rider words (verbatim ASR), Sakshi's lines, call events |
| `call_logs` | call | dispatch, provider status, review. Forecast, advice, script and outcome |
| `consent_records` | consent action | opt-in, resume, opt-out (append-only) |
| `forecast_cache` | forecast grid cell | forecast fetch |

Route weather (v1): `riders.destination`, `schedules.route` and `call_logs.routeReport`.
See [docs/route-weather.md](docs/route-weather.md) for the flow, config constants and the dry-run tool.

`schedules` and `conversations` backfill themselves from `riders` and `call_logs`
on boot. `users`, `journeys` and `feedbacks` come from the earlier prototype
and are no longer used.

Admin reads: `GET /admin/schedules`, `GET /admin/conversations?riderId=`,
`GET /admin/calls/:id/conversation`, and `GET /admin/riders/:id`, which now
includes the rider's schedule and conversations.

## The live chain (measured Nov 30 2026, from India)

```
rider voice → Sarvam STT (translit) → rules ∥ Sarvam LLM → MapmyIndia ∥ Open-Meteo coords
            → read-back voice … "haan" → forecast (prefetched) → decision engine
            → LLM wording + verifier → Sarvam TTS (8 kHz, pre-rendered) → Sakshi speaks
```

| Stage | Provider | Typical | Notes |
|---|---|---|---|
| Speech-to-text | Sarvam saaras:v4, `translit` | 0.3–0.65 s | Romanised Hinglish ("Main Andheri East mein rehta hoon"), not Devanagari |
| Understanding | Rules, else Sarvam `sarvam-105b` → OpenAI `gpt-4.1-mini` | 0.35–0.4 s | Strict JSON schema; runs in parallel with a speculative geocode |
| Area → place | MapmyIndia (+ Open-Meteo coords) | 0.8–1.2 s cold, ~0 cached | Re-ranks Mappls results (urban, exact name, named city) |
| Read-back voice | Sarvam bulbul:v4-flash | 0.65–0.9 s | Fixed lines pre-rendered at boot (0 ms) |
| Forecast | Open-Meteo | ~30 ms at "haan" | Prefetched while Sakshi reads the place back |
| Decision | Rule engine | < 5 ms | The only place advice is decided |
| Wording | Sarvam LLM + verifier | ~0.5 s, pre-dial | Any changed number/item/time → template |
| Daily voice | Sarvam TTS | 2–4 s, pre-dial | ~8–10 s of audio on a normal day |

Benchmarks behind the choices: `gpt-6-luna` p50 2.6 s / max 10.5 s (too slow for live turns);
`sarvam-105b` p50 351 ms, 6/6 correct; Open-Meteo cold 2.1 s vs warm 0.23 s (hence the
connection warmer during location turns).

Run it any time: `POST /admin/diagnostics/chain` or the **Chain check** tab in the test console.

## Run

```bash
cp .env.example .env        # at the repo root; fill every value (see comments)
npm ci
npm run dev:api             # watch mode
npm run check               # lint + unit + e2e + build
```

The app validates its configuration at boot and lists every missing or weak
value at once.

## Docker

From the repository root, run `docker compose up -d --build --wait` with a
populated `.env`. The API listens locally at `http://127.0.0.1:3300` and the
operator console at `http://127.0.0.1:4173`. Use URL-safe admin and voice keys,
such as the hex keys generated by the command in `.env.example`.

For a free HTTPS preview, run `docker compose --profile public up -d tunnel`,
then `docker compose logs tunnel` to find the `trycloudflare.com` URL. Set
`SAKSHI_PUBLIC_BASE_URL` to that URL in your shell or in `.env`, then run
`docker compose up -d --wait` so the API uses it when constructing callback
URLs. Check `/health` on the public URL. The tunnel routes to the API and the
operator console remains on loopback. The preview lasts while Docker and the
tunnel run, and restarting the tunnel can change its URL.

Compose defaults scheduled calls and speech prewarming to off. To enable them
for a configured environment, set `SAKSHI_DISPATCH_ENABLED=true` and
`SAKSHI_TTS_PREWARM=true` respectively. Stop the preview with
`docker compose --profile public down`.

## MapmyIndia (Mappls) setup

Area lookup uses two Mappls APIs with one static key (`MAPMYINDIA_API_KEY`):

1. **Geocoding** (`search.mappls.com/search/address/geocode`) turns "Andheri East" into an eLoc and clean address parts.
2. **Place Details** (`place.mappls.com/O2O/entity/place-details/{eLoc}`) turns the eLoc into latitude/longitude.
   Coordinates are a premium **Location Coordinates** subtemplate. Ask Mappls (apisupport@mappls.com) to enable it
   on your key. Without it, the area name still comes from Mappls but coordinates come from Open-Meteo.

If the key is missing, rejected (401) or over its limit (403), the app logs an error and falls back to Open-Meteo
for the whole lookup. Calls keep working; neighbourhood accuracy drops.

## Exotel setup

1. Set `EXOTEL_STREAM_MODE=dialog`, `EXOTEL_STREAM_PASSWORD` and a reachable
   HTTPS `PUBLIC_BASE_URL`. Keep Sarvam TTS at 8 kHz.
2. Set the Voicebot applet's endpoint to
   `https://YOUR_API_HOST/telephony/exotel/voicebot?token=EXOTEL_WEBHOOK_TOKEN`,
   with your actual webhook token. The resolver returns the authenticated WSS
   endpoint and includes the Exotel call ID and direction when available.
3. Assign the flow to the inbound Exophone and use that flow's `EXOTEL_APP_ID`
   for scheduled calls. Test a real inbound call before enabling dispatch.
4. Complete Exotel KYC. Until it is approved, every outbound call (the daily
   calls) fails with `403 "Your account is not yet KYC compliant"`; inbound
   calls still work. The reason is saved in the call log's `error`.
5. Test a daily call without waiting for the schedule:
   `POST /admin/riders/:id/call-now` places today's call at once. It retries
   today's call after our own failure (`dial_failed`, `skipped_no_data`) and
   refuses if today's call already rang.

### Status and playback callbacks

1. **Outbound flow (`EXOTEL_APP_ID`).** Point it at the voice gateway (Exotel
   Voicebot/stream applet). The gateway passes `CustomField` (our call-log id)
   on `/voice/turn`.
   For one-way playback, use a Greeting applet with dynamic text from
   `GET {PUBLIC_BASE_URL}/telephony/exotel/greeting?token={EXOTEL_WEBHOOK_TOKEN}`,
   or audio from `/telephony/audio/{CustomField}?token=…`. This plays the
   forecast but cannot wait for "hello" or listen afterwards.
2. **Status callback.** Set automatically on every call
   (`/telephony/exotel/status?token=…`, terminal events, JSON).
3. **Inbound number.** Route it to the voice gateway. The gateway uses
   `direction: "inbound"`.
4. Check the Exotel callback payload against your account once. Talk time is
   read from `ConversationDuration`, falling back to `Legs[0].OnCallDuration`.

### Test the Exotel echo on Railway

1. Deploy the root `Dockerfile` to a test API service. Generate a public domain,
   set `/health` as the health check, and set `PUBLIC_BASE_URL` to the HTTPS
   origin of that domain. The API listens on Railway's `PORT`.
2. Set the existing required API variables and a dedicated, random
   `EXOTEL_STREAM_PASSWORD` of at least 32 URL-safe characters. Leave it blank
   to disable the route. Use `DISPATCH_ENABLED=false` and `TTS_PREWARM=false`
   for the echo deployment.
3. In a test App Bazaar flow, enter
   `wss://sakshi-exotel:<stream-password>@<railway-api-domain>/telephony/exotel/stream?sample-rate=8000`
   as the URL of the bidirectional **Voicebot** applet. Assign the flow to a
   test Exotel number. Use the public hostname without the `https://` prefix.
4. Call the number, say two separate sentences, and listen for both to play
   back. Hang up. Railway logs should show the connection, start with call and
   stream IDs, and close with nonzero `received` and `echoed` frame counts.
   Frame counts can differ because playback frames contain 3,200 PCM bytes.

The endpoint echoes live 8 kHz PCM on the same WebSocket. The local wire test
runs with `npm run test:e2e --workspace=@sakshi/api -- exotel-stream`.

## Voice gateway contract: `POST /voice/turn`

Auth: `Authorization: Bearer {VOICE_GATEWAY_KEY}`.

```json
{ "callSid": "…", "from": "+9198…", "direction": "inbound|outbound",
  "event": "start|utterance|silence|no_hello|hangup", "text": "…", "customField": "…" }
```

Response: `{ "say": ["…"], "next": "listen|hangup", "listenMs": 5000 }`.

Also for the gateway: `POST /voice/speak {text, language}` returns Sakshi's voice (8 kHz WAV, cached, fixed lines
pre-rendered), and `POST /voice/transcribe` (multipart `file`) returns a romanised Hinglish transcript. Play
`say` in order. Then listen for `listenMs` and send `silence` if nobody speaks.

The gateway owns these PRD timings:

| Situation | Gateway does |
|---|---|
| Outbound answered | Wait for "hello" up to 3 s → play "Hello?" → wait 3 s. Heard: `start` with the hello text. Not heard: `no_hello`, hang up (counts as a ring-out). |
| Inbound answered | `start` immediately (Sakshi lets the caller speak first). |
| Rider speaks while Sakshi talks | Stop playback only if `shouldBargeIn(partial)` from `conversation/hinglish.ts` is true ("haan"/"hmm" are ignored; 2+ words or "ruko" interrupt). |
| Call ends | `hangup`. |

Daily-call audio is pre-rendered before dialing (Sarvam cache), so nothing waits
on TTS after "hello". The server logs every turn's processing time. The metrics
report its p95 against the < 2 s reply-gap target.

## Admin API (`x-api-key: {ADMIN_API_KEY}`)

| Endpoint | Use |
|---|---|
| `GET /admin/metrics` | Day-7 pickup vs the 40% kill bar, funnel, failure buckets, H4–H6 cuts, silent-day guardrail |
| `GET /admin/calls?dayKey=&unreviewed=true` | Daily review queue (PRD G3: every call reviewed by hand) |
| `GET /admin/calls/:id` | Full transcript, script, advice, forecast source, flags |
| `PATCH /admin/calls/:id/review` | Mark reviewed with a note |
| `GET /admin/riders`, `GET /admin/riders/:id` | Rider state plus consent history |
| `POST /admin/riders/:id/status` | `{status: paused|stopped, actor}` |
| `POST /admin/riders/:id/clear-flags` | After handling an auto-pause or a flagged call |
| `POST /admin/dispatch/run` | Run one scheduler tick now (idempotent) |

`GET /health` is public (load balancer).

## PRD traceability

| PRD requirement | Where |
|---|---|
| Call 1 steps 1–7, read-back of every slot, value before asks | `conversation/dialog.engine.ts`, `script/lines.ts` |
| Only a clear yes is consent; "dekhte hain" = no, asked once more | `onPermission`, `parseYesNo` |
| Daily call order, 15 s normal day, intro for first 4 answered calls | `script/daily-script.ts` |
| Feedback question only after non-trivial advice | `CallsService.dispatchDaily` (`askFeedback`) |
| Lean-cautious rain/temperature rules, 5–9 pm window, volunteered return time | `advice/advice.config.ts`, `advice.engine.ts` |
| Prefetch, retry, fallback chain, silent skip + apology | `weather/forecast.service.ts`, `DispatcherService.prefetch` |
| No retries; auto-pause after 3 ring-outs; resume by calling in with fresh consent | `riders/rider-state.ts`, `inboundMode`, `onConfirmResume` |
| Requests: change call time/leaving time/location, pause, feedback, stop | `DialogEngine.onRequest` |
| "Call band karo" stops at once (deterministic, never LLM-dependent) | `isStopRequest`, checked first in every state |
| Repair ladder, silence rules, barge-in, English switch | `repair()`, `onSilence()`, `shouldBargeIn`, `detectsEnglish` |
| Consent record, full call log, manual review | `consent.schema.ts`, `call-log.schema.ts`, admin API |
| Day-7 pickup, funnel, buckets, guardrails, first-call-failure exclusion | `metrics/metrics.ts` |

## Before launch

- **Voice gateway.** Verify the dialog mode on a real Exotel call, including
  location read-back and an interrupted reply.
- **Native-speaker pass.** Have a native Hinglish speaker read every line in
  `script/` aloud (the PRD asks for this). Set `SARVAM_TTS_SPEAKER` to an
  approved female voice.
- **PRD §13 telephony rules.** Get the provider's written answer on number series
  and the automated-call declaration (PRD §7 step 1).
- **Run `npm run test:e2e` against a real MongoDB** once. The current e2e suite
  mocks the models. Exactly-once dispatch relies on the unique index, which only
  a real database enforces.
- **Secondary forecast source.** The fallback chain has a slot for IMD ahead of
  the cache (`ForecastService`), once access is approved.
