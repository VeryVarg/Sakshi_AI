# Route weather (v1)

The daily call speaks about the rider's **route**, not just their home area: it names the stretches where the weather is harsh, says roughly when the rider reaches them, and says what to carry. The return-ride rain line from the original advice engine is kept.

## What changed from the PRD

| Area | PRD | Now |
| --- | --- | --- |
| Call 1 questions | Area → leaving time → days → consent | Area (start) → **destination (office / college)** → leaving time → days → consent. The destination is read back ("…, सही है?"). A "no" or an unclear place is asked again up to 2 times; after that the rider is flagged `destination_failed` and set-up carries on with the old location-only behaviour. |
| Route | – | Fixed after opt-in. Re-fixed only when it is missing, stale (start or destination moved more than `staleAfterMeters`), approximate/failed and due a retry, or on a dry run with `--refix`. A resume or repeated opt-in is a no-op when a Mappls route for the same ends exists. Never mentioned on any call. |
| Daily call body | Location-only advice (ride out + return) | Harsh route segments + what to carry, then the existing return-ride rain line. A clear route with no return rain is one short line. Riders without a usable route get the old advice, unchanged. |
| Wording | LLM re-words the advice line, verified | Route bodies are templates only (the LLM verifier is built for location advice). |
| Existing riders | – | No change and no extra question (the product is in development). |

**Provider limits (MapmyIndia).** Routing uses Mappls `route_adv` with the `biking` (two-wheeler) profile, the only resource Mappls offers for two-wheelers. It is **not traffic-aware** and takes no departure time, so offsets are typical travel times. The fastest returned alternative is used.

**Wherever Mappls fails, openrouteservice (ORS) is used**, in this order:

| What | 1st | 2nd | 3rd |
| --- | --- | --- | --- |
| Route | Mappls `route_adv/biking` | ORS `driving-car` road route (`provider: "ors"`) | straight line (`provider: "approximate"`) |
| Place names on the route | Mappls reverse geocoding | ORS (Pelias) reverse: neighbourhood → borough → street | none ("रास्ते में") |
| Area lookup on call 1 | Mappls geocode + autosuggest | ORS (Pelias) search: must be the place the rider named (one-letter slips allowed) and in their city (aliases such as Bangalore/Bengaluru, Gurgaon/Gurugram, New Delhi/Delhi, Bombay/Mumbai; "Rural" districts stay distinct), then ranked by confidence | Open-Meteo place list |

ORS has no two-wheeler profile; in Indian cities a scooter follows the car network at similar speeds, so `driving-car` is used. The straight-line estimate is distance × `roadFactor` ÷ `speedKmh`; weather still comes from Open-Meteo along it, and the rider is flagged `route_approximate`. For an ORS or approximate route the repair job retries Mappls with backoff (30 min, doubling, max 24 h): a failed retry keeps the existing ORS route (no new ORS call) and only moves the next retry; a working Mappls upgrades it.

Also in this release:
- **Open-Meteo valid times** are respected everywhere: rain, rain probability, gusts, UV and weather code are for the *preceding* hour (the 09:00 value is 08:00–09:00); temperatures and visibility are instant. Both the route engine and the original advice engine read the hour the rider is actually riding through.
- **Night riders**: the default 5–9 pm "return" window is only used when the ride out ends before 5 pm (it used to warn a 23:10 rider about rain before they left); without a return window no evening/midnight temperature is used for jacket advice. Rain from 23:00 to 24:00 (labelled next day 00:00) is now seen, and today's 00:00 label (yesterday's last hour) is not.
- **Spoken times**: "aath baje nahi, raat ko gyaarah bajkar paanch" → 23:05, "gyaarah bajkar das" → 11:10, "ten forty eight PM" → 22:48, "twenty three ten" → 23:10. Not times: "two three minute pehle", "sector twenty one", "nai office" ("nai" = new); "8 baje nai 9 baje" is still a correction to 9 (speech-to-text writes "nahi" as "nai").
- **Ring-outs**: an answered daily call is never recorded as a ring-out when Exotel reports `ConversationDuration: 0`.

## Environment

| Variable | Needed | Meaning |
| --- | --- | --- |
| `MAPMYINDIA_CLIENT_ID`, `MAPMYINDIA_CLIENT_SECRET` | Recommended for servers | Mappls OAuth (client credentials). A token is fetched from `outpost.mappls.com`, cached until 5 min before expiry, and refreshed once on a 401. Must be set together. |
| `MAPMYINDIA_API_KEY` | Alternative | Mappls static key. Mappls restricts a static key to whitelisted **IPs** (cloud apps) or **domains** (web apps), so a server needs a fixed outbound IP (Railway "Static Outbound IPs") on the key's IP whitelist. |
| `OPENROUTESERVICE_API_KEY` | Recommended | openrouteservice key (free at openrouteservice.org), used wherever Mappls fails. Sent in the `Authorization` header. |
| `OPENROUTESERVICE_BASE_URL` | No | Defaults to `https://api.heigit.org` (HeiGIT retired `api.openrouteservice.org` on 2026-11-24). |

The credentials (either kind) must have these APIs enabled: Geocoding, Autosuggest, Place Details, Reverse Geocoding, Routing (`route_adv`). At boot the API logs **`Mappls access check OK (oauth|static)`** or **`Mappls access check FAILED … <Mappls' reason>. <what to fix>`**, and **`openrouteservice access check OK`**. Provider errors are logged with the provider's own reason; any credential a provider echoes back (Mappls does: "Token was not recognised : <key>") is replaced with `<redacted>`. Open-Meteo needs no key (`OPEN_METEO_API_KEY` stays optional).

## Database (additive, no migration)

| Collection | Field | Meaning |
| --- | --- | --- |
| `riders` | `destination` | `{ label, formattedAddress, latitude, longitude, city }`, same shape as `location` (the start) |
| `riders` | `destinationStatus` | `set` / `failed` / `null` |
| `schedules` | `destination` | Copy of the rider's destination (the repair job looks for schedules with one) |
| `schedules` | `route` | `{ status, provider: mappls\|ors\|approximate, profile, from, to, encodedPolyline, polylinePrecision, durationSec, distanceMeters, departureTime, sampleIntervalMin, points[{ latitude, longitude, offsetMin, locality, kind }], mapplsAttempts, nextRetryAt, computedAt, error }`. A write never replaces a route computed later (concurrent re-fixes). |
| `call_logs` | `routeReport` | `{ used: true, provider, departureDay, leavingTime, points[{ index, locality, offsetMin, kind, forecastHour, periodHour, arrivalTime, weather, issues, overridden }], segments, spoken, carryRaincoat }` or `{ used: false, reason }`. No coordinates. |

Existing documents are untouched; the fields are null until a rider gives a destination.

## Config constants (`src/route/route.config.ts`)

| Constant | Default | Meaning |
| --- | --- | --- |
| `sampleIntervalMin` | 10 | A weather point every N minutes of travel, plus start and destination |
| `minGapToDestinationMin` | 3 | A sample closer than this to the destination is dropped |
| `hourRounding` | `nearest` | Hour for instant fields; 08:30 reads 09:00 (`floor` reads 08:00). Preceding-hour fields always use the hour being ridden through. |
| `maxSegmentsSpoken` | 3 | Most severe first |
| `maxRouteMin` / `maxPoints` | 180 / 20 | A longer route is treated as a mis-heard destination and not used |
| `reverseGeocodeConcurrency` | 4 | Parallel Mappls reverse-geocode calls while fixing a route |
| `approximate.speedKmh` / `roadFactor` | 22 / 1.3 | Straight-line fallback travel time |
| `repair.everyMin` / `firstRetryMin` / `maxRetryMin` / `batch` | 15 / 30 / 1440 / 5 | Repair job cadence and Mappls retry backoff |
| `staleAfterMeters` | 300 | A route whose ends moved further than this is stale |
| `dialWeather` | 3 s, 1 retry | Budget for the route-weather request at dial time |
| `harsh.rainProbabilityPct` / `rainMmPerHour` | 40 / 0.5 | Rain |
| `harsh.thunderstormMin/MaxCode` | 95–99 | Storm (replaces rain) |
| `harsh.heatFeelsLikeAtOrAboveC` / `coldFeelsLikeAtOrBelowC` | 38 / 12 | Heat / cold |
| `harsh.windGustKmhAtOrAbove` | 40 | Wind |
| `harsh.visibilityBelowM` | 1000 | Fog / low visibility |
| `harsh.uvIndexAtOrAbove` | 8 | High UV |

What to carry: rain → raincoat + bag rain cover; storm → same + ride carefully; heat → water + sunglasses; cold → jacket + gloves; fog → ride slowly, headlight on; wind → ride carefully; UV → sunglasses + sunscreen. Neighbouring points with the same issue merge into one segment ("Silk Board से Marathahalli के बीच").

## Daily preparation

At dial time: one Open-Meteo request with every route point's coordinates (`timezone=Asia/Kolkata`, `forecast_days=2` for rides past midnight, fields `precipitation_probability, precipitation, weather_code, temperature_2m, apparent_temperature, wind_gusts_10m, visibility, uv_index`), within a 3 s budget. Each point reads departure + its offset (instant fields at the nearest hour, preceding-hour fields from the hour being ridden through). A call before midnight for a departure after midnight uses the next day.

The call falls back to the location-only advice, with the reason in `call_logs.routeReport.reason`, when: there is no destination or route (`no_destination`, `no_route`), the route failed (`route_failed: …`), the route is stale (`route_stale`, re-fixed in the background), the weather request fails (`weather_failed: …`), any point lacks rain data (`weather_incomplete: n/N points`, never reported as "clear"), or anything in the route code throws (`route_error: …`). A route problem never costs the rider the call.

## Dry run (never dials, writes no call log)

```bash
railway run node apps/api/scripts/route-dry-run.mjs <riderId> --base https://<api-host> \
  [--refix] [--override "3:precipitationMm=8,precipitationProbability=90"] [--override "2:visibilityM=600"] [--json]
```

Prints the stored route (provider, offsets), the weather used at each point (`*` = faked), flagged points, segments, and the exact script for the next departure. `--refix` recomputes and **stores** the route first (calls Mappls; a failure never replaces a working route). The endpoint behind it is `POST /admin/riders/:id/route-dry-run` with `{ overrides?: [{ point, ...weather }], refixRoute?: boolean }` (values are range-checked).

## Monitoring

- `GET /admin/metrics` → `routeWeather`: calls, `usedMapplsRoute`, `usedOrsRoute`, `usedApproximateRoute`, `fellBackToLocation`, `fallbackReasons`.
- Riders flagged `route_approximate` or `destination_failed` show in the console's flagged list.

## Logs

- `MapplsAuth` / `OrsClient` — `Mappls access check OK|FAILED`, `openrouteservice access check OK|FAILED` at boot.
- `RouteService` — `Fixing route for … home "…" → office "…"`, `Route fixed for … (Mappls): 35 min, 11.2 km, 5 points: Koramangala (+0m) → …`, `Mappls route failed … Using the openrouteservice route (…); Mappls retry #n after …`, `No road route … Using an approximate straight-line route …`, `Mappls still failing …; keeping the openrouteservice route`, `Route repair: x/y now on a Mappls route`.
- `RidersService` — `start (home): "…"` whenever the start is saved, `destination (office): "…"` when confirmed on call 1.
- `CallsService` — `Route weather not used for … (<reason>)` on a fallback; `Exotel status for call …: status=… conversation=…s legs=[…] answered=… → <outcome>`.
