// "Select area" on the web planner's map: what is in a box right now (road news, Vialidad, SMN, weather, coverage,
// fuel, lodging, mechanics, tolls, cameras) and a GeoJSON download of it. No browser code; tested with
// `node --test web/planner/tests/*.test.mjs`.

/** bbox = [west, south, east, north]. */
export const inBbox = ([x, y], [w, s, e, n]) => x >= w && x <= e && y >= s && y <= n;

/** Width and height of the box in km. */
export function bboxKm([w, s, e, n]) {
  const midLat = ((s + n) / 2) * Math.PI / 180;
  return { width: Math.abs(e - w) * 111.32 * Math.cos(midLat), height: Math.abs(n - s) * 110.57 };
}

/** Normalises two corners into [west, south, east, north]. */
export const bboxFrom = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];

/** Point features inside the box. */
export const pointsIn = (features, bbox) => (features ?? []).filter((f) => f.geometry?.type === "Point" && inBbox(f.geometry.coordinates, bbox));

const R = 6371.0088;
function km(a, b) {
  const rad = Math.PI / 180, dLat = (b[1] - a[1]) * rad, dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Share of the box with an operator's signal (0–1), sampled on an n × n grid: a point is covered when a site is within
 * its reach (OpenCelliD range, at least `minReachM`). Sites just outside the box count too.
 */
export function coverageShare(sites, bbox, n = 24, minReachM = 3000) {
  const [w, s, e, nn] = bbox;
  const pad = 0.15;
  const near = sites.filter((f) => inBbox(f.geometry.coordinates, [w - pad, s - pad, e + pad, nn + pad]));
  if (!near.length) return 0;
  let covered = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const p = [w + ((i + 0.5) / n) * (e - w), s + ((j + 0.5) / n) * (nn - s)];
    if (near.some((f) => km(p, f.geometry.coordinates) * 1000 <= Math.max(minReachM, f.properties.r ?? 0))) covered++;
  }
  return covered / (n * n);
}

/** Polygons (rings of [lon, lat]) that touch the box: a corner of either inside the other. */
export function ringTouches(ring, bbox) {
  if (ring.some((p) => inBbox(p, bbox))) return true;
  const [w, s, e, n] = bbox;
  return [[w, s], [w, n], [e, s], [e, n], [(w + e) / 2, (s + n) / 2]].some((c) => inRing(c, ring));
}
function inRing(point, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > point[1]) !== (yj > point[1]) && point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** A line touches the box when one of its points is inside. */
export const lineTouches = (coords, bbox) => coords.some((p) => inBbox(p, bbox));

/**
 * One GeoJSON FeatureCollection with everything in the box, each feature tagged with `layer`, and the box and the
 * time it was taken in the collection's `properties` (kept by most map apps; ignored by the rest).
 */
export function areaGeoJSON(bbox, takenAt, parts) {
  const features = [];
  for (const [layer, list] of Object.entries(parts)) {
    for (const f of list ?? []) features.push({ type: "Feature", geometry: f.geometry, properties: { layer, ...cleanProps(f.properties) } });
  }
  features.push({ type: "Feature", properties: { layer: "area", takenAt }, geometry: { type: "Polygon", coordinates: [[[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]], [bbox[0], bbox[1]]]] } });
  return { type: "FeatureCollection", properties: { bbox, takenAt, source: "Himalayan web planner" }, features };
}

/** Flat properties only (objects become JSON text), so every GIS app can read them. */
function cleanProps(props) {
  const out = {};
  for (const [k, v] of Object.entries(props ?? {})) out[k] = v !== null && typeof v === "object" ? JSON.stringify(v) : v;
  return out;
}

/** "himalayan-area-2026-12-19-0412.geojson" in Argentina time. */
export function areaFileName(date = new Date()) {
  const d = new Date(date.getTime() - 3 * 3_600_000).toISOString();
  return `himalayan-area-${d.slice(0, 10)}-${d.slice(11, 13)}${d.slice(14, 16)}.geojson`;
}
