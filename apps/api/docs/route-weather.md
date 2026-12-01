# Route weather (v1)

The daily call now speaks about the rider's **route**, not just their home area: it names the stretches where the weather is harsh, says roughly when the rider reaches them, and says what to carry. The return-ride rain line from the original advice engine is kept.

## What changed from the PRD

| Area | PRD | Now |
| --- | --- | --- |
| Call 1 questions | Area → leaving time → days → consent | Area (start) → **destination (office / college)** → leaving time → days → consent. The destination is read back ("…, सही है?"). A "no" or an unclear place is asked again up to 2 times; after that the rider is flagged `destination_failed` and set-up carries on with the old location-only behaviour. |
| Route | – | Fixed **once**, right after opt-in (and again only if the rider changes their start area). Never mentioned on any call. |
| Daily call body | Location-only advice (ride out + return) | Harsh route segments + what to carry, then the existing return-ride rain line. A clear route with no return rain is one short line. Riders without a usable route get the old advice, unchanged. |
| Wording | LLM re-words the advice line, verified | Route bodies are templates only (the LLM verifier is built for location advice). |
| Existing riders | – | No change and no extra question (the product is in development). |

**Provider limits (MapmyIndia only).** Routing uses Mappls `route_adv` with the `biking` (two-wheeler) profile, the only resource Mappls offers for two-wheelers. It is **not traffic-aware** and takes no departure time, so offsets are typical travel times. The fastest of the returned alternatives is used.

Also in this change: an answered daily call is no longer recorded as a ring-out when Exotel reports `ConversationDuration: 0` (single-leg calls into the voice flow). The largest Exotel duration is used, and a call our session heard the rider on is never a ring-out.

## Environment

No new variables. `MAPMYINDIA_API_KEY` must allow, from the API's host (the key is IP/domain restricted):

- Routing: `route.mappls.com/route/direction/route_adv/biking`
- Reverse geocoding: `search.mappls.com/search/address/rev-geocode`

If either is refused, the route is stored as `failed` with Mappls' reason, the error is logged, and calls use the old advice. Open-Meteo needs no key (`OPEN_METEO_API_KEY` stays optional).

## Database (additive, no migration)

| Collection | Field | Meaning |
| --- | --- | --- |
| `riders` | `destination` | `{ label, formattedAddress, latitude, longitude, city }`, same shape as `location` (the start) |
| `riders` | `destinationStatus` | `set` / `failed` / `null` |
| `schedules` | `route` | `{ status, provider, profile, encodedPolyline, polylinePrecision, durationSec, distanceMeters, departureTime, sampleIntervalMin, points[{ latitude, longitude, offsetMin, locality, kind }], computedAt, error }` |
| `call_logs` | `routeReport` | `{ used: true, departureDay, leavingTime, points[{ forecastHour, arrivalTime, weather, issues, overridden }], segments, spoken, carryRaincoat }` or `{ used: false, reason }` |

Existing documents are untouched; the fields are null until a rider gives a destination.

## Config constants (`src/route/route.config.ts`)

| Constant | Default | Meaning |
| --- | --- | --- |
| `sampleIntervalMin` | 10 | A weather point every N minutes of travel, plus start and destination |
| `minGapToDestinationMin` | 3 | A sample closer than this to the destination is dropped |
| `hourRounding` | `nearest` | Departure + offset → forecast hour; 08:30 reads 09:00 (`floor` reads 08:00) |
| `maxSegmentsSpoken` | 3 | Most severe first |
| `harsh.rainProbabilityPct` / `rainMmPerHour` | 40 / 0.5 | Rain |
| `harsh.thunderstormMin/MaxCode` | 95–99 | Storm (replaces rain) |
| `harsh.heatFeelsLikeAtOrAboveC` / `coldFeelsLikeAtOrBelowC` | 38 / 12 | Heat / cold |
| `harsh.windGustKmhAtOrAbove` | 40 | Wind |
| `harsh.visibilityBelowM` | 1000 | Fog / low visibility |
| `harsh.uvIndexAtOrAbove` | 8 | High UV |

What to carry: rain → raincoat + bag rain cover; storm → same + ride carefully; heat → water + sunglasses; cold → jacket + gloves; fog → ride slowly, headlight on; wind → ride carefully; UV → sunglasses + sunscreen. Neighbouring points with the same issue merge into one segment ("Silk Board से Marathahalli के बीच").

## Daily preparation

At dial time: one Open-Meteo request with every route point's coordinates (`timezone=Asia/Kolkata`, `forecast_days=2` for rides past midnight, fields `precipitation_probability, precipitation, weather_code, temperature_2m, apparent_temperature, wind_gusts_10m, visibility, uv_index`). Each point reads the hour of *departure + its offset*. A call before midnight for a departure after midnight uses the next day. Any failure (no route, failed route, weather error, no matching hours) falls back to the location-only advice and is recorded in `call_logs.routeReport.reason`.

## Dry run (never dials, writes no call log)

```bash
railway run node apps/api/scripts/route-dry-run.mjs <riderId> --base https://<api-host> \
  [--refix] [--override "3:precipitationMm=8,precipitationProbability=90"] [--override "2:visibilityM=600"] [--json]
```

Prints the stored route and offsets, the weather used at each point (`*` = faked), flagged points, segments, and the exact script. `--refix` recomputes and stores the route first (calls Mappls). The endpoint behind it is `POST /admin/riders/:id/route-dry-run` with `{ overrides?: [{ point, ...weather }], refixRoute?: boolean }`.

## Logs

- `RouteService` — `Fixing route for … home "…" → office "…"`, `Route fixed for …: 35 min, 11.2 km, 5 points: Koramangala (+0m) → …`, or `Route fix failed … <Mappls reason>. Using location-only calls.`
- `RidersService` — `start (home): "…"` and `destination (office): "…"` when confirmed on call 1.
- `CallsService` — `Route weather not used for … (<reason>)` on a fallback; `Exotel status for call …: status=… conversation=…s legs=[…] answered=… → <outcome>`.
