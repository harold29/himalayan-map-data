// Web planner, part 3 (docs/web-planner.md): the events on the map and "Along this trip", with the phone's rules
// (RideCore LiveEvents.swift, RoadStatusPlacement.swift, OfficialWarnings.swift). No browser code; tested with
// `node --test web/planner/tests`.
import { distanceKm, locate } from "./plan.js?v=20261219c";

export const KINDS = {
  closure: "Road closed", crash: "Crash", flood: "Flooding", snow_ice: "Snow or ice", fire_smoke: "Fire or smoke",
  protest: "Protest", roadworks: "Roadworks", other: "Other", crime: "Robbery reported",
};

/** The phone's colours (H1): amber for spoken (Level 2) events, blue for the rest; crime in its own violet. */
export const COLOURS = { important: "#F5A623", advisory: "#4A90E2", crime: "#9B59B6", closed: "#E53935", problem: "#F5A623" };

/** Road events whose last report is older than this are hidden (Harold 2026-12-12), as on the phone. */
export const ROAD_MAX_AGE_HOURS = 72;
/** L11: an event counts for a route when the line passes within its radius plus this margin. */
export const EVENT_MARGIN_KM = 2;
/** Vialidad: an end within this distance of the route counts as on it. */
export const VIALIDAD_ON_ROUTE_KM = 15;
/** A traced stretch is on the route when two of its ends and middle are this close to the line (km). */
export const STRETCH_ON_ROUTE_KM = 0.15;
/** Crime reports listed along a trip within this distance (they never count as road problems). */
export const CRIME_NEAR_KM = 5;

/** L11: Level 2 when official or likely and not roadworks; crime is info only. */
export function eventLevel(e) {
  if (e.kind === "crime") return "info";
  return ["official", "likely"].includes(e.confidence) && e.kind !== "roadworks" ? "important" : "advisory";
}

export function eventColour(e) {
  return e.kind === "crime" ? COLOURS.crime : eventLevel(e) === "important" ? COLOURS.important : COLOURS.advisory;
}

/** In force: not ended, not expired, road events reported in the last 72 h; crime lasts until it expires. */
export function isActive(e, now = new Date()) {
  if (e.status === "ended" || now >= new Date(e.expires_at)) return false;
  // Events with times from the article last until their last window, however old the report.
  const end = windowsEnd(e);
  if (end !== null) return now.getTime() < end;
  return e.kind === "crime" || now - new Date(e.last_report_at) <= ROAD_MAX_AGE_HOURS * 3600_000;
}

/** A circle as a GeoJSON ring of [lon, lat] (for the radius ring around each event). */
export function circle(lon, lat, radiusKm, steps = 48) {
  const ring = [];
  const dLat = radiusKm / 111.32;
  const dLon = radiusKm / (111.32 * Math.cos((lat * Math.PI) / 180));
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * 2 * Math.PI;
    ring.push([lon + dLon * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return ring;
}

export function vialidadColour(stretch) {
  return stretch.status === "closed" ? COLOURS.closed : COLOURS.problem;
}

export const VIALIDAD_LABELS = { closed: "Closed", partialClosure: "Partly closed", restricted: "Restricted" };
export const SMN_COLOURS = { red: "#E53935", orange: "#FB8C00", yellow: "#FDD835", unknown: "#FDD835" };

/** Ray casting; ring of [lon, lat]. */
export function inRing(point, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > point[1]) !== (yj > point[1]) && point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Everything along a trip line ([lon, lat] pairs), in route order:
 * road events whose area the line passes (radius + 2 km), Vialidad problems with both placed ends within 15 km,
 * SMN warnings the line enters, and crime reports within 5 km (listed apart, never road problems).
 */
export function alongTrip(line, { events = [], stretches = [], warnings = [] }, now = new Date(), decodeLine = null) {
  if (!line || line.length < 2) return { road: [], crime: [] };
  const road = [], crime = [];
  for (const e of events) {
    if (!isActive(e, now)) continue;
    // Events with traced stretches count only where a stretch's line is on the route.
    const traced = (e.details?.stretches ?? []).filter((s) => s.line && decodeLine);
    if (traced.length) {
      for (const s of traced) {
        const pts = decodeLine(s.line);
        const mid = pts[Math.floor(pts.length / 2)];
        const spots = [pts[0], mid, pts.at(-1)].map((p) => locate(p, line));
        const on = spots.filter((x) => x && x.offKm <= STRETCH_ON_ROUTE_KM);
        if (on.length >= 2) road.push({ type: "stretch", item: { event: e, stretch: s }, km: Math.min(...on.map((x) => x.km)), offKm: 0 });
      }
      continue;
    }
    const spot = locate([e.lon, e.lat], line);
    if (!spot) continue;
    if (e.kind === "crime") {
      if (spot.offKm <= CRIME_NEAR_KM) crime.push({ type: "event", item: e, km: spot.km, offKm: spot.offKm });
    } else if (spot.offKm <= e.radius_km + EVENT_MARGIN_KM) {
      road.push({ type: "event", item: e, km: spot.km, offKm: spot.offKm });
    }
  }
  for (const s of stretches) {
    const ends = [s.from, s.to].filter(Boolean).map((p) => locate([p.lon, p.lat], line));
    if (!ends.length || ends.length !== [s.from, s.to].filter(Boolean).length) continue;
    if (ends.some((spot) => !spot || spot.offKm > VIALIDAD_ON_ROUTE_KM)) continue;
    road.push({ type: "vialidad", item: s, km: Math.min(...ends.map((x) => x.km)), offKm: Math.min(...ends.map((x) => x.offKm)) });
  }
  for (const w of warnings) {
    let km = null, along = 0;
    for (let i = 0; i < line.length; i++) {
      if (i) along += distanceKm(line[i - 1], line[i]);
      if (w.polygons.some((ring) => inRing(line[i], ring))) { km = along; break; }
    }
    if (km != null) road.push({ type: "smn", item: w, km, offKm: 0 });
  }
  const byKm = (a, b) => a.km - b.km;
  return { road: road.sort(byKm), crime: crime.sort(byKm) };
}

/** Towns for the town-reports function from a plan's stops (name and province from the place search). */
export function townsForReports(plan) {
  const seen = new Set();
  const towns = [];
  for (const s of plan.stops) {
    if (s.kind !== "stop" || !s.name || !s.province) continue;
    const key = `${s.name}|${s.province}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    towns.push({ id: `web-${key}`.slice(0, 100), name: s.name.slice(0, 80), province: s.province.slice(0, 60), size: s.size ?? "t" });
  }
  return towns.slice(0, 10);
}

// ---------- Exact stretches (live_event.details, read from the article by live-events) ----------

/** Where a stretch stands at `at`: active, upcoming, done, or always (no times given). Same rule as the server's. */
export function stretchState(stretch, at = new Date()) {
  const t = at.getTime();
  const ws = (stretch.windows ?? []).slice().sort((a, b) => a.start.localeCompare(b.start));
  if (!ws.length) return { state: "always", window: null };
  for (const w of ws) {
    const start = Date.parse(w.start), end = w.end ? Date.parse(w.end) : Infinity;
    if (t >= start && t < end) return { state: "active", window: w };
    if (t < start) return { state: "upcoming", window: w };
  }
  return { state: "done", window: ws.at(-1) };
}

/** When the event's last time window ends (ms), Infinity when one is open-ended, null without windows. */
export function windowsEnd(e) {
  let last = null;
  for (const s of e.details?.stretches ?? []) for (const w of s.windows ?? []) {
    const end = w.end ? Date.parse(w.end) : Infinity;
    if (last === null || end > last) last = end;
  }
  return last;
}

export const STRETCH_COLOURS = { closed: "#E53935", partial: "#F5A623", detour: "#F5A623", idle: "#9aa3ad" };
export const SEVERITY_LABELS = { closed: "Closed", partial: "Lanes closed", detour: "Detour" };

/** Line features for every stretch with a line that isn't over, coloured by its state now. */
export function stretchFeatures(events, now = new Date(), decode) {
  const out = [];
  for (const e of events) {
    for (const [i, s] of (e.details?.stretches ?? []).entries()) {
      if (!s.line) continue;
      const { state } = stretchState(s, now);
      if (state === "done") continue;
      const live = state === "active" || state === "always";
      out.push({
        type: "Feature",
        properties: { layer: "stretch", eventId: e.id, index: i, state, colour: live ? STRETCH_COLOURS[s.severity] ?? STRETCH_COLOURS.partial : STRETCH_COLOURS.idle },
        geometry: { type: "LineString", coordinates: decode(s.line, 6) },
      });
    }
  }
  return out;
}

/** "Sat 19 22:00–Sun 20 08:00" in Argentina time. */
export function windowText(w) {
  if (!w) return "";
  const fmt = (iso) => {
    const d = new Date(Date.parse(iso) - 3 * 3_600_000);
    return { day: `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]} ${d.getUTCDate()}`, time: d.toISOString().slice(11, 16) };
  };
  const a = fmt(w.start);
  if (!w.end) return `from ${a.day} ${a.time}`;
  const b = fmt(w.end);
  return a.day === b.day ? `${a.day} ${a.time}–${b.time}` : `${a.day} ${a.time}–${b.day} ${b.time}`;
}
