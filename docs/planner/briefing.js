// Web planner, part 4: the trip briefing (what's on the road, weather and wind at the time you pass, tolls, cameras,
// fuel, coverage) and suggested stops, from the preview line and the map layers. Rules follow the phone where it has
// them (RideCore CheckpointSuggestions: fuel before the range runs out, lunch 12:30–14:00, a rest every 2 h, stop
// before dark). No browser code; tested with `node --test web/planner/tests/*.test.mjs`.
import { distanceKm, locate } from "./plan.js?v=20261219c";

/** Default usable range: Himalayan 450, 17 L tank, keep 3 L in reserve, about 3.7 L/100 km (editable on the page). */
export const DEFAULT_RANGE_KM = 350;
/** Plan a fuel stop once this share of the range is used, as the phone's fuel card does (margin for wind and hills). */
export const FUEL_SHARE = 0.8;
export const REST_EVERY_SECONDS = 2 * 3600;
export const LUNCH = { from: 12.5, to: 14 };   // hours, local time
/** Stop riding this long before sunset (dusk, animals on the road). */
export const DARK_MARGIN_MIN = 30;
/** A point counts as on the route when it is this close to the line (km). */
export const ON_ROUTE_KM = { toll: 0.3, camera: 0.08, fuel: 1.5, town: 4, lodging: 2, mechanic: 2 };
/** A coverage gap worth a check-in before it (km). */
export const COVERAGE_GAP_KM = 30;
/** Wind: gusts at or above these (km/h) are worth a warning on a light bike. */
export const WIND = { strong: 50, severe: 70 };

/** Points (GeoJSON features with Point geometry) near a line ([lon, lat] pairs), with km along it, in route order. */
export function nearLine(features, line, maxOffKm) {
  if (!line || line.length < 2) return [];
  const pad = maxOffKm / 100 + 0.01;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of line) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const out = [];
  for (const f of features) {
    const [x, y] = f.geometry?.coordinates ?? [];
    if (!(x >= minX - pad && x <= maxX + pad && y >= minY - pad && y <= maxY + pad)) continue;
    const spot = locate([x, y], line);
    if (spot && spot.offKm <= maxOffKm) out.push({ f, km: spot.km, offKm: spot.offKm });
  }
  return out.sort((a, b) => a.km - b.km);
}

/** The line with points at least `stepKm` apart (always keeps the ends), for fast checks on long routes. */
export function thin(line, stepKm = 0.5) {
  if (line.length < 3) return line.slice();
  const out = [line[0]];
  for (let i = 1; i < line.length - 1; i++) if (distanceKm(out.at(-1), line[i]) >= stepKm) out.push(line[i]);
  out.push(line.at(-1));
  return out;
}

/** Points every `everyKm` along the line: [{ km, lon, lat }], first and last included. */
export function samples(line, everyKm) {
  if (!line || line.length < 2) return [];
  const out = [{ km: 0, lon: line[0][0], lat: line[0][1] }];
  let along = 0, next = everyKm;
  for (let i = 1; i < line.length; i++) {
    const seg = distanceKm(line[i - 1], line[i]);
    while (seg > 0 && along + seg >= next) {
      const t = (next - along) / seg;
      out.push({ km: next, lon: line[i - 1][0] + (line[i][0] - line[i - 1][0]) * t, lat: line[i - 1][1] + (line[i][1] - line[i - 1][1]) * t });
      next += everyKm;
    }
    along += seg;
  }
  if (along - out.at(-1).km > everyKm / 4) out.push({ km: along, lon: line.at(-1)[0], lat: line.at(-1)[1] });
  return out;
}

/** The longest stretch with none of `kms` (sorted), from 0 to totalKm: { fromKm, toKm, km }. */
export function longestGap(kms, totalKm) {
  let best = { fromKm: 0, toKm: totalKm, km: totalKm }, last = 0, found = false;
  for (const k of [...kms, totalKm]) {
    if (!found || k - last > best.km) { best = { fromKm: last, toKm: k, km: k - last }; found = true; }
    last = Math.max(last, k);
  }
  return best;
}

/** Every stretch longer than `minKm` with none of `kms`. */
export function gaps(kms, totalKm, minKm) {
  const out = [];
  let last = 0;
  for (const k of [...kms, totalKm]) {
    if (k - last > minKm) out.push({ fromKm: last, toKm: k, km: k - last });
    last = Math.max(last, k);
  }
  return out;
}

/**
 * The clock along the trip. `legs` are the days ([{ km, seconds }]); day i starts at `depart` ("08:00") on
 * startDate + i, in Argentina time (UTC−3, no daylight saving). Returns a function km → Date (or null without a date).
 */
export function clock(legs, startDate, depart = "08:00") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate ?? "") || !legs.length) return () => null;
  const [h, m] = depart.split(":").map(Number);
  const day0 = Date.parse(`${startDate}T00:00:00-03:00`) + (h * 60 + m) * 60_000;
  return (km) => {
    let start = 0;
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      if (km <= start + leg.km || i === legs.length - 1) {
        const share = leg.km > 0 ? Math.min(1, Math.max(0, (km - start) / leg.km)) : 0;
        return new Date(day0 + i * 86_400_000 + share * (leg.seconds ?? leg.km * 60) * 1000);
      }
      start += leg.km;
    }
    return null;
  };
}

/** Local hours (Argentina, UTC−3) of a Date, as a decimal: 13.5 = 13:30. */
export const localHours = (date) => (((date.getTime() / 3_600_000 - 3) % 24) + 24) % 24;

/** "13:30" in Argentina time. */
export function hhmm(date) {
  if (!date) return "";
  const h = localHours(date);
  const mins = Math.round(h * 60) % (24 * 60);
  return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
}

/** Sunset (NOAA's simple formula, within a couple of minutes) for a day ("2026-12-20") and place. */
export function sunset(day, lat, lon) {
  const date = new Date(`${day}T12:00:00Z`);
  const n = Math.round((date - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86_400_000) + 1;
  const g = (2 * Math.PI / 365) * (n - 1);
  const eq = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g)
    - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const phi = (lat * Math.PI) / 180;
  const cosH = (Math.cos((90.833 * Math.PI) / 180) - Math.sin(phi) * Math.sin(decl)) / (Math.cos(phi) * Math.cos(decl));
  if (cosH < -1 || cosH > 1) return null;
  const ha = (Math.acos(cosH) * 180) / Math.PI;
  const minutesUtc = 720 - 4 * (lon - ha) - eq;
  return new Date(Date.parse(`${day}T00:00:00Z`) + minutesUtc * 60_000);
}

/** Compass point for a wind direction (where it blows from). */
export function compass(deg) {
  return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}

/** Bearing of the route (degrees, 0 = north) around km `km`. */
export function bearingAt(line, km) {
  let along = 0;
  for (let i = 1; i < line.length; i++) {
    const seg = distanceKm(line[i - 1], line[i]);
    if (along + seg >= km || i === line.length - 1) {
      const a = line[Math.max(0, i - 3)], b = line[Math.min(line.length - 1, i + 3)];
      const y = Math.sin(((b[0] - a[0]) * Math.PI) / 180) * Math.cos((b[1] * Math.PI) / 180);
      const x = Math.cos((a[1] * Math.PI) / 180) * Math.sin((b[1] * Math.PI) / 180)
        - Math.sin((a[1] * Math.PI) / 180) * Math.cos((b[1] * Math.PI) / 180) * Math.cos(((b[0] - a[0]) * Math.PI) / 180);
      return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
    }
    along += seg;
  }
  return 0;
}

/** How the wind meets the rider: "headwind", "tailwind" or "crosswind". `from` = where the wind comes from. */
export function windSide(routeBearing, from) {
  const d = Math.abs(((from - routeBearing + 540) % 360) - 180);   // 0 = wind from straight ahead
  return d <= 45 ? "headwind" : d >= 135 ? "tailwind" : "crosswind";
}

export function windLevel(gustKmh) {
  return gustKmh >= WIND.severe ? "severe" : gustKmh >= WIND.strong ? "strong" : "ok";
}

/** The Open-Meteo hour nearest `date` from one location's `hourly` block (times in UTC, "2026-12-20T13:00"). */
export function pickHour(hourly, date) {
  if (!hourly?.time?.length || !date) return null;
  const target = date.getTime();
  let best = -1, bestDiff = Infinity;
  hourly.time.forEach((t, i) => {
    const diff = Math.abs(Date.parse(`${t}:00Z`) - target);
    if (diff < bestDiff) { bestDiff = diff; best = i; }
  });
  if (bestDiff > 90 * 60_000) return null;   // outside the forecast
  const v = (k) => hourly[k]?.[best] ?? null;
  return {
    temp: v("temperature_2m"), rain: v("precipitation_probability"), mm: v("precipitation"), wind: v("wind_speed_10m"),
    gust: v("wind_gusts_10m"), from: v("wind_direction_10m"), code: v("weather_code"),
  };
}

/** WMO weather codes in a few words. */
export function sky(code) {
  if (code == null) return "";
  if (code === 0) return "clear";
  if (code <= 2) return "partly cloudy";
  if (code === 3) return "cloudy";
  if (code <= 48) return "fog";
  if (code <= 57) return "drizzle";
  if (code <= 67) return "rain";
  if (code <= 77) return "snow";
  if (code <= 82) return "showers";
  if (code <= 86) return "snow showers";
  return "thunderstorms";
}

/**
 * Suggested stops along the trip, like the phone's checkpoints:
 * - fuel: the last station before FUEL_SHARE of the range is used since the last fill (start full);
 * - rest: every 2 h of riding, at the nearest town or station within 15 km;
 * - lunch: where the clock reaches 12:30–14:00, at a town or station;
 * - dark: a day that ends after sunset − 30 min gets a "stop before dark" with the last town before then;
 * - signal: a coverage gap over 30 km gets a "check in before" at its start.
 * Places are [{ km, name, kind }] in route order (kind "fuel" or "town"). Stops already planned within 10 km of a
 * suggestion (stopKms) make it unnecessary.
 */
export function suggestions({ totalKm, legs, at, rangeKm = DEFAULT_RANGE_KM, fuel = [], towns = [], stopKms = [], dayEnds = [], coverageGaps = [] }) {
  const out = [];
  const planned = (km) => stopKms.some((k) => Math.abs(k - km) <= 10);
  const placeNear = (km, list, within = 15) => {
    let best = null;
    for (const p of list) if (Math.abs(p.km - km) <= within && (!best || Math.abs(p.km - km) < Math.abs(best.km - km))) best = p;
    return best;
  };
  const any = [...fuel.map((f) => ({ ...f, kind: "fuel" })), ...towns.map((t) => ({ ...t, kind: "town" }))].sort((a, b) => a.km - b.km);

  // Fuel.
  let lastFill = 0;
  const reach = () => lastFill + rangeKm * FUEL_SHARE;
  while (reach() < totalKm) {
    const options = fuel.filter((f) => f.km > lastFill + 1 && f.km <= reach());
    if (!options.length) {
      out.push({ type: "fuelGap", km: lastFill, toKm: fuel.find((f) => f.km > lastFill + 1)?.km ?? totalKm });
      const next = fuel.find((f) => f.km > reach());
      if (!next) break;
      lastFill = next.km;
      continue;
    }
    const pick = options.at(-1);
    if (!planned(pick.km)) out.push({ type: "fuel", km: pick.km, name: pick.name, lon: pick.lon, lat: pick.lat });
    lastFill = pick.km;
  }

  // Rest every 2 h and lunch, day by day.
  let dayStart = 0;
  legs.forEach((leg, day) => {
    const kmPerSecond = leg.seconds ? leg.km / leg.seconds : 1 / 60;
    for (let t = REST_EVERY_SECONDS; t < (leg.seconds ?? leg.km * 60) - 1800; t += REST_EVERY_SECONDS) {
      const km = dayStart + t * kmPerSecond;
      if (planned(km)) continue;
      const p = placeNear(km, any);
      out.push({ type: "rest", km: p?.km ?? km, name: p?.name ?? null, lon: p?.lon, lat: p?.lat, day });
    }
    if (at) {
      const lunchKm = findKm(at, dayStart, dayStart + leg.km, (h) => h >= LUNCH.from);
      if (lunchKm != null && localHours(at(lunchKm)) <= LUNCH.to && lunchKm < dayStart + leg.km - 20 && !planned(lunchKm)) {
        const p = placeNear(lunchKm, towns, 25) ?? placeNear(lunchKm, any);
        out.push({ type: "lunch", km: p?.km ?? lunchKm, name: p?.name ?? null, lon: p?.lon, lat: p?.lat, day });
      }
      const end = dayEnds[day];
      if (end?.sunset) {
        const limit = new Date(end.sunset.getTime() - DARK_MARGIN_MIN * 60_000);
        const arrive = at(dayStart + leg.km);
        if (arrive && arrive > limit) {
          const darkKm = findKm(at, dayStart, dayStart + leg.km, (_h, d) => d > limit) ?? dayStart;
          const before = towns.filter((p) => p.km <= darkKm && p.km > dayStart).at(-1);
          out.push({ type: "dark", km: before?.km ?? darkKm, name: before?.name ?? null, lon: before?.lon, lat: before?.lat, day, arrive, sunset: end.sunset });
        }
      }
    }
    dayStart += leg.km;
  });

  // Signal.
  for (const g of coverageGaps) {
    if (g.km < COVERAGE_GAP_KM || g.fromKm < 5) continue;
    const p = placeNear(g.fromKm, any, 10);
    out.push({ type: "signal", km: p?.km ?? g.fromKm, name: p?.name ?? null, lon: p?.lon, lat: p?.lat, gapKm: g.km });
  }
  // A fuel or lunch stop near a rest is the rest.
  const breaks = out.filter((s) => s.type === "fuel" || s.type === "lunch");
  return out.filter((s) => s.type !== "rest" || !breaks.some((b) => Math.abs(b.km - s.km) <= 40)).sort((a, b) => a.km - b.km);
}

/** First km in [from, to] (1 km steps) where test(localHours, date) holds; null if none. */
function findKm(at, from, to, test) {
  for (let km = from; km <= to; km += 1) {
    const d = at(km);
    if (d && test(localHours(d), d)) return km;
  }
  return null;
}

/** Where a new stop at `km` goes in the plan's stop list (stops located on the line by km). */
export function insertIndex(stopKms, km) {
  let index = stopKms.length;
  for (let i = 1; i < stopKms.length; i++) if (km < stopKms[i]) { index = i; break; }
  return Math.max(1, Math.min(index, stopKms.length - 1 || 1));
}

/** The point `km` along the line ([lon, lat]). */
export function pointAt(line, km) {
  let along = 0;
  for (let i = 1; i < line.length; i++) {
    const seg = distanceKm(line[i - 1], line[i]);
    if (along + seg >= km) {
      const t = seg ? (km - along) / seg : 0;
      return [line[i - 1][0] + (line[i][0] - line[i - 1][0]) * t, line[i - 1][1] + (line[i][1] - line[i - 1][1]) * t];
    }
    along += seg;
  }
  return line.at(-1);
}

/**
 * Stretches of the route with no cell site in reach, from OpenCelliD sites (Point features with `r`, the estimated
 * range in metres). A site covers the part of the line within its range. Estimates: OpenCelliD maps where phones saw
 * a cell, so real coverage is often a bit wider; a gap here means "plan as if there's no signal".
 */
export function coverageGaps(sites, line, totalKm, minKm = COVERAGE_GAP_KM) {
  const spans = nearLine(sites, line, 10)
    .filter((x) => x.offKm * 1000 <= (x.f.properties.r ?? 2000))
    .map((x) => { const half = Math.sqrt(((x.f.properties.r ?? 2000) / 1000) ** 2 - x.offKm ** 2); return [x.km - half, x.km + half]; })
    .sort((a, b) => a[0] - b[0]);
  const out = [];
  let covered = 0;
  for (const [a, b] of spans) {
    if (a - covered > minKm) out.push({ fromKm: covered, toKm: a, km: a - covered });
    covered = Math.max(covered, b);
  }
  if (totalKm - covered > minKm) out.push({ fromKm: covered, toKm: totalKm, km: totalKm - covered });
  return out;
}

/** Toll booths near the route grouped into plazas: both directions and lanes within 1.5 km count once. */
export function tollPlazas(found) {
  const out = [];
  for (const x of found) {
    const name = (x.f.properties.n ?? "").replace(/\s+(ascendente|descendente|norte|sur|ida|vuelta)$/i, "").trim();
    const last = out.at(-1);
    if (last && x.km - last.km <= 1.5) { if (!last.name && name) last.name = name; continue; }
    out.push({ km: x.km, name, op: x.f.properties.op ?? "" });
  }
  return out;
}
