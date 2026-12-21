// Route library on the web planner (Phase 6, L7): reads and writes the Supabase table `route`, shared with the phone
// (RideCore WebRouteRow; same fixture: Packages/RideCore/Tests/RideCoreTests/Fixtures/web-route.json). No browser code;
// tested with `node --test web/planner/tests/*.test.mjs`.
import { decodePolyline, lineKm, uuid } from "./plan.js?v=20261219d";
import { inBbox } from "./area.js?v=20261219d";

/** Labels for the phone's quick tags (RideCore QuickTag). Unknown tags show as they are. */
export const TAG_LABELS = {
  curvy: "Curvy", scenic: "Scenic", gravel: "Gravel", fuelGap: "Fuel gap", windy: "Windy", goodFood: "Good food", avoid: "Avoid",
  tooMuchHighway: "Too much highway", greatCurves: "Great curves", badSurface: "Bad surface", tooLong: "Too long",
};

export const SOURCE_LABELS = {
  ride: "Ride", trip: "Trip", suggestion: "Planner suggestion", marker: "\"This road is good\"", history: "History", goTo: "Go to",
  web: "Web planner",
};

/** Tags offered when saving on the web (as on the phone's save sheet). */
export const SAVE_TAGS = ["curvy", "scenic", "gravel", "fuelGap", "windy", "goodFood", "avoid"];

/** A row from the database with its line decoded and every field present. */
export function normaliseRoute(row) {
  return {
    id: String(row.id).toLowerCase(), name: row.name ?? "", line: decodePolyline(row.polyline6 ?? "", 6), km: Number(row.km) || 0,
    tags: row.tags ?? [], source: row.source ?? "web", sourceDetail: row.source_detail ?? null, features: row.features ?? null,
    rating: row.rating ?? null, reviews: row.reviews ?? [], riddenAt: row.ridden_at ?? null, editedAt: row.edited_at ?? null,
  };
}

/**
 * The phone's RouteFilter, for the web: words in the name, tags or source; a box the route passes through; length;
 * paved only; curvy; minimum stars. Best rated first, then newest.
 */
export function filterRoutes(routes, f = {}) {
  const words = fold(f.text ?? "").split(/\s+/).filter(Boolean);
  return routes.filter((r) => {
    if (words.length) {
      const hay = fold([r.name, ...r.tags, ...r.tags.map((t) => TAG_LABELS[t] ?? ""), SOURCE_LABELS[r.source] ?? ""].join(" "));
      if (!words.every((w) => hay.includes(w))) return false;
    }
    if (f.bbox && !r.line.some((p) => inBbox(p, f.bbox))) return false;
    if (f.minKm != null && r.km < f.minKm) return false;
    if (f.maxKm != null && r.km > f.maxKm) return false;
    if (f.pavedOnly && ((r.features?.gravelShare ?? 0) > 0.02 || r.tags.includes("gravel"))) return false;
    if (f.curvy && !(r.tags.includes("curvy") || r.tags.includes("greatCurves") || (r.features?.curvature ?? 0) >= CURVY)) return false;
    if (f.minRating && (r.rating ?? 0) < f.minRating) return false;
    return true;
  }).sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || String(b.editedAt ?? "").localeCompare(String(a.editedAt ?? "")));
}

/** RouteFeatures.curvyThreshold on the phone (degrees of bends per km). */
export const CURVY = 35;

const fold = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

/** One line under the name: km, riding time, highway and gravel share when the phone has worked them out. */
export function routeFacts(r) {
  const out = [`${Math.round(r.km)} km`];
  const f = r.features;
  if (f) {
    const h = Math.floor(f.hours), m = Math.round((f.hours - h) * 60);
    out.push(`${h} h ${String(m).padStart(2, "0")}`, `${Math.round(f.highwayShare * 100)}% highway`, `${Math.round(f.gravelShare * 100)}% gravel`);
  }
  if (r.rating) out.push("★".repeat(r.rating));
  return out;
}

/** Google's encoded polyline from [[lon, lat], …]. */
export function encodePolyline(line, precision = 6) {
  const factor = 10 ** precision;
  let out = "", lastLat = 0, lastLon = 0;
  const put = (v) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) { out += String.fromCharCode((0x20 | (n & 0x1f)) + 63); n >>= 5; }
    out += String.fromCharCode(n + 63);
  };
  for (const [lon, lat] of line) {
    const la = Math.round(lat * factor), lo = Math.round(lon * factor);
    put(la - lastLat); put(lo - lastLon);
    lastLat = la; lastLon = lo;
  }
  return out;
}

/**
 * A new route saved on the web from the previewed line: no features (the phone works them out on its next sync and
 * writes them back). `edited_by: web` is what the phone reads.
 */
export function rowForNewRoute({ name, line, tags = [], detail = null, now = new Date() }) {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return { error: "Give the route a name." };
  if (!line || line.length < 2) return { error: "There's no route to save yet." };
  return {
    row: {
      id: uuid(), name: trimmed.slice(0, 160), polyline6: encodePolyline(thinLine(line)), km: Math.round(lineKm(line) * 10) / 10,
      tags, source: "web", source_detail: detail, edited_at: now.toISOString(), edited_by: "web",
    },
  };
}

/** Keeps the row small: at most ~3,000 points, the ends kept. */
export function thinLine(line, max = 3000) {
  if (line.length <= max) return line;
  const step = Math.ceil(line.length / max);
  const out = line.filter((_, i) => i % step === 0);
  if (out[out.length - 1] !== line[line.length - 1]) out.push(line[line.length - 1]);
  return out;
}

/** The table isn't there yet (migration not applied): PostgREST answers 42P01 or PGRST205. */
export const tableMissing = (error) => !!error && (error.code === "42P01" || error.code === "PGRST205" || /relation .*route.* does not exist|Could not find the table/i.test(error.message ?? ""));
