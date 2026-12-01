#!/usr/bin/env node
// Dry run of a rider's daily call with route weather. Never places a call.
//
//   ADMIN_API_KEY=... node apps/api/scripts/route-dry-run.mjs <riderId> [--base https://host] [--refix]
//       [--override "3:precipitationMm=8,precipitationProbability=90"] [--json]
//
// --override can repeat. Fields: precipitationProbability, precipitationMm, weatherCode, temperatureC,
// apparentTemperatureC, windGustsKmh, visibilityM, uvIndex. Point numbers are the "#" column below.
// --refix recomputes and stores the route first (calls Mappls).

const args = process.argv.slice(2);
const riderId = args.find((a) => !a.startsWith('--') && !isOptionValue(a));
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
function isOptionValue(a) {
  const i = args.indexOf(a);
  return i > 0 && ['--base', '--override'].includes(args[i - 1]);
}
if (!riderId) {
  console.error('Usage: node apps/api/scripts/route-dry-run.mjs <riderId> [--base URL] [--refix] [--override "3:precipitationMm=8"] [--json]');
  process.exit(2);
}
const key = process.env.ADMIN_API_KEY;
if (!key) {
  console.error('Set ADMIN_API_KEY (e.g. run through `railway run`).');
  process.exit(2);
}
const base = (opt('base') ?? process.env.PUBLIC_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const overrides = args
  .map((a, i) => (args[i - 1] === '--override' ? a : null))
  .filter(Boolean)
  .map((spec) => {
    const [point, fields] = spec.split(':');
    const o = { point: Number(point) };
    for (const kv of (fields ?? '').split(',').filter(Boolean)) {
      const [k, v] = kv.split('=');
      o[k.trim()] = Number(v);
    }
    return o;
  });

const res = await fetch(`${base}/admin/riders/${riderId}/route-dry-run`, {
  method: 'POST',
  headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
  body: JSON.stringify({ overrides, refixRoute: args.includes('--refix') }),
});
const d = await res.json();
if (!res.ok) {
  console.error(`HTTP ${res.status}`, d);
  process.exit(1);
}
if (args.includes('--json')) {
  console.log(JSON.stringify(d, null, 2));
  process.exit(0);
}
if (!d.ok) {
  console.log(`No call today: ${d.reason}`);
  process.exit(0);
}

/** "2026-12-02T10:00" (Open-Meteo labels a preceding-hour value by its end) → "09-10". */
const rainHour = (label) => {
  if (!label) return '-';
  const h = Number(label.slice(11, 13));
  return `${String((h + 23) % 24).padStart(2, '0')}-${String(h).padStart(2, '0')}`;
};
const fmt = (v, unit = '') => (v === null || v === undefined ? '-' : `${Math.round(v * 10) / 10}${unit}`);
console.log(`Day ${d.dayKey} | leaving ${d.leavingTime} | call ${d.callTime}`);
console.log(`Home:   ${d.home?.formattedAddress ?? '-'} (${d.home?.latitude}, ${d.home?.longitude})`);
console.log(`Office: ${d.office?.formattedAddress ?? '- (no destination: location-only call)'}${d.office ? ` (${d.office.latitude}, ${d.office.longitude})` : ''}`);
const r = d.route;
console.log(
  r
    ? `Route:  ${r.status} via ${r.provider} ${r.profile}${r.status === 'ok' ? `, ${Math.round(r.durationSec / 60)} min, ${(r.distanceMeters / 1000).toFixed(1)} km, ${r.points.length} points, fixed ${r.computedAt}` : `: ${r.error}`}`
    : 'Route:  none stored',
);
const rep = d.routeReport;
if (!rep?.used) {
  console.log(`\nRoute weather NOT used (${rep?.reason}). Location-only advice: ${d.advice.kind}`);
} else {
  console.log(`\nDeparture ${rep.departureDay} ${rep.leavingTime} | route: ${rep.provider}\n`);
  const rows = rep.points.map((p) => [
    `${p.index}${p.overridden ? '*' : ''}`,
    p.locality ?? p.point?.locality ?? '?',
    `+${p.offsetMin ?? p.point?.offsetMin}m`,
    p.arrivalTime,
    p.forecastHour.slice(11),
    rainHour(p.periodHour),
    fmt(p.weather?.precipitationProbability, '%'),
    fmt(p.weather?.precipitationMm, 'mm'),
    fmt(p.weather?.weatherCode),
    fmt(p.weather?.apparentTemperatureC, '°'),
    fmt(p.weather?.windGustsKmh, 'kmh'),
    fmt(p.weather?.visibilityM, 'm'),
    fmt(p.weather?.uvIndex),
    p.issues.join(',') || 'ok',
  ]);
  const head = ['#', 'locality', 'offset', 'arrive', 'instant', 'rain hr', 'rain%', 'rain', 'code', 'feels', 'gust', 'vis', 'uv', 'flagged'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((row) => String(row[i]).length)));
  const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join('  ');
  console.log(line(head));
  for (const row of rows) console.log(line(row));
  if (rep.points.some((p) => p.overridden)) console.log('* = fake weather (override)');
  if (rep.ignoredOverrides?.length) console.log(`! override ignored: this route has no point ${rep.ignoredOverrides.join(', ')} (points 0-${rep.points.length - 1})`);
  console.log(`\nSegments: ${rep.segments.length ? rep.segments.map((s) => `${s.issue} ${s.fromLocality}→${s.toLocality} ${s.fromTime}-${s.toTime}`).join(' | ') : 'none'}`);
  console.log(`Spoken:   ${rep.spoken.length ? rep.spoken.map((s) => `${s.issue} ${s.fromLocality}→${s.toLocality}`).join(' | ') : 'none (route clear)'}`);
  console.log(`Return-ride rain (existing logic): ${d.advice.returnRain ? `${d.advice.returnRain.startHour}:00-${d.advice.returnRain.endHour}:00` : 'none'}`);
}
console.log(`\nScript:\n${d.script.fullText}`);
