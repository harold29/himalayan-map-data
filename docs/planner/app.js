// Web planner (docs/web-planner.md). Static page on GitHub Pages: everything private sits behind Supabase sign-in and
// row-level security. Plans are saved to `trip_plan`; the phone routes them offline and writes back `routed`.
// Text from news, Vialidad and SMN is shown with textContent only (never as HTML).
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import {
  days, decodePolyline, hoursMinutes, isRoutedCurrent, lineKm, move, newPlan, newStop, normalisePlan, PROFILES, PURPOSES,
  readValhalla, requests, rowForSave, saveProblem, STOP_MINUTES, uuid, valhallaBody,
} from "./plan.js";
import {
  alongTrip, circle, eventColour, isActive, KINDS, SMN_COLOURS, townsForReports, vialidadColour, VIALIDAD_LABELS,
} from "./events.js";

const SUPABASE_URL = "https://zdvhtqefheyltnqmlpaq.supabase.co";
// Publishable key: meant to be public; every table is protected by row-level security.
const SUPABASE_KEY = "sb_publishable_z3Rx5nAlNetOcv0DRAgYxQ_DUPGv2cd";
const VALHALLA = "https://valhalla1.openstreetmap.de/route";
const PHOTON = "https://photon.komoot.io";
const STYLE = "https://tiles.openfreemap.org/styles/liberty";
const AR_BBOX = "-73.6,-55.1,-53.6,-21.7";
const EVENT_QUERY = "id,kind,route,place,province,lat,lon,radius_km,status,confidence,summary,sources,last_report_at,expires_at";

const db = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, detectSessionInUrl: true } });
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of children) if (child != null) node.append(child);
  return node;
};

const state = {
  rows: [],
  trip: null,       // { id, name, startDate, status, plan, previousRev, row }
  preview: null,    // { legs: [{day, line, km, seconds, routed}], error }
  data: { events: [], stretches: [], warnings: [] },
  layers: { events: true, vialidad: true, smn: true, crime: false, safety: false },
  markers: [],
  dirty: false,
};
let map;

// ---------- Sign-in ----------

async function start() {
  const { data } = await db.auth.getSession();
  db.auth.onAuthStateChange((_event, session) => show(session));
  show(data.session);
}

// undefined until the first answer, so "no session" (null) still shows the sign-in form.
let shown;
function show(session) {
  const id = session?.user?.id ?? null;
  if (id === shown) return;
  shown = id;
  $("signIn").hidden = !!session;
  $("app").hidden = !session;
  $("signOut").hidden = !session;
  $("who").textContent = session?.user?.email ?? "";
  if (session) openApp();
}

$("signInForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("email").value.trim();
  $("signInMessage").textContent = "Sending…";
  const { error } = await db.auth.signInWithOtp({
    email, options: { shouldCreateUser: false, emailRedirectTo: location.origin + location.pathname },
  });
  $("signInMessage").textContent = error
    ? `Couldn't send the link: ${error.message}. Is this the email you added on the phone (Settings › Web planner)?`
    : "Check your email and open the link in this browser.";
});
$("signOut").addEventListener("click", () => db.auth.signOut());

// ---------- App ----------

function openApp() {
  if (!map) setUpMap();
  loadTrips();
  loadEvents();
}

for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => selectTab(tab.dataset.tab));
}
function selectTab(name) {
  for (const t of document.querySelectorAll(".tab")) t.classList.toggle("active", t.dataset.tab === name);
  for (const body of document.querySelectorAll(".tabbody")) body.hidden = body.id !== `tab-${name}`;
}

// ---------- Trips ----------

async function loadTrips() {
  const { data, error } = await db.from("trip_plan").select("*").is("deleted_at", null).order("start_date", { ascending: false, nullsFirst: false });
  const list = $("tripList");
  list.replaceChildren();
  if (error) { list.append(el("p", { className: "muted", textContent: `Couldn't load trips: ${error.message}` })); return; }
  state.rows = data;
  if (!data.length) list.append(el("p", { className: "muted", textContent: "No trips yet. Plan one here, or open the app once so the phone's trips come up." }));
  for (const row of data) {
    const km = row.routed?.km;
    const badge = row.status === "active" ? el("span", { className: "badge ok", textContent: "riding" })
      : isRoutedCurrent(row) ? el("span", { className: "badge ok", textContent: "routed on phone ✓" })
        : el("span", { className: "badge wait", textContent: "waiting for the phone" });
    const card = el("div", { className: "card trip" },
      el("div", { className: "name", textContent: row.name }, badge),
      el("div", { className: "muted small", textContent: [row.start_date ?? "no date", row.status, km ? `${Math.round(km)} km` : null, row.plan_updated_by === "web" ? "saved on the web" : "from the phone"].filter(Boolean).join(" · ") }));
    card.addEventListener("click", () => openTrip(row));
    list.append(card);
  }
}

$("newTrip").addEventListener("click", () => {
  if (!confirmLeave()) return;
  state.trip = { id: uuid(), name: "", startDate: "", status: "planned", plan: newPlan(), previousRev: 0, row: null };
  state.dirty = false;
  renderPlan();
  selectTab("plan");
});

function openTrip(row) {
  if (!confirmLeave()) return;
  state.trip = { id: row.id, name: row.name, startDate: row.start_date ?? "", status: row.status, plan: normalisePlan(row.plan), previousRev: row.plan_rev, row };
  state.dirty = false;
  renderPlan();
  selectTab("plan");
  fitToPlan();
}

function confirmLeave() {
  return !state.dirty || confirm("You have unsaved changes on this trip. Leave without saving?");
}

window.addEventListener("beforeunload", (e) => { if (state.dirty) e.preventDefault(); });

// ---------- Plan editing ----------

const readOnly = () => state.trip?.status === "active";

for (const [key, value] of Object.entries(PROFILES)) $("profile").append(el("option", { value: key, textContent: value.label }));

function changed() {
  state.dirty = true;
  renderPlan();
  schedulePreview();
}

$("tripName").addEventListener("input", (e) => { state.trip.name = e.target.value; state.dirty = true; });
$("startDate").addEventListener("change", (e) => { state.trip.startDate = e.target.value; state.dirty = true; });
$("status").addEventListener("change", (e) => { state.trip.status = e.target.value; state.dirty = true; });
$("profile").addEventListener("change", (e) => { state.trip.plan.profile = e.target.value; changed(); });
for (const [id, key] of [["avoidTolls", "tolls"], ["avoidHighways", "highways"], ["avoidCameras", "cameras"]]) {
  $(id).addEventListener("change", (e) => { state.trip.plan.avoid[key] = e.target.checked; changed(); });
}

function renderPlan() {
  const t = state.trip;
  if (!t) return;
  const ro = readOnly();
  $("readOnly").hidden = !ro;
  $("tripName").value = t.name;
  $("startDate").value = t.startDate;
  $("status").value = t.status === "active" ? "planned" : t.status;
  $("profile").value = t.plan.profile;
  $("avoidTolls").checked = t.plan.avoid.tolls;
  $("avoidHighways").checked = t.plan.avoid.highways;
  $("avoidCameras").checked = t.plan.avoid.cameras;
  for (const id of ["tripName", "startDate", "status", "profile", "avoidTolls", "avoidHighways", "avoidCameras", "search", "save", "deleteTrip"]) $(id).disabled = ro;
  $("deleteTrip").hidden = !t.row;

  const stops = $("stops");
  stops.replaceChildren();
  t.plan.stops.forEach((s, i) => stops.append(stopRow(s, i, ro)));

  const dayList = $("dayList");
  dayList.replaceChildren();
  const ds = days(t.plan);
  if (ds.length > 1) {
    dayList.append(el("div", { className: "label", textContent: "Road type per day" }));
    ds.forEach((d, i) => {
      const select = el("select", { disabled: ro });
      select.append(el("option", { value: "", textContent: `Same as the trip (${PROFILES[t.plan.profile].label})` }));
      for (const [key, value] of Object.entries(PROFILES)) select.append(el("option", { value: key, textContent: value.label }));
      select.value = t.plan.dayProfiles[String(i)] ?? "";
      select.addEventListener("change", () => {
        if (select.value) t.plan.dayProfiles[String(i)] = select.value; else delete t.plan.dayProfiles[String(i)];
        changed();
      });
      dayList.append(el("label", { textContent: `Day ${i + 1}: ${d[0].name ?? "start"} → ${d.at(-1).name ?? "end"} ` }, select));
    });
  }
  renderSummary();
  renderMarkers();
  renderAlong();
}

function stopRow(s, i, ro) {
  const t = state.trip;
  const last = t.plan.stops.length - 1;
  const set = (fn) => { fn(); changed(); };
  const name = el("input", { value: s.name ?? "", placeholder: `Point ${i + 1}`, disabled: ro });
  name.addEventListener("change", () => set(() => { s.name = name.value.trim() || null; }));
  const buttons = el("div", {},
    button("↑", "Move up", i === 0 || ro, () => set(() => { t.plan.stops = move(t.plan.stops, i, -1); })),
    button("↓", "Move down", i === last || ro, () => set(() => { t.plan.stops = move(t.plan.stops, i, 1); })),
    button("✕", "Remove", ro, () => set(() => { t.plan.stops.splice(i, 1); })));
  const kind = el("select", { disabled: ro || i === 0 || i === last });
  kind.append(el("option", { value: "stop", textContent: "Stop" }), el("option", { value: "via", textContent: "Via (road only)" }));
  kind.value = s.kind;
  kind.addEventListener("change", () => set(() => { s.kind = kind.value; if (s.kind === "via") { s.overnight = false; s.purpose = null; s.stopMinutes = null; } }));
  const opts = el("div", { className: "opts" }, kind);
  if (s.kind === "stop" && i > 0) {
    const night = el("input", { type: "checkbox", checked: s.overnight, disabled: ro || i === last });
    night.addEventListener("change", () => set(() => { s.overnight = night.checked; }));
    opts.append(el("label", {}, night, " Night"));
    if (!s.overnight && i < last) {
      const purpose = el("select", { disabled: ro });
      for (const [key, label] of Object.entries(PURPOSES)) purpose.append(el("option", { value: key, textContent: label }));
      purpose.value = s.purpose ?? "";
      purpose.addEventListener("change", () => set(() => { s.purpose = purpose.value || null; }));
      const minutes = el("input", { type: "number", min: 0, max: 720, step: 5, disabled: ro, value: s.stopMinutes ?? "", placeholder: String(STOP_MINUTES[s.purpose] ?? 20) });
      minutes.addEventListener("change", () => set(() => { s.stopMinutes = minutes.value === "" ? null : Math.max(0, Math.min(720, +minutes.value)); }));
      opts.append(purpose, minutes, "min");
    }
  }
  return el("div", { className: `stop ${s.kind}` }, el("div", { className: "num", textContent: s.kind === "via" ? "·" : String(stopNumber(i)) }), name, buttons, opts);
}

function stopNumber(index) {
  return state.trip.plan.stops.slice(0, index + 1).filter((s) => s.kind === "stop").length;
}

function button(text, title, disabled, onClick) {
  const b = el("button", { textContent: text, title, disabled });
  b.addEventListener("click", onClick);
  return b;
}

function renderSummary() {
  const box = $("summary");
  box.replaceChildren();
  const t = state.trip, p = state.preview;
  const row = t.row;
  const current = !state.dirty && row && isRoutedCurrent(row);
  if (current) {
    const r = row.routed;
    box.append(el("div", { className: "label", textContent: "As the phone routes it" }),
      el("div", { textContent: `${Math.round(r.km)} km${r.ridingSeconds ? ` · riding ${hoursMinutes(r.ridingSeconds)}` : ""}${r.source === "appleMaps" ? " · Apple Maps (no routing data on the phone)" : ""}` }));
    if (r.fuelGaps?.length) {
      box.append(el("div", { className: "label", textContent: "Fuel gaps" }));
      for (const g of r.fuelGaps) box.append(el("div", { className: "warn", textContent: `km ${Math.round(g.fromKm)}–${Math.round(g.toKm)}: ${Math.round(g.toKm - g.fromKm)} km without fuel (range ${Math.round(g.rangeKm)} km) ${g.fromName ? `after ${g.fromName}` : "from the start"}` }));
    } else if (r.fuelStations != null) {
      box.append(el("div", { className: "muted", textContent: `Fuel OK: ${r.fuelStations} stations, longest stretch ${Math.round(r.longestStretchKm ?? 0)} km.` }));
    }
  } else if (row && !state.dirty) {
    box.append(el("div", { className: "muted", textContent: "Waiting for the phone to route this version (open the app with signal)." }));
  }
  if (p?.legs?.length) {
    const label = p.legs.every((l) => l.routed) ? "Preview (FOSSGIS Valhalla)" : "Not routed: straight lines, distances too short";
    box.append(el("div", { className: "label", textContent: label }));
    let totalKm = 0, totalSeconds = 0;
    for (const leg of p.legs) {
      totalKm += leg.km; totalSeconds += leg.seconds ?? 0;
      box.append(el("div", { textContent: `Day ${leg.day + 1}: ${Math.round(leg.km)} km${leg.seconds ? ` · ${hoursMinutes(leg.seconds)} riding` : ""}` }));
    }
    if (p.legs.length > 1) box.append(el("div", { className: "muted", textContent: `Total ${Math.round(totalKm)} km${totalSeconds ? ` · ${hoursMinutes(totalSeconds)} riding` : ""}` }));
  }
  if (p?.error) box.append(el("div", { className: "muted small", textContent: p.error }));
  if (!box.childElementCount) box.append(el("div", { className: "muted", textContent: "Add at least two stops to see the route." }));
}

// ---------- Search and map clicks ----------

let searchTimer;
$("search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  const q = $("search").value.trim();
  if (q.length < 3) { $("results").replaceChildren(); return; }
  searchTimer = setTimeout(() => search(q), 400);
});

async function search(q) {
  try {
    const center = map.getCenter();
    const res = await fetch(`${PHOTON}/api/?q=${encodeURIComponent(q)}&limit=8&bbox=${AR_BBOX}&lat=${center.lat}&lon=${center.lng}`);
    const answer = await res.json();
    const results = $("results");
    results.replaceChildren();
    for (const f of answer.features ?? []) {
      const place = photonPlace(f);
      const item = el("div", { textContent: [place.name, place.detail].filter(Boolean).join(" · ") });
      item.addEventListener("click", () => {
        addStop(f.geometry.coordinates[1], f.geometry.coordinates[0], place);
        results.replaceChildren();
        $("search").value = "";
      });
      results.append(item);
    }
  } catch (e) {
    $("results").replaceChildren(el("div", { className: "muted", textContent: "Search didn't answer." }));
  }
}

const SIZE = { city: "c", town: "t", village: "v", hamlet: "h" };
function photonPlace(f) {
  const p = f.properties ?? {};
  return {
    name: p.name ?? p.street ?? null, province: p.state ?? null, size: SIZE[p.osm_value] ?? null,
    detail: [p.osm_value, p.county, p.state].filter(Boolean).join(", "),
  };
}

async function reverse(lat, lon) {
  try {
    const res = await fetch(`${PHOTON}/reverse?lat=${lat}&lon=${lon}&limit=1`);
    const f = (await res.json()).features?.[0];
    if (!f) return {};
    const place = photonPlace(f);
    // Only a place name when the point is near it; a bare point otherwise.
    const [plon, plat] = f.geometry.coordinates;
    return Math.hypot(plat - lat, plon - lon) < 0.05 ? place : { province: place.province };
  } catch (_) { return {}; }
}

async function addStop(lat, lon, place) {
  if (!state.trip) {
    state.trip = { id: uuid(), name: "", startDate: "", status: "planned", plan: newPlan(), previousRev: 0, row: null };
    selectTab("plan");
  }
  if (readOnly()) return;
  state.trip.plan.stops.push(newStop(lat, lon, place?.name ?? null, place ?? {}));
  changed();
}

// ---------- Route preview ----------

let previewTimer, previewRun = 0;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(preview, 700);
}

async function preview() {
  const run = ++previewRun;
  const plan = state.trip?.plan;
  if (!plan || requests(plan).length === 0) { state.preview = null; renderSummary(); drawRoutes(); return; }
  const legs = [];
  let error = null;
  for (const request of requests(plan)) {
    try {
      const res = await fetch(`${VALHALLA}?json=${encodeURIComponent(JSON.stringify(valhallaBody(request)))}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const read = readValhalla(await res.json());
      legs.push({ day: request.day, line: read.legs.flatMap((l) => l.line), km: read.km, seconds: read.seconds, routed: true });
    } catch (e) {
      error = `Route preview unavailable (${e.message}); showing straight lines. The phone routes it properly.`;
      const sketch = request.stops.map((s) => [s.lon, s.lat]);
      legs.push({ day: request.day, line: sketch, km: lineKm(sketch), seconds: null, routed: false });
    }
    if (run !== previewRun) return;
  }
  state.preview = { legs, error };
  renderSummary();
  drawRoutes();
  renderAlong();
}

// ---------- Saving ----------

$("save").addEventListener("click", async () => {
  const t = state.trip;
  const problem = saveProblem(t.name, t.plan);
  if (problem) { $("saveMessage").textContent = problem; return; }
  $("save").disabled = true;
  try {
    // The phone may have changed the trip since it was opened here (W7): say so before writing over it.
    const { data: current } = await db.from("trip_plan").select("plan_rev, status, plan_updated_by").eq("id", t.id).maybeSingle();
    if (current?.status === "active") { $("saveMessage").textContent = "You're riding this trip now; it can't be changed here."; return; }
    if (current && current.plan_rev !== t.previousRev &&
      !confirm("This trip changed on the phone since you opened it here. Save your version over it?")) return;
    const row = rowForSave({ id: t.id, name: t.name, startDate: t.startDate, status: t.status, plan: t.plan, previousRev: current?.plan_rev ?? t.previousRev });
    const { data, error } = await db.from("trip_plan").upsert(row).select().single();
    if (error) throw error;
    state.trip.row = data;
    state.trip.previousRev = data.plan_rev;
    state.dirty = false;
    $("saveMessage").textContent = "Saved. Open the app with signal and the phone routes it, checks fuel and sends the result back here.";
    renderPlan();
    loadTrips();
  } catch (e) {
    $("saveMessage").textContent = `Couldn't save: ${e.message}`;
  } finally {
    $("save").disabled = readOnly();
  }
});

$("deleteTrip").addEventListener("click", async () => {
  const t = state.trip;
  if (!t?.row || !confirm(`Delete “${t.name}” here and on the phone?`)) return;
  const { error } = await db.from("trip_plan").update({ deleted_at: new Date().toISOString() }).eq("id", t.id);
  if (error) { $("saveMessage").textContent = `Couldn't delete: ${error.message}`; return; }
  state.trip = null; state.preview = null; state.dirty = false;
  renderMarkers(); drawRoutes();
  selectTab("trips");
  loadTrips();
});

// ---------- Town reports ----------

const CATEGORY = { crime: "robberies", protest: "protests", road_cut: "road cuts", crash: "crashes", other: "other" };
$("townReports").addEventListener("click", async () => {
  const box = $("reports");
  const towns = townsForReports(state.trip.plan);
  if (!towns.length) { box.replaceChildren(el("p", { className: "muted", textContent: "Town reports need stops picked from the search (town and province)." })); return; }
  box.replaceChildren(el("p", { className: "muted", textContent: `Reading the last 90 days of news for ${towns.length} towns…` }));
  const { data, error } = await db.functions.invoke("town-reports", { body: { towns } });
  box.replaceChildren();
  if (error) { box.append(el("p", { className: "muted", textContent: `Town reports didn't answer: ${error.message}` })); return; }
  for (const r of data.reports ?? []) {
    const counts = {};
    for (const s of r.stories) counts[s.category] = (counts[s.category] ?? 0) + 1;
    const card = el("div", { className: "card report" },
      el("div", { className: "name", textContent: `${r.name}, ${r.province}` }),
      el("div", { className: "muted small", textContent: Object.entries(counts).map(([k, v]) => `${v} ${CATEGORY[k] ?? k}`).join(" · ") || "No news in 90 days" }));
    if (r.summary) card.append(el("p", { textContent: r.summary }));
    for (const s of r.stories.slice(0, 5)) card.append(el("div", { className: "small" }, el("a", { href: s.url, target: "_blank", rel: "noreferrer", textContent: s.title })));
    box.append(card);
  }
});

// ---------- Map ----------

function setUpMap() {
  map = new maplibregl.Map({ container: "map", style: STYLE, center: [-63.5, -36.5], zoom: 4.2, attributionControl: { compact: true } });
  map.addControl(new maplibregl.NavigationControl(), "top-right");
  map.on("load", () => {
    const empty = { type: "FeatureCollection", features: [] };
    for (const id of ["safety", "smn", "vialidad", "events", "crime", "phone", "preview"]) map.addSource(id, { type: "geojson", data: empty });
    map.addLayer({ id: "safety-fill", type: "fill", source: "safety", paint: { "fill-color": ["match", ["get", "level"], "high", "#9B59B6", "medium", "#B39DDB", "#00000000"], "fill-opacity": 0.25 } });
    map.addLayer({ id: "smn-fill", type: "fill", source: "smn", paint: { "fill-color": ["get", "colour"], "fill-opacity": 0.25 } });
    map.addLayer({ id: "smn-line", type: "line", source: "smn", paint: { "line-color": ["get", "colour"], "line-width": 1.5 } });
    map.addLayer({ id: "phone-line", type: "line", source: "phone", paint: { "line-color": "#F5A623", "line-width": 5, "line-opacity": 0.9 } });
    map.addLayer({ id: "preview-line", type: "line", source: "preview", paint: { "line-color": ["case", ["get", "routed"], "#4A90E2", "#9aa3ad"], "line-width": 4, "line-dasharray": [2, 1.5] } });
    map.addLayer({ id: "vialidad-line", type: "line", source: "vialidad", filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": ["get", "colour"], "line-width": 4, "line-dasharray": [1, 1] } });
    map.addLayer({ id: "vialidad-point", type: "circle", source: "vialidad", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-color": ["get", "colour"], "circle-radius": 6, "circle-stroke-color": "#111", "circle-stroke-width": 1 } });
    for (const id of ["events", "crime"]) {
      map.addLayer({ id: `${id}-ring`, type: "line", source: id, filter: ["==", ["geometry-type"], "Polygon"], paint: { "line-color": ["get", "colour"], "line-width": 1.5 } });
      map.addLayer({ id: `${id}-dot`, type: "circle", source: id, filter: ["==", ["geometry-type"], "Point"], paint: { "circle-color": ["get", "colour"], "circle-radius": 7, "circle-stroke-color": "#111", "circle-stroke-width": 1.5 } });
    }
    for (const id of ["events-dot", "crime-dot", "vialidad-point", "vialidad-line", "smn-fill", "safety-fill"]) {
      map.on("click", id, (e) => { e.preventDefault(); popup(e, e.features[0]); });
      map.on("mouseenter", id, () => { map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", id, () => { map.getCanvas().style.cursor = ""; });
    }
    applyLayerToggles();
    drawEvents();
    drawRoutes();
    loadSafety();
  });
  map.on("click", async (e) => {
    if (e.defaultPrevented || !state.trip || readOnly()) return;
    if (!document.querySelector('.tab[data-tab="plan"]').classList.contains("active")) return;
    const { lat, lng } = e.lngLat;
    addStop(lat, lng, await reverse(lat, lng));
  });
}

function popup(e, feature) {
  const p = feature.properties;
  const box = el("div");
  const add = (cls, text) => text && box.append(el("div", { className: cls, textContent: text }));
  if (p.layer === "event") {
    add("name", `${KINDS[p.kind] ?? p.kind}${p.route ? ` · ${p.route}` : ""}`);
    add("muted small", [p.place, p.province, p.confidence, `last report ${new Date(p.last_report_at).toLocaleString("es-AR")}`].filter(Boolean).join(" · "));
    add("", p.summary);
    for (const s of JSON.parse(p.sources ?? "[]").slice(0, 4)) {
      if (/^https?:\/\//.test(s.url ?? "")) box.append(el("div", { className: "small" }, el("a", { href: s.url, target: "_blank", rel: "noreferrer", textContent: s.title ?? s.source ?? s.url })));
    }
  } else if (p.layer === "vialidad") {
    add("name", `Vialidad · RN ${p.route}: ${VIALIDAD_LABELS[p.status] ?? p.statusText}`);
    add("muted small", `${p.stretch} (${p.province})`);
    add("", p.notes);
  } else if (p.layer === "smn") {
    add("name", p.headline);
    add("muted small", p.expires ? `Until ${new Date(p.expires).toLocaleString("es-AR")}` : "");
    add("small", p.areaText);
  } else if (p.layer === "safety") {
    add("name", `${p.department}, ${p.province}`);
    add("", `Robberies ${p.year}: ${p.robberyRate} per 100,000 people (${p.level}). SNIC figures by department: for awareness only.`);
  }
  new maplibregl.Popup({ closeButton: true }).setLngLat(e.lngLat).setDOMContent(box).addTo(map);
}

function renderMarkers() {
  for (const m of state.markers) m.remove();
  state.markers = [];
  if (!map || !state.trip) return;
  state.trip.plan.stops.forEach((s, i) => {
    const node = el("div", { className: `pin ${s.kind}${s.overnight ? " night" : ""}`, textContent: s.kind === "via" ? "" : String(stopNumber(i)), title: s.name ?? "" });
    const marker = new maplibregl.Marker({ element: node, draggable: !readOnly() }).setLngLat([s.lon, s.lat]).addTo(map);
    marker.on("dragend", () => {
      const { lat, lng } = marker.getLngLat();
      s.lat = Math.round(lat * 1e6) / 1e6; s.lon = Math.round(lng * 1e6) / 1e6;
      changed();
    });
    state.markers.push(marker);
  });
}

function phoneLine() {
  const row = state.trip?.row;
  return !state.dirty && row && isRoutedCurrent(row) && row.routed.polyline6 ? decodePolyline(row.routed.polyline6, 6) : null;
}

function drawRoutes() {
  if (!map?.getSource("preview")) return;
  const line = phoneLine();
  map.getSource("phone").setData({ type: "FeatureCollection", features: line ? [lineFeature(line, {})] : [] });
  const legs = line ? [] : state.preview?.legs ?? [];
  map.getSource("preview").setData({ type: "FeatureCollection", features: legs.map((l) => lineFeature(l.line, { routed: !!l.routed })) });
}

const lineFeature = (coordinates, properties) => ({ type: "Feature", properties, geometry: { type: "LineString", coordinates } });

function fitToPlan() {
  const stops = state.trip?.plan.stops ?? [];
  if (!map || !stops.length) return;
  const b = new maplibregl.LngLatBounds();
  for (const s of stops) b.extend([s.lon, s.lat]);
  map.fitBounds(b, { padding: 60, maxZoom: 11 });
  schedulePreview();
}

/** The line used for "Along this trip": the phone's route when current, else the preview. */
function tripLine() {
  return phoneLine() ?? (state.preview?.legs ?? []).flatMap((l) => l.line);
}

// ---------- Events ----------

async function loadEvents() {
  const status = [];
  const { data: events, error } = await db.from("live_event").select(EVENT_QUERY).order("last_report_at", { ascending: false });
  if (error) status.push(`News events: ${error.message}`);
  state.data.events = (events ?? []).filter((e) => isActive(e));
  try {
    const { data, error: fnError } = await db.functions.invoke("conditions", { method: "POST", body: {} });
    if (fnError) throw fnError;
    state.data.stretches = data.vialidad?.stretches ?? [];
    state.data.warnings = data.smn?.warnings ?? [];
    if (data.vialidad?.error) status.push(`Vialidad: last good copy from ${new Date(data.vialidad.fetched_at).toLocaleString("es-AR")}`);
    if (data.smn?.error) status.push(`SMN: last good copy from ${new Date(data.smn.fetched_at).toLocaleString("es-AR")}`);
  } catch (e) {
    status.push(`Vialidad and SMN didn't answer (${e.message}).`);
  }
  const road = state.data.events.filter((e) => e.kind !== "crime").length;
  const crime = state.data.events.length - road;
  status.unshift(`${road} road events, ${crime} robbery reports, ${state.data.stretches.length} Vialidad problems, ${state.data.warnings.length} SMN warnings in force.`);
  $("eventsStatus").textContent = status.join(" ");
  drawEvents();
  renderAlong();
}

function drawEvents() {
  if (!map?.getSource("events")) return;
  const eventFeatures = (list) => list.flatMap((e) => {
    const props = { ...e, layer: "event", colour: eventColour(e), sources: JSON.stringify(e.sources ?? []) };
    return [
      { type: "Feature", properties: props, geometry: { type: "Point", coordinates: [e.lon, e.lat] } },
      { type: "Feature", properties: props, geometry: { type: "Polygon", coordinates: [circle(e.lon, e.lat, Math.max(0.5, e.radius_km))] } },
    ];
  });
  map.getSource("events").setData({ type: "FeatureCollection", features: eventFeatures(state.data.events.filter((e) => e.kind !== "crime")) });
  map.getSource("crime").setData({ type: "FeatureCollection", features: eventFeatures(state.data.events.filter((e) => e.kind === "crime")) });
  map.getSource("vialidad").setData({ type: "FeatureCollection", features: state.data.stretches.flatMap((s) => {
    const props = { ...s, layer: "vialidad", colour: vialidadColour(s) };
    const ends = [s.from, s.to].filter(Boolean).map((p) => [p.lon, p.lat]);
    if (ends.length === 2) return [lineFeature(ends, props), ...ends.map((c) => ({ type: "Feature", properties: props, geometry: { type: "Point", coordinates: c } }))];
    return ends.map((c) => ({ type: "Feature", properties: props, geometry: { type: "Point", coordinates: c } }));
  }) });
  map.getSource("smn").setData({ type: "FeatureCollection", features: state.data.warnings.flatMap((w) => w.polygons.map((ring) => ({
    type: "Feature", properties: { ...w, polygons: undefined, layer: "smn", colour: SMN_COLOURS[w.colour] ?? SMN_COLOURS.unknown },
    geometry: { type: "Polygon", coordinates: [ring] },
  }))) });
}

let safetyLoaded = false;
async function loadSafety() {
  if (safetyLoaded || !state.layers.safety || !map?.getSource("safety")) return;
  safetyLoaded = true;
  try {
    const res = await fetch("safety-zones.geojson");
    const data = await res.json();
    for (const f of data.features) f.properties.layer = "safety";
    map.getSource("safety").setData(data);
  } catch (_) { safetyLoaded = false; }
}

const LAYERS = { events: ["events-ring", "events-dot"], crime: ["crime-ring", "crime-dot"], vialidad: ["vialidad-line", "vialidad-point"], smn: ["smn-fill", "smn-line"], safety: ["safety-fill"] };
for (const box of document.querySelectorAll("[data-layer]")) {
  box.addEventListener("change", () => { state.layers[box.dataset.layer] = box.checked; applyLayerToggles(); loadSafety(); renderAlong(); });
}
function applyLayerToggles() {
  if (!map?.getLayer("events-dot")) return;
  for (const [key, ids] of Object.entries(LAYERS)) for (const id of ids) map.setLayoutProperty(id, "visibility", state.layers[key] ? "visible" : "none");
}

function renderAlong() {
  const box = $("along");
  box.replaceChildren();
  const line = tripLine();
  if (!state.trip || line.length < 2) { box.append(el("p", { className: "muted", textContent: "Open a trip to see what's along it." })); return; }
  const { road, crime } = alongTrip(line, state.data);
  const shown = road.filter((r) => (r.type === "event" && state.layers.events) || (r.type === "vialidad" && state.layers.vialidad) || (r.type === "smn" && state.layers.smn));
  if (!shown.length) box.append(el("p", { className: "muted", textContent: "Nothing reported along this trip right now." }));
  for (const r of shown) box.append(alongItem(r));
  if (state.layers.crime && crime.length) {
    box.append(el("div", { className: "label", textContent: "Robberies reported near the route" }));
    for (const r of crime) box.append(alongItem(r));
  }
}

function alongItem(r) {
  const i = r.item;
  let title, detail, colour;
  if (r.type === "event") { title = `${KINDS[i.kind] ?? i.kind}${i.route ? ` · ${i.route}` : ""}`; detail = i.summary; colour = eventColour(i); }
  else if (r.type === "vialidad") { title = `Vialidad · RN ${i.route}: ${VIALIDAD_LABELS[i.status] ?? i.statusText}`; detail = `${i.stretch}${i.notes ? `. ${i.notes}` : ""}`; colour = vialidadColour(i); }
  else { title = i.headline; detail = i.areaText; colour = SMN_COLOURS[i.colour]; }
  const node = el("div", { className: "along" },
    el("div", { className: "km", textContent: `km ${Math.round(r.km)}${r.offKm >= 1 ? `, ${Math.round(r.offKm)} km off the route` : ""}` }),
    el("div", { className: "name", textContent: title }),
    detail ? el("div", { className: "small", textContent: detail }) : null);
  node.style.borderLeftColor = colour;
  return node;
}

start();
