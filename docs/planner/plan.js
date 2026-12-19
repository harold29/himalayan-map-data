// Web planner (docs/web-planner.md): the plan and the route preview, with no browser or map code, so it is tested
// with `node --test web/planner/tests`. The plan JSON is the one RideCore's WebTripPlan reads (same fixture:
// Packages/RideCore/Tests/RideCoreTests/Fixtures/web-trip-plan.json). Rules mirror RideCore Routing.swift.

/** R3: the four road types and their Valhalla motorcycle costing options, as on the phone. */
export const PROFILES = {
  fast: { label: "Fast", costing: { use_highways: 1.0, use_trails: 0.0, exclude_unpaved: true } },
  scenic: { label: "Scenic", costing: { use_highways: 0.2, use_trails: 0.0, use_tolls: 0.5, exclude_unpaved: true } },
  gravelOK: { label: "Gravel OK", costing: { use_highways: 0.5, use_trails: 0.5 } },
  noGravel: { label: "No gravel", costing: { use_highways: 0.5, use_trails: 0.0, exclude_unpaved: true } },
};

export const PURPOSES = { "": "—", fuel: "Fuel", rest: "Rest", lunch: "Lunch" };

/** Trip ETAs defaults (Settings › Trip times on the phone): minutes per purpose, a stop without one is a rest. */
export const STOP_MINUTES = { fuel: 15, rest: 20, lunch: 45 };

export const uuid = () => crypto.randomUUID();

export function newPlan(profile = "noGravel") {
  return { profile, avoid: { tolls: false, highways: false, cameras: false }, dayProfiles: {}, stops: [] };
}

/** `province` and `size` (c/t/v/h) come from the place search, for town reports; the phone ignores them. */
export function newStop(lat, lon, name = null, place = {}) {
  return {
    id: uuid(), lat: round6(lat), lon: round6(lon), name, kind: "stop", overnight: false, purpose: null, stopMinutes: null,
    province: place.province ?? null, size: place.size ?? null,
  };
}

const round6 = (x) => Math.round(x * 1e6) / 1e6;

/** A plan read from the database, with every field present (the phone may leave defaults out). */
export function normalisePlan(plan) {
  const p = plan ?? {};
  return {
    profile: PROFILES[p.profile] ? p.profile : "noGravel",
    avoid: { tolls: !!p.avoid?.tolls, highways: !!p.avoid?.highways, cameras: !!p.avoid?.cameras },
    dayProfiles: Object.fromEntries(Object.entries(p.dayProfiles ?? {}).filter(([k, v]) => /^\d+$/.test(k) && PROFILES[v])),
    stops: (p.stops ?? []).map((s) => ({
      id: String(s.id).toLowerCase(), lat: s.lat, lon: s.lon, name: s.name ?? null, kind: s.kind === "via" ? "via" : "stop",
      overnight: !!s.overnight, purpose: s.purpose ?? null, stopMinutes: s.stopMinutes ?? null,
      province: s.province ?? null, size: s.size ?? null,
    })),
  };
}

/** Stops grouped by day, as RoutePlan.days: each day ends at a night stop; days share their boundary stop. */
export function days(plan) {
  const stops = plan.stops;
  if (!stops.length) return [];
  const out = [];
  let current = [];
  stops.forEach((s, i) => {
    current.push(s);
    if (s.overnight && i > 0 && i < stops.length - 1) {
      out.push(current);
      current = [s];
    }
  });
  if (current.length > 1 || !out.length) out.push(current);
  return out;
}

/** One router request per day with that day's road type (RoutePlan.requests). */
export function requests(plan) {
  return days(plan).map((stops, i) => ({ day: i, stops, profile: plan.dayProfiles[String(i)] ?? plan.profile, avoid: plan.avoid }))
    .filter((r) => r.stops.length >= 2);
}

/** Costing options with the avoids on top: tolls → use_tolls 0, highways → use_highways 0. */
export function costing(profile, avoid) {
  const options = { ...PROFILES[profile].costing };
  if (avoid?.tolls) options.use_tolls = 0.0;
  if (avoid?.highways) options.use_highways = 0.0;
  return options;
}

/** The Valhalla `route` request body (RouteRequest.valhallaJSON). Cameras are avoided by the phone, which has them. */
export function valhallaBody(request) {
  const n = request.stops.length;
  return {
    locations: request.stops.map((s, i) => {
      const location = { lat: s.lat, lon: s.lon, type: s.kind === "via" && i > 0 && i < n - 1 ? "through" : "break" };
      if (s.name) location.name = s.name;
      return location;
    }),
    costing: "motorcycle",
    costing_options: { motorcycle: costing(request.profile, request.avoid) },
    units: "kilometers",
    language: "es-ES",
    directions_type: "none",
  };
}

/** Valhalla's answer: one line per leg ([lon, lat] pairs), km and seconds. */
export function readValhalla(answer) {
  const legs = (answer?.trip?.legs ?? []).map((leg) => ({
    line: decodePolyline(leg.shape ?? "", 6), km: leg.summary?.length ?? 0, seconds: leg.summary?.time ?? 0,
  }));
  return { legs, km: legs.reduce((a, l) => a + l.km, 0), seconds: legs.reduce((a, l) => a + l.seconds, 0) };
}

/** Google's encoded polyline → [[lon, lat], …] (Valhalla and the phone use precision 6). */
export function decodePolyline(text, precision = 6) {
  const factor = 10 ** precision;
  const out = [];
  let index = 0, lat = 0, lon = 0;
  while (index < text.length) {
    for (const which of [0, 1]) {
      let result = 0, shift = 0, byte;
      do {
        byte = text.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20 && index < text.length);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += delta; else lon += delta;
    }
    out.push([lon / factor, lat / factor]);
  }
  return out;
}

/** Straight lines between stops: the sketch shown when no router answers ("not routed"). */
export function straightLegs(plan) {
  return requests(plan).map((r) => ({ day: r.day, line: r.stops.map((s) => [s.lon, s.lat]), km: lineKm(r.stops.map((s) => [s.lon, s.lat])), seconds: null, routed: false }));
}

// ---------- Geometry ([lon, lat] pairs) ----------

const R = 6_371_008.8;
const rad = (d) => (d * Math.PI) / 180;

export function distanceKm(a, b) {
  const dLat = rad(b[1] - a[1]), dLon = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return (2 * R * Math.asin(Math.min(1, Math.sqrt(h)))) / 1000;
}

export const lineKm = (line) => line.reduce((sum, p, i) => (i ? sum + distanceKm(line[i - 1], p) : 0), 0);

/** Where a point meets a line: km along it and km off it (flat projection around the point, as Geo.distance). */
export function locate(point, line) {
  if (line.length < 2) return null;
  const cosLat = Math.cos(rad(point[1]));
  const project = (c) => [rad(c[0] - point[0]) * cosLat * R, rad(c[1] - point[1]) * R];
  let best = null, along = 0;
  for (let i = 1; i < line.length; i++) {
    const a = project(line[i - 1]), b = project(line[i]);
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.min(1, Math.max(0, -(a[0] * dx + a[1] * dy) / len2)) : 0;
    const off = Math.hypot(a[0] + dx * t, a[1] + dy * t) / 1000;
    const segKm = distanceKm(line[i - 1], line[i]);
    if (!best || off < best.offKm) best = { km: along + segKm * t, offKm: off };
    along += segKm;
  }
  return best;
}

// ---------- Saving ----------

/** "2026-12-27" or null. */
export const validDay = (text) => (/^\d{4}-\d{2}-\d{2}$/.test(text ?? "") ? text : null);

/** What's wrong with the plan for saving, or null. */
export function saveProblem(name, plan) {
  if (!name.trim()) return "Give the trip a name.";
  if (name.trim().length > 120) return "The name is too long (120 characters at most).";
  if (plan.stops.filter((s) => s.kind === "stop").length < 2) return "Add a start and at least one more stop.";
  if (plan.stops[0].kind === "via" || plan.stops.at(-1).kind === "via") return "The first and last points must be stops, not via points.";
  return null;
}

/** The row to upsert: a new revision written by the web (W7). The phone routes it and fills `routed`. */
export function rowForSave({ id, name, startDate, status, plan, previousRev }) {
  return {
    id, name: name.trim(), start_date: validDay(startDate), status: status === "active" ? "active" : status ?? "draft",
    plan, plan_rev: (previousRev ?? 0) + 1, plan_updated_at: new Date().toISOString(), plan_updated_by: "web",
    deleted_at: null,
  };
}

/** The phone has routed this revision of the plan. */
export const isRoutedCurrent = (row) => !!row?.routed && row.routed.rev >= row.plan_rev;

/** "5 h 20 min", "45 min". */
export function hoursMinutes(seconds) {
  if (seconds == null) return "";
  const m = Math.round(seconds / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}

/** Moves the item at `index` by `by` places (−1 up, +1 down). */
export function move(list, index, by) {
  const to = index + by;
  if (to < 0 || to >= list.length) return list;
  const copy = list.slice();
  [copy[index], copy[to]] = [copy[to], copy[index]];
  return copy;
}

// ---------- What each point is (one menu per stop) ----------

/** The menu of a stop: what it is, mapped onto the plan's kind / purpose / overnight (what the phone reads). */
export const ROLES = {
  start: "Start", finish: "Finish", stop: "Stop", fuel: "Fuel stop", rest: "Rest", lunch: "Lunch", night: "Overnight",
  via: "Via (road only)",
};

/** The role a stop has now. The first point is always the start and the last the finish. */
export function roleOf(stops, i) {
  if (i === 0) return "start";
  if (i === stops.length - 1) return "finish";
  const s = stops[i];
  if (s.kind === "via") return "via";
  if (s.overnight) return "night";
  return s.purpose ?? "stop";
}

/**
 * The stops with stop `i` given `role`. "start" and "finish" move it to the front or the end (the old start or
 * finish becomes a plain stop); the others set kind, purpose and overnight. Returns a new list.
 */
export function applyRole(stops, i, role) {
  const list = stops.map((s) => ({ ...s }));
  const plain = (s) => Object.assign(s, { kind: "stop", overnight: false, purpose: null });
  if (role === "start" || role === "finish") {
    const [item] = list.splice(i, 1);
    plain(item);
    if (role === "start") list.unshift(item); else list.push(item);
    for (let j = 1; j < list.length - 1; j++) if (list[j].kind === "via" && (j === 0 || j === list.length - 1)) plain(list[j]);
    plain(list[0]); plain(list.at(-1));
    list[0].overnight = false;
    return list;
  }
  const s = list[i];
  if (role === "via") Object.assign(s, { kind: "via", overnight: false, purpose: null, stopMinutes: null });
  else if (role === "night") Object.assign(s, { kind: "stop", overnight: true, purpose: null });
  else Object.assign(s, { kind: "stop", overnight: false, purpose: role === "stop" ? null : role });
  return list;
}
