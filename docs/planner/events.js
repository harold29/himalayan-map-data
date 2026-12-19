// Web planner, part 3 (docs/web-planner.md): the events on the map and "Along this trip", with the phone's rules
// (RideCore LiveEvents.swift, RoadStatusPlacement.swift, OfficialWarnings.swift). No browser code; tested with
// `node --test web/planner/tests`.
import { distanceKm, locate } from "./plan.js";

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
export function alongTrip(line, { events = [], stretches = [], warnings = [] }, now = new Date()) {
  if (!line || line.length < 2) return { road: [], crime: [] };
  const road = [], crime = [];
  for (const e of events) {
    if (!isActive(e, now)) continue;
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
