// Web planner (docs/web-planner.md). Static page on GitHub Pages: everything private sits behind Supabase sign-in and
// row-level security. Plans are saved to `trip_plan`; the phone routes them offline and writes back `routed`.
// Text from news, Vialidad and SMN is shown with textContent only (never as HTML).
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import {
  days, decodePolyline, hoursMinutes, isRoutedCurrent, lineKm, locate, move, newPlan, newStop, normalisePlan, PROFILES, PURPOSES,
  readValhalla, requests, ROLES, roleOf, applyRole, rowForSave, saveProblem, STOP_MINUTES, uuid, valhallaBody,
} from "./plan.js?v=20261219d";
import {
  alongTrip, circle, eventColour, isActive, KINDS, SEVERITY_LABELS, stretchFeatures, stretchState, windowText, SMN_COLOURS, townsForReports, vialidadColour, VIALIDAD_LABELS,
} from "./events.js?v=20261219d";
import {
  bearingAt, clock, compass, DEFAULT_RANGE_KM, gaps, hhmm, insertIndex, longestGap, nearLine, ON_ROUTE_KM, pickHour, pointAt,
  coverageGaps, samples, tollPlazas, sky, suggestions, sunset, thin, windLevel, windSide,
} from "./briefing.js?v=20261219d";
import { addDays, attachDatePicker, longDay, todayAR } from "./datepicker.js?v=20261219d";
import { filterRoutes, normaliseRoute, routeFacts, rowForNewRoute, SAVE_TAGS, SOURCE_LABELS, TAG_LABELS, tableMissing } from "./library.js?v=20261219d";
import { areaFileName, areaGeoJSON, bboxFrom, bboxKm, coverageShare, inBbox, lineTouches, pointsIn, ringTouches } from "./area.js?v=20261219d";

const SUPABASE_URL = "https://zdvhtqefheyltnqmlpaq.supabase.co";
// Publishable key: meant to be public; every table is protected by row-level security.
const SUPABASE_KEY = "sb_publishable_z3Rx5nAlNetOcv0DRAgYxQ_DUPGv2cd";
const VALHALLA = "https://valhalla1.openstreetmap.de/route";
const PHOTON = "https://photon.komoot.io";
const STYLE = "https://tiles.openfreemap.org/styles/liberty";
const OPEN_METEO = "https://api.open-meteo.com/v1/forecast";
const RAINVIEWER = "https://api.rainviewer.com/public/weather-maps.json";
const AR_BBOX = "-73.6,-55.1,-53.6,-21.7";
const EVENT_QUERY = "id,kind,route,place,province,lat,lon,radius_km,status,confidence,summary,sources,last_report_at,expires_at,details";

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
  layers: {
    events: true, vialidad: true, smn: true, radar: false, weather: true, tolls: true, cameras: true, fuel: false,
    lodging: false, mechanics: false, covP: false, covM: false, covC: false, crime: false, safety: false,
  },
  files: {},        // static GeoJSON layers by name, once loaded
  weather: null,    // { key, points: [{ km, lon, lat, at, hour }] }
  markers: [],
  dirty: false,
  library: { routes: [], selected: null, missing: false },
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
  loadLibrary();
}

for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => selectTab(tab.dataset.tab));
}
function selectTab(name) {
  for (const t of document.querySelectorAll(".tab")) t.classList.toggle("active", t.dataset.tab === name);
  for (const body of document.querySelectorAll(".tabbody")) body.hidden = body.id !== `tab-${name}`;
  drawLibrary();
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
    const plan = normalisePlan(row.plan);
    const stopCount = plan.stops.filter((s) => s.kind === "stop").length;
    const nights = plan.stops.filter((s, i) => s.overnight && i > 0 && i < plan.stops.length - 1).length;
    const facts = [
      row.start_date ? longDay(row.start_date) : "No date", km ? `${Math.round(km)} km` : null,
      row.routed?.ridingSeconds ? `${hoursMinutes(row.routed.ridingSeconds)} riding` : null,
      `${stopCount} stops`, nights ? `${nights + 1} days` : "1 day",
      row.routed?.fuelGaps?.length ? "fuel gap!" : null,
    ].filter(Boolean);
    const card = el("div", { className: "card trip" },
      el("div", { className: "name", textContent: row.name }, badge),
      el("div", { className: "facts" }, ...facts.map((f) => el("span", { className: `badge${f === "fuel gap!" ? " bad" : ""}`, textContent: f }))),
      el("div", { className: "muted small", textContent: `${STATUS_LABELS[row.status] ?? row.status} · ${row.plan_updated_by === "web" ? "saved on the web" : "from the phone"}` }));
    card.addEventListener("click", () => openTrip(row));
    list.append(card);
  }
}

const STATUS_LABELS = { draft: "Draft", planned: "Planned", active: "Riding now", finished: "Finished" };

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

function segmented(container, options, onPick) {
  container.replaceChildren();
  for (const [value, label] of options) {
    const b = el("button", { type: "button", textContent: label });
    b.dataset.value = value;
    b.setAttribute("role", "radio");
    b.addEventListener("click", () => onPick(value));
    container.append(b);
  }
}
const setSegment = (container, value, disabled) => {
  for (const b of container.children) { b.setAttribute("aria-checked", String(b.dataset.value === value)); b.disabled = disabled; }
};
segmented($("profileSeg"), Object.entries(PROFILES).map(([k, v]) => [k, v.label]), (v) => { state.trip.plan.profile = v; changed(); });
segmented($("statusSeg"), [["draft", "Draft"], ["planned", "Planned"], ["finished", "Finished"]], (v) => { state.trip.status = v; state.dirty = true; renderPlan(); });
for (let m = 4 * 60; m <= 14 * 60; m += 30) {
  const t = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  $("depart").append(el("option", { value: t, textContent: t }));
}
// Leave-at time and fuel range stay in this browser (the phone has its own); the plan JSON doesn't carry them.
const departFor = (id) => localStorage.getItem(`depart:${id}`) ?? "08:00";
const rangeKm = () => Number(localStorage.getItem("rangeKm")) || DEFAULT_RANGE_KM;
$("depart").addEventListener("change", (e) => { localStorage.setItem(`depart:${state.trip.id}`, e.target.value); renderBriefing(); });
attachDatePicker($("startDate"), {
  get: () => state.trip?.startDate ?? "",
  set: (day) => { state.trip.startDate = day; state.dirty = true; renderPlan(); },
});

function changed() {
  state.dirty = true;
  renderPlan();
  schedulePreview();
}

$("tripName").addEventListener("input", (e) => { state.trip.name = e.target.value; state.dirty = true; });
for (const [id, key] of [["avoidTolls", "tolls"], ["avoidHighways", "highways"], ["avoidCameras", "cameras"]]) {
  $(id).addEventListener("change", (e) => { state.trip.plan.avoid[key] = e.target.checked; changed(); });
}

function renderPlan() {
  const t = state.trip;
  if (!t) return;
  const ro = readOnly();
  $("readOnly").hidden = !ro;
  $("tripName").value = t.name;
  $("startDateText").textContent = t.startDate ? longDay(t.startDate) : "Pick a day";
  $("startDate").classList.toggle("empty", !t.startDate);
  $("depart").value = departFor(t.id);
  setSegment($("statusSeg"), t.status === "active" ? "planned" : t.status, ro);
  setSegment($("profileSeg"), t.plan.profile, ro);
  $("avoidTolls").checked = t.plan.avoid.tolls;
  $("avoidHighways").checked = t.plan.avoid.highways;
  $("avoidCameras").checked = t.plan.avoid.cameras;
  for (const id of ["tripName", "startDate", "depart", "avoidTolls", "avoidHighways", "avoidCameras", "search", "save", "deleteTrip"]) $(id).disabled = ro;
  $("deleteTrip").hidden = !t.row;

  const stops = $("stops");
  stops.replaceChildren();
  t.plan.stops.forEach((s, i) => stops.append(stopRow(s, i, ro)));

  const dayList = $("dayList");
  dayList.replaceChildren();
  const ds = days(t.plan);
  if (ds.length > 1) {
    dayList.append(el("div", { className: "ctitle", textContent: "Road type per day" }));
    ds.forEach((d, i) => {
      const select = el("select", { disabled: ro });
      select.append(el("option", { value: "", textContent: `Same as the trip (${PROFILES[t.plan.profile].label})` }));
      for (const [key, value] of Object.entries(PROFILES)) select.append(el("option", { value: key, textContent: value.label }));
      select.value = t.plan.dayProfiles[String(i)] ?? "";
      select.addEventListener("change", () => {
        if (select.value) t.plan.dayProfiles[String(i)] = select.value; else delete t.plan.dayProfiles[String(i)];
        changed();
      });
      dayList.append(el("div", { className: "field" }, el("span", { className: "flabel", textContent: `Day ${i + 1}: ${d[0].name ?? "start"} → ${d.at(-1).name ?? "end"}` }), select));
    });
  }
  renderSummary();
  renderMarkers();
  renderAlong();
  renderBriefing();
}

function stopRow(s, i, ro) {
  const t = state.trip;
  const last = t.plan.stops.length - 1;
  const set = (fn) => { fn(); changed(); };
  const name = el("input", { className: "sname", value: s.name ?? "", placeholder: `Point ${i + 1}`, disabled: ro });
  name.addEventListener("change", () => set(() => { s.name = name.value.trim() || null; }));
  const buttons = el("div", { className: "tools" },
    button("↑", "Move up", i === 0 || ro, () => set(() => { t.plan.stops = move(t.plan.stops, i, -1); })),
    button("↓", "Move down", i === last || ro, () => set(() => { t.plan.stops = move(t.plan.stops, i, 1); })),
    button("✕", "Remove", ro, () => set(() => { t.plan.stops.splice(i, 1); })));
  // One menu: what this point is. Start and Finish move it to the front or the end.
  const role = roleOf(t.plan.stops, i);
  const kind = el("select", { disabled: ro || t.plan.stops.length < 2, className: "role" });
  for (const [key, label] of Object.entries(ROLES)) {
    const option = el("option", { value: key, textContent: key === "start" && i !== 0 ? "Make it the start" : key === "finish" && i !== last ? "Make it the finish" : label });
    if ((i === 0 || i === last) && !["start", "finish"].includes(key)) option.disabled = true;
    kind.append(option);
  }
  kind.value = role;
  kind.addEventListener("change", () => set(() => { t.plan.stops = applyRole(t.plan.stops, i, kind.value); }));
  const opts = el("div", { className: "opts" }, kind);
  if (["stop", "fuel", "rest", "lunch"].includes(role)) {
    const minutes = el("input", { type: "number", min: 0, max: 720, step: 5, disabled: ro, value: s.stopMinutes ?? "", placeholder: String(STOP_MINUTES[s.purpose] ?? 20) });
    minutes.addEventListener("change", () => set(() => { s.stopMinutes = minutes.value === "" ? null : Math.max(0, Math.min(720, +minutes.value)); }));
    opts.append(minutes, el("span", { className: "muted", textContent: "min stop" }));
  }
  return el("div", { className: `stop ${s.kind}${s.overnight ? " night" : ""}` }, el("div", { className: "num", textContent: s.kind === "via" ? "·" : String(stopNumber(i)) }), name, buttons, opts);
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
  const kpi = (v, k) => el("div", { className: "kpi" }, el("div", { className: "v", textContent: v }), el("div", { className: "k", textContent: k }));
  const nights = t.plan.stops.filter((s, i) => s.overnight && i > 0 && i < t.plan.stops.length - 1).length;
  if (current) {
    const r = row.routed;
    box.append(el("div", { className: "ctitle", textContent: "As the phone routes it" }),
      el("div", { className: "kpis" }, kpi(`${Math.round(r.km)} km`, "distance"), kpi(r.ridingSeconds ? hoursMinutes(r.ridingSeconds) : "—", "riding"), kpi(String(nights + 1), nights ? "days" : "day")));
    if (r.source === "appleMaps") box.append(el("div", { className: "muted small", textContent: "Apple Maps route (no routing data on the phone)." }));
    if (r.fuelGaps?.length) {
      for (const g of r.fuelGaps) box.append(el("div", { className: "bad-line", textContent: `Fuel gap km ${Math.round(g.fromKm)}–${Math.round(g.toKm)}: ${Math.round(g.toKm - g.fromKm)} km without fuel (range ${Math.round(g.rangeKm)} km) ${g.fromName ? `after ${g.fromName}` : "from the start"}` }));
    } else if (r.fuelStations != null) {
      box.append(el("div", { className: "ok-line small", textContent: `Fuel OK on the phone's check: ${r.fuelStations} stations, longest stretch ${Math.round(r.longestStretchKm ?? 0)} km.` }));
    }
  } else if (row && !state.dirty) {
    box.append(el("div", { className: "muted small", textContent: "Waiting for the phone to route this version (open the app with signal)." }));
  }
  if (!current && p?.legs?.length) {
    const routed = p.legs.every((l) => l.routed);
    const totalKm = p.legs.reduce((a, l) => a + l.km, 0), totalSeconds = p.legs.reduce((a, l) => a + (l.seconds ?? 0), 0);
    box.append(el("div", { className: "ctitle" }, routed ? "Route preview" : "Not routed: straight lines", el("span", { className: "right muted small", textContent: routed ? "FOSSGIS Valhalla" : "" })),
      el("div", { className: "kpis" }, kpi(`${Math.round(totalKm)} km`, "distance"), kpi(totalSeconds ? hoursMinutes(totalSeconds) : "—", "riding"), kpi(String(p.legs.length), p.legs.length > 1 ? "days" : "day")));
    if (p.legs.length > 1) {
      for (const leg of p.legs) {
        const d = t.startDate ? longDay(addDays(t.startDate, leg.day)) : `Day ${leg.day + 1}`;
        box.append(el("div", { className: "dayline" }, el("span", { textContent: d }), el("span", { className: "muted", textContent: `${Math.round(leg.km)} km${leg.seconds ? ` · ${hoursMinutes(leg.seconds)}` : ""}` })));
      }
    }
  }
  if (p?.error) box.append(el("div", { className: "muted small", textContent: p.error }));
  if (!box.childElementCount) box.append(el("div", { className: "muted", textContent: "Add at least two stops to see the route, the weather on it and suggested stops." }));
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
  if (state.trip.plan.stops.length >= 2 && !map.getBounds().contains([lon, lat])) fitToPlan();
  else if (state.trip.plan.stops.length === 2) fitToPlan();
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
  renderBriefing();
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

// ---------- Briefing: what's on the road, weather and wind, tolls, cameras, fuel, coverage, suggested stops ----------

const OPERATORS = { p: "Personal", m: "Movistar", c: "Claro" };
const SUGGESTION = {
  fuel: { icon: "⛽", title: (s) => `Fuel at ${s.name ?? `km ${Math.round(s.km)}`}`, why: () => "Fill up before the range runs low (80% of your range used since the last fill)." },
  fuelGap: { icon: "⚠️", title: (s) => `No fuel from km ${Math.round(s.km)} to ${Math.round(s.toKm)}`, why: () => "Longer than your range: carry extra fuel or change the route." },
  rest: { icon: "☕", title: (s) => `Rest${s.name ? ` at ${s.name}` : ` near km ${Math.round(s.km)}`}`, why: () => "Two hours of riding since the last stop." },
  lunch: { icon: "🍽", title: (s) => `Lunch${s.name ? ` in ${s.name}` : ` near km ${Math.round(s.km)}`}`, why: (s, at) => `You pass here around ${hhmm(at(s.km))}.` },
  dark: { icon: "🌙", title: (s) => `Stop before dark${s.name ? `: ${s.name}` : ""}`, why: (s) => `You'd arrive at ${hhmm(s.arrive)}; sunset is ${hhmm(s.sunset)}. Ride in daylight or end the day here.` },
  signal: { icon: "📶", title: (s) => `Check in${s.name ? ` at ${s.name}` : ` at km ${Math.round(s.km)}`}`, why: (s) => `About ${Math.round(s.gapKm)} km without Personal signal after this.` },
};
const PURPOSE_FOR = { fuel: "fuel", rest: "rest", lunch: "lunch", signal: "rest" };

function tripLegs(totalKm) {
  const legs = state.preview?.legs?.filter((l) => l.km > 0) ?? [];
  if (legs.length && !phoneLine()) return legs.map((l) => ({ km: l.km, seconds: l.seconds ?? l.km * 60 }));
  const r = state.trip?.row?.routed;
  if (legs.length) {   // the phone's line with the preview's split into days, scaled to the phone's km
    const sum = legs.reduce((a, l) => a + l.km, 0);
    return legs.map((l) => ({ km: (l.km / sum) * totalKm, seconds: l.seconds ?? l.km * 60 }));
  }
  return [{ km: totalKm, seconds: r?.ridingSeconds ?? totalKm * 60 }];
}

const filePromises = {};
/** Static GeoJSON layers published next to the page (himalayan-map-data, weekly); null when missing. */
async function ensureFiles(names) {
  const loaded = await Promise.all(names.map((name) => {
    filePromises[name] ??= fetch(`${name}.geojson`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      .then((data) => { state.files[name] = data; return data; });
    return filePromises[name];
  }));
  return Object.fromEntries(names.map((n, i) => [n, loaded[i]]));
}

let briefingRun = 0, briefingTimer;
function renderBriefing() {
  clearTimeout(briefingTimer);
  briefingTimer = setTimeout(buildBriefing, 150);
}

async function buildBriefing() {
  const run = ++briefingRun;
  const box = $("briefing");
  const t = state.trip;
  const full = tripLine();
  if (!t || full.length < 2) { box.replaceChildren(); clearWeatherMarkers(); return; }
  const fine = thin(full, 0.3), coarse = thin(full, 1.5);
  const totalKm = lineKm(fine);
  const legs = tripLegs(totalKm);
  const at = clock(legs, t.startDate, departFor(t.id));
  const files = await ensureFiles(["tolls", "cameras", "fuel", "towns", "coverage"]);
  if (run !== briefingRun) return;
  const feats = (name) => files[name]?.features ?? [];
  const when = (km) => { const d = at(km); return d ? hhmm(d) : `km ${Math.round(km)}`; };
  const stopKms = t.plan.stops.map((st) => locate([st.lon, st.lat], coarse)?.km ?? 0);
  const towns = nearLine(feats("towns"), coarse, ON_ROUTE_KM.town).map((x) => ({ km: x.km, name: x.f.properties.n, lon: x.f.geometry.coordinates[0], lat: x.f.geometry.coordinates[1] }));
  const fuel = nearLine(feats("fuel"), coarse, ON_ROUTE_KM.fuel).map((x) => ({ km: x.km, name: [x.f.properties.b, x.f.properties.n].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(" ") || "Fuel station", lon: x.f.geometry.coordinates[0], lat: x.f.geometry.coordinates[1] }));
  const townAt = (km) => towns.reduce((best, tw) => (Math.abs(tw.km - km) < 25 && (!best || Math.abs(tw.km - km) < Math.abs(best.km - km)) ? tw : best), null);
  const cards = [];

  // On the road (events, Vialidad, SMN).
  const { road } = alongTrip(full, state.data, new Date(), decodePolyline);
  const roadCard = card("On the road", road.length ? `${road.length} reported` : "");
  if (!road.length) roadCard.append(line("ok-line", "Nothing reported along the route right now (road news, Vialidad, SMN)."));
  for (const r of road.slice(0, 12)) {
    const i = r.item;
    if (r.type === "stretch") {
      const { event, stretch } = i;
      const pass = at(r.km) ?? new Date();
      const st = stretchState(stretch, pass);
      if (st.state === "done") continue;
      const where = [stretch.direction, stretch.from && stretch.to ? `${stretch.from} → ${stretch.to}` : stretch.at ? `at ${stretch.at}` : null].filter(Boolean).join(", ");
      const title = `${SEVERITY_LABELS[stretch.severity] ?? "Restricted"} · ${stretch.road}`;
      const youPass = at(r.km) ? `you pass at ${hhmm(pass)}` : "";
      const detail = st.state === "active" || st.state === "always"
        ? `${st.window ? `${windowText(st.window)}, ` : ""}${youPass ? `${youPass}: in force then` : "in force now"}. ${where}${stretch.note ? `. ${stretch.note}` : ""}`
        : `Next ${windowText(st.window)}; ${youPass ? `${youPass}, open then` : "open now"}. ${where}`;
      roadCard.append(briefRow(when(r.km), title, detail, st.state === "active" || st.state === "always" ? (stretch.severity === "closed" ? "bad" : "warn") : ""));
      continue;
    }
    const title = r.type === "event" ? `${KINDS[i.kind] ?? i.kind}${i.route ? ` · ${i.route}` : ""}${i.place ? ` · ${i.place}` : ""}`
      : r.type === "vialidad" ? `Vialidad RN ${i.route}: ${VIALIDAD_LABELS[i.status] ?? i.statusText}` : i.headline;
    const detail = r.type === "event" ? i.summary : r.type === "vialidad" ? i.stretch : i.areaText;
    roadCard.append(briefRow(when(r.km), title, detail, r.type === "vialidad" && i.status === "closed" ? "bad" : "warn"));
  }
  cards.push(roadCard);

  // Weather and wind at the time you pass.
  const wxCard = card("Weather and wind", "Open-Meteo");
  const today = todayAR();
  const inForecast = t.startDate && t.startDate >= today && t.startDate <= addDays(today, 15);
  if (!t.startDate) wxCard.append(line("muted small", "Pick a start day to see the forecast for when you pass each place."));
  else if (!inForecast) { wxCard.append(line("muted small", t.startDate < today ? "This trip's day has passed." : "The forecast reaches 16 days ahead; it shows up here closer to the trip.")); clearWeatherMarkers(); }
  else {
    const every = Math.max(30, Math.ceil(totalKm / 18 / 10) * 10);
    const points = samples(coarse, every).map((p) => ({ ...p, at: at(p.km) }));
    const hourly = await weatherFor(points);
    if (run !== briefingRun) return;
    if (!hourly) wxCard.append(line("muted small", "The forecast didn't answer; try again in a minute."));
    else {
      const rows = points.map((p, k) => ({ ...p, h: pickHour(hourly[k], p.at), bearing: bearingAt(coarse, p.km) })).filter((p) => p.h);
      const worst = rows.reduce((a, b) => ((b.h.gust ?? 0) > (a?.h.gust ?? -1) ? b : a), null);
      const wet = rows.filter((p) => (p.h.rain ?? 0) >= 50);
      if (worst) {
        const lvl = windLevel(worst.h.gust ?? 0);
        wxCard.append(line(lvl === "severe" ? "bad-line" : lvl === "strong" ? "warn-line" : "ok-line",
          `Strongest gusts ${Math.round(worst.h.gust)} km/h from the ${compass(worst.h.from)} (${windSide(worst.bearing, worst.h.from)}) around ${townAt(worst.km)?.name ?? `km ${Math.round(worst.km)}`} at ${hhmm(worst.at)}.`));
      }
      wxCard.append(line(wet.length ? "warn-line" : "ok-line", wet.length ? `Rain likely (50% or more) from ${hhmm(wet[0].at)}${wet.length > 1 ? ` to ${hhmm(wet.at(-1).at)}` : ""} near ${townAt(wet[0].km)?.name ?? `km ${Math.round(wet[0].km)}`}.` : "No rain likely on the way."));
      for (const p of rows) {
        const lvl = windLevel(p.h.gust ?? 0);
        const arrow = el("span", { className: "wind", textContent: "↑" });
        arrow.style.transform = `rotate(${(p.h.from + 180) % 360}deg)`;
        const wx = el("div", { className: "wx" },
          el("span", { className: "t", textContent: `${Math.round(p.h.temp)}°` }), el("span", { textContent: sky(p.h.code) }),
          el("span", { textContent: `rain ${p.h.rain ?? 0}%` }),
          el("span", {}, arrow, ` ${Math.round(p.h.wind)}, gusts ${Math.round(p.h.gust)} km/h ${windSide(p.bearing, p.h.from)}`));
        wxCard.append(el("div", { className: `brow${lvl === "severe" ? " bad" : lvl === "strong" ? " warn" : ""}` },
          el("div", { className: "when", textContent: hhmm(p.at) }),
          el("div", { className: "what" }, el("b", { textContent: townAt(p.km)?.name ?? `km ${Math.round(p.km)}` }), wx)));
      }
      drawWeatherMarkers(rows);
    }
  }
  cards.push(wxCard);

  // Daylight.
  if (at(0)) {
    const dayCard = card("Daylight");
    let start = 0;
    legs.forEach((leg, d) => {
      const endKm = start + leg.km;
      const [lon, lat] = pointAt(coarse, endKm);
      const set = sunset(addDays(t.startDate, d), lat, lon);
      const arrive = at(endKm);
      const late = set && arrive > new Date(set.getTime() - 30 * 60_000);
      dayCard.append(briefRow(legs.length > 1 ? `Day ${d + 1}` : "Arrive", `${hhmm(at(start))} → ${hhmm(arrive)} riding, sunset ${hhmm(set)}`,
        late ? "Arrives within 30 min of sunset or after dark. Leave earlier or stop sooner." : "Arrives in daylight (stop times not counted).", late ? "warn" : ""));
      start = endKm;
    });
    cards.push(dayCard);
  }

  // Tolls and cameras.
  const tolls = tollPlazas(nearLine(feats("tolls"), fine, ON_ROUTE_KM.toll));
  const cams = nearLine(feats("cameras"), fine, ON_ROUTE_KM.camera);
  const tcCard = card("Tolls and cameras", files.tolls ? "" : "layer not available");
  tcCard.append(line(tolls.length ? "" : "ok-line", tolls.length ? `${tolls.length} toll plaza${tolls.length > 1 ? "s" : ""} on or beside the route (ramp booths can show up too)${t.plan.avoid.tolls ? " (avoid tolls is on, but the route still passes these)" : ""}.` : "No tolls on the route."));
  for (const x of tolls.slice(0, 8)) tcCard.append(briefRow(when(x.km), x.name || "Toll", x.op, ""));
  const kinds = {};
  for (const x of cams) kinds[x.f.properties.k ?? "speed"] = (kinds[x.f.properties.k ?? "speed"] ?? 0) + 1;
  tcCard.append(line(cams.length ? "warn-line" : "ok-line", cams.length ? `${cams.length} camera${cams.length > 1 ? "s" : ""} on the route (${Object.entries(kinds).map(([k, v]) => `${v} ${k.replace("_", " ")}`).join(", ")}). The phone warns before each.` : "No cameras mapped on the route."));
  cards.push(tcCard);

  // Fuel.
  const range = rangeKm();
  const fuelCard = card("Fuel");
  const rangeInput = el("input", { type: "number", min: 100, max: 800, step: 10, value: range, className: "rangeInput" });
  rangeInput.addEventListener("change", () => { localStorage.setItem("rangeKm", String(Math.max(100, Math.min(800, +rangeInput.value || DEFAULT_RANGE_KM)))); renderBriefing(); });
  fuelCard.querySelector(".ctitle").append(el("span", { className: "right muted small" }, "Range ", rangeInput, " km"));
  const gap = longestGap(fuel.map((f) => f.km), totalKm);
  fuelCard.append(line(gap.km > range ? "bad-line" : gap.km > range * 0.8 ? "warn-line" : "ok-line",
    `${fuel.length} stations within ${ON_ROUTE_KM.fuel} km of the route. Longest stretch without fuel: ${Math.round(gap.km)} km (km ${Math.round(gap.fromKm)}–${Math.round(gap.toKm)}).`));
  cards.push(fuelCard);

  // Cell coverage.
  const covCard = card("Cell coverage", "estimate");
  const sites = feats("coverage");
  const covGaps = {};
  if (!files.coverage) covCard.append(line("muted small", "The coverage map is built weekly from OpenCelliD; it isn't published yet."));
  else {
    for (const [o, name] of Object.entries(OPERATORS)) {
      const g = coverageGaps(sites.filter((f) => f.properties.o === o), coarse, totalKm);
      covGaps[o] = g;
      const total = g.reduce((a, x) => a + x.km, 0);
      covCard.append(briefRow(name, g.length ? `${Math.round(total)} km without signal in ${g.length} stretch${g.length > 1 ? "es" : ""}` : "Signal all the way",
        g.slice(0, 3).map((x) => `km ${Math.round(x.fromKm)}–${Math.round(x.toKm)}${townAt(x.fromKm) ? ` (after ${townAt(x.fromKm).name})` : ""}`).join(", "), g.some((x) => x.km > 50) ? "warn" : ""));
    }
  }
  cards.push(covCard);

  // Suggested stops.
  const dayEnds = [];
  let s0 = 0;
  for (const [d, leg] of legs.entries()) { const [lon, lat] = pointAt(coarse, s0 + leg.km); dayEnds.push({ sunset: t.startDate ? sunset(addDays(t.startDate, d), lat, lon) : null }); s0 += leg.km; }
  const list = suggestions({ totalKm, legs, at: at(0) ? at : null, rangeKm: range, fuel, towns, stopKms, dayEnds, coverageGaps: covGaps.p ?? [] });
  const sugCard = card("Suggested stops", list.length ? `${list.length}` : "");
  if (!list.length) sugCard.append(line("ok-line", "Your stops already cover fuel, rests and daylight."));
  for (const sg of list) {
    const kind = SUGGESTION[sg.type];
    const add = sg.type === "fuelGap" || readOnly() ? null : el("button", { className: "small secondary", textContent: "Add" });
    add?.addEventListener("click", () => addSuggestion(sg, coarse, stopKms));
    sugCard.append(el("div", { className: "sugg" }, el("div", { className: "ic", textContent: kind.icon }),
      el("div", {}, el("div", { textContent: `${at(sg.km) ? `${hhmm(at(sg.km))} · ` : ""}${kind.title(sg)}` }), el("div", { className: "why", textContent: kind.why(sg, at) })), add));
  }
  cards.push(sugCard);
  box.replaceChildren(...cards);
}

function addSuggestion(sg, coarse, stopKms) {
  const [lon, lat] = sg.lon != null ? [sg.lon, sg.lat] : pointAt(coarse, sg.km);
  const stop = newStop(lat, lon, sg.name ?? `${sg.type === "lunch" ? "Lunch" : sg.type === "fuel" ? "Fuel" : "Stop"} km ${Math.round(sg.km)}`, {});
  if (sg.type === "dark") stop.overnight = true; else stop.purpose = PURPOSE_FOR[sg.type] ?? null;
  state.trip.plan.stops.splice(insertIndex(stopKms, sg.km), 0, stop);
  changed();
}

function card(title, right = "") {
  return el("section", { className: "card" }, el("div", { className: "ctitle" }, title, right ? el("span", { className: "right muted small", textContent: right }) : null));
}
function line(cls, text) { return el("div", { className: `${cls} small`, textContent: text, style: "margin:4px 0" }); }
function briefRow(whenText, title, detail, level) {
  return el("div", { className: `brow${level ? ` ${level}` : ""}` }, el("div", { className: "when", textContent: whenText }),
    el("div", { className: "what" }, el("b", { textContent: title }), detail ? el("div", { className: "muted small", textContent: detail }) : null));
}

const weatherCache = new Map();
async function weatherFor(points) {
  const key = points.map((p) => `${p.lat.toFixed(2)},${p.lon.toFixed(2)}`).join(";");
  if (weatherCache.has(key)) return weatherCache.get(key);
  try {
    const lat = points.map((p) => p.lat.toFixed(3)).join(","), lon = points.map((p) => p.lon.toFixed(3)).join(",");
    const res = await fetch(`${OPEN_METEO}?latitude=${lat}&longitude=${lon}&hourly=temperature_2m,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_gusts_10m,wind_direction_10m&wind_speed_unit=kmh&timezone=GMT&forecast_days=16`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const hourly = (Array.isArray(data) ? data : [data]).map((d) => d.hourly);
    weatherCache.set(key, hourly);
    return hourly;
  } catch (_) { return null; }
}

let weatherMarkers = [];
function clearWeatherMarkers() { for (const m of weatherMarkers) m.remove(); weatherMarkers = []; }
function drawWeatherMarkers(rows) {
  clearWeatherMarkers();
  if (!map || !state.layers.weather) return;
  for (const p of rows) {
    const arrow = el("span", { className: "wind", textContent: "↑" });
    arrow.style.transform = `rotate(${(p.h.from + 180) % 360}deg)`;
    const lvl = windLevel(p.h.gust ?? 0);
    const node = el("div", { className: `wxpin${lvl !== "ok" ? ` ${lvl}` : ""}`, title: `${hhmm(p.at)}: ${sky(p.h.code)}, rain ${p.h.rain ?? 0}%` },
      el("b", { textContent: `${Math.round(p.h.temp)}°` }), arrow, `${Math.round(p.h.gust)}`, el("span", { className: "muted", textContent: hhmm(p.at) }));
    weatherMarkers.push(new maplibregl.Marker({ element: node }).setLngLat([p.lon, p.lat]).addTo(map));
  }
  thinWeatherMarkers();
}

/** Zoomed out, only a few weather chips (they'd cover each other); all of them from zoom 7. */
function thinWeatherMarkers() {
  const n = weatherMarkers.length;
  const zoom = map.getZoom();
  const keep = zoom >= 7 ? 1 : Math.max(1, Math.ceil(n / (zoom >= 5.5 ? 8 : 4)));
  weatherMarkers.forEach((m, i) => { m.getElement().hidden = !(i % keep === 0 || i === n - 1); });
}

// ---------- Map ----------

function setUpMap() {
  map = new maplibregl.Map({ container: "map", style: STYLE, center: [-63.5, -36.5], zoom: 4.2, attributionControl: { compact: true } });
  map.addControl(new maplibregl.NavigationControl(), "top-right");
  map.on("zoomend", thinWeatherMarkers);
  map.on("move", placeAreaBox);
  setUpAreaSelect();
  map.on("load", () => {
    const empty = { type: "FeatureCollection", features: [] };
    // Cell coverage: each site a circle of its estimated range in metres (pixels per metre doubles per zoom level;
    // about 129,800 m per pixel at zoom 0 around latitude 34° S).
    map.addSource("coverage", { type: "geojson", data: empty });
    for (const [o, colour] of [["p", "#00B5E2"], ["m", "#5BC236"], ["c", "#E5332A"]]) {
      map.addLayer({ id: `cov-${o}`, type: "circle", source: "coverage", filter: ["==", ["get", "o"], o], layout: { visibility: "none" }, paint: {
        // Zoomed out each site is a visible dot; zoomed in, its reach (OpenCelliD's measured range, at least 3 km:
        // its range is where phones happened to report, often less than the real reach).
        "circle-color": colour, "circle-blur": 0.3,
        "circle-opacity": ["interpolate", ["linear"], ["zoom"], 5, 0.7, 8, 0.35, 11, 0.18],
        "circle-radius": ["interpolate", ["exponential", 2], ["zoom"],
          ...[3, 5, 7, 9, 11, 13, 16].flatMap((z) => [z, ["max", 2.5, ["/", ["*", ["max", 3000, ["get", "r"]], 2 ** z], 129800]]])],
      } });
    }
    for (const id of ["safety", "smn", "vialidad", "events", "crime", "library", "phone", "preview", "stretches"]) map.addSource(id, { type: "geojson", data: empty });
    // Route library (Phase 6, L7): thin blue lines, the picked one amber; only while the Library tab is open.
    map.addLayer({ id: "library-line", type: "line", source: "library", layout: { "line-cap": "round", "line-join": "round" }, paint: {
      "line-color": ["case", ["get", "selected"], "#F5A623", "#6CB6FF"], "line-width": ["case", ["get", "selected"], 6, 3.5],
    } });
    map.on("click", "library-line", (e) => { if (!libraryOpen()) return; e.preventDefault(); pickRoute(e.features[0].properties.id); });
    map.addLayer({ id: "safety-fill", type: "fill", source: "safety", paint: { "fill-color": ["match", ["get", "level"], "high", "#9B59B6", "medium", "#B39DDB", "#00000000"], "fill-opacity": 0.25 } });
    map.addLayer({ id: "smn-fill", type: "fill", source: "smn", paint: { "fill-color": ["get", "colour"], "fill-opacity": 0.25 } });
    map.addLayer({ id: "smn-line", type: "line", source: "smn", paint: { "line-color": ["get", "colour"], "line-width": 1.5 } });
    map.addLayer({ id: "phone-line", type: "line", source: "phone", paint: { "line-color": "#F5A623", "line-width": 5, "line-opacity": 0.9 } });
    map.addLayer({ id: "preview-line", type: "line", source: "preview", paint: { "line-color": ["case", ["get", "routed"], "#4A90E2", "#9aa3ad"], "line-width": 4, "line-dasharray": [2, 1.5] } });
    map.addLayer({ id: "stretches-casing", type: "line", source: "stretches", layout: { "line-cap": "round" }, paint: { "line-color": "#111", "line-width": 9, "line-opacity": 0.6 } });
    map.addLayer({ id: "stretches-line", type: "line", source: "stretches", layout: { "line-cap": "round" }, paint: {
      "line-color": ["get", "colour"], "line-width": 5.5,
      "line-dasharray": ["case", ["==", ["get", "state"], "upcoming"], ["literal", [1.5, 1.2]], ["literal", [1, 0]]],
    } });
    map.addLayer({ id: "vialidad-line", type: "line", source: "vialidad", filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": ["get", "colour"], "line-width": 4, "line-dasharray": [1, 1] } });
    map.addLayer({ id: "vialidad-point", type: "circle", source: "vialidad", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-color": ["get", "colour"], "circle-radius": 6, "circle-stroke-color": "#111", "circle-stroke-width": 1 } });
    for (const [name, colour, minzoom, label] of POINT_LAYERS) {
      map.addSource(name, { type: "geojson", data: empty });
      map.addLayer({ id: `${name}-dot`, type: "circle", source: name, minzoom, layout: { visibility: "none" }, paint: {
        "circle-color": colour, "circle-radius": ["interpolate", ["linear"], ["zoom"], minzoom, 3, 12, 6.5],
        "circle-stroke-color": "#111", "circle-stroke-width": 1,
      } });
      if (label) map.addLayer({ id: `${name}-label`, type: "symbol", source: name, minzoom: 11, layout: { visibility: "none",
        "text-field": ["coalesce", ["get", "n"], ["get", "b"], ""], "text-font": ["Noto Sans Regular"], "text-size": 11, "text-offset": [0, 1.1], "text-anchor": "top", "text-optional": true,
      }, paint: { "text-color": "#eef0f2", "text-halo-color": "#111", "text-halo-width": 1.2 } });
    }
    for (const id of ["events", "crime"]) {
      map.addLayer({ id: `${id}-ring`, type: "line", source: id, filter: ["==", ["geometry-type"], "Polygon"], paint: { "line-color": ["get", "colour"], "line-width": 1.5 } });
      map.addLayer({ id: `${id}-dot`, type: "circle", source: id, filter: ["==", ["geometry-type"], "Point"], paint: { "circle-color": ["get", "colour"], "circle-radius": 7, "circle-stroke-color": "#111", "circle-stroke-width": 1.5 } });
    }
    for (const id of [...CLICKABLE, "smn-fill", "safety-fill"]) {
      map.on("click", id, (e) => { e.preventDefault(); popup(e, e.features[0]); });
      map.on("mouseenter", id, () => { map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", id, () => { map.getCanvas().style.cursor = ""; });
    }
    applyLayerToggles();
    drawEvents();
    drawRoutes();
    drawLibrary();
    loadLayerFiles();
  });
  map.on("click", async (e) => {
    if (e.defaultPrevented || !state.trip || readOnly() || selecting) return;
    // A click on a toll, camera, news item or any other map feature opens its card, not a new stop.
    const hit = map.queryRenderedFeatures([[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]], { layers: CLICKABLE.filter((id) => map.getLayer(id)) });
    if (hit.length) return;
    // A click on the planned route adds a stop there, in its place along the route (not at the end).
    // "On the route" = within 14 screen pixels of the line at this zoom.
    const routeLine = tripLine();
    const spot = routeLine.length > 1 ? locate([e.lngLat.lng, e.lngLat.lat], routeLine) : null;
    const kmPerPixel = (156543.03 * Math.cos((e.lngLat.lat * Math.PI) / 180)) / 2 ** map.getZoom() / 1000;
    if (spot && spot.offKm <= 14 * kmPerPixel && state.trip.plan.stops.length >= 2) {
      const { lat, lng } = e.lngLat;
      const place = await reverse(lat, lng);
      addStopAt(lat, lng, place?.name ?? null, "stop", place);
      return;
    }
    if (!document.querySelector('.tab[data-tab="plan"]').classList.contains("active")) return;
    const { lat, lng } = e.lngLat;
    addStop(lat, lng, await reverse(lat, lng));
  });
}

let popupRef = null;
/** Adds a point from the map (a station, hotel…) in the right place on the route, as a fuel stop, night or stop. */
function addStopAt(lat, lon, name, role, place = {}) {
  const stops = state.trip.plan.stops;
  const stop = newStop(lat, lon, name, place ?? {});
  if (stops.length < 2) { stops.push(stop); changed(); return; }
  const line = tripLine();
  const kms = line.length > 1 ? stops.map((st) => locate([st.lon, st.lat], line)?.km ?? 0) : stops.map((_, i) => i);
  const km = line.length > 1 ? locate([lon, lat], line)?.km ?? Infinity : Infinity;
  let index = stops.length - 1;
  for (let i = 1; i < stops.length; i++) if (km < kms[i]) { index = i; break; }
  stops.splice(index, 0, stop);
  state.trip.plan.stops = applyRole(stops, index, role);
  changed();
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
  } else if (p.layer === "stretch") {
    const e = state.data.events.find((x) => x.id === p.eventId);
    const s = e?.details?.stretches?.[p.index];
    if (s) {
      const st = stretchState(s);
      add("name", `${SEVERITY_LABELS[s.severity] ?? "Restricted"} · ${s.road}`);
      add("muted small", [s.direction, s.from && s.to ? `${s.from} → ${s.to}` : s.at ? `at ${s.at}` : null].filter(Boolean).join(" · "));
      add("", st.state === "active" ? `In force now (${windowText(st.window)})` : st.state === "upcoming" ? `Next: ${windowText(st.window)}` : "In force");
      const later = (s.windows ?? []).filter((w) => !w.end || Date.parse(w.end) > Date.now()).slice(0, 6).map(windowText);
      if (later.length > 1) add("small", `Times: ${later.join(" · ")}`);
      add("small", s.note);
      if (/^https?:\/\//.test(e.details.article ?? "")) box.append(el("div", { className: "small" }, el("a", { href: e.details.article, target: "_blank", rel: "noreferrer", textContent: "Article" })));
    }
  } else if (p.layer === "vialidad") {
    add("name", `Vialidad · RN ${p.route}: ${VIALIDAD_LABELS[p.status] ?? p.statusText}`);
    add("muted small", `${p.stretch} (${p.province})`);
    add("", p.notes);
  } else if (p.layer === "smn") {
    add("name", p.headline);
    add("muted small", p.expires ? `Until ${new Date(p.expires).toLocaleString("es-AR")}` : "");
    add("small", p.areaText);
  } else if (POINT_LAYERS.some((l) => `${l[0]}-dot` === feature.layer?.id)) {
    const which = feature.layer.id.replace("-dot", "");
    if (which === "tolls") { add("name", p.n || "Toll"); add("muted small", p.op); }
    else if (which === "cameras") { add("name", p.k === "red_light" ? "Red-light camera" : "Speed camera"); add("muted small", p.v ? `Limit ${p.v} km/h` : ""); }
    else if (which === "fuel") {
      add("name", [p.b, p.n].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(" · ") || "Fuel station");
      add("muted small", p.h ? `Hours: ${p.h}` : "");
      add("", p.s ? `Súper $${Math.round(p.s)}/L${p.d ? ` (${p.d})` : ""}` : "");
    } else if (which === "lodging") { add("name", p.n || (p.k === "camp" ? "Campsite" : "Hotel")); add("muted small", p.k === "camp" ? "Campsite" : "Hotel"); }
    else { add("name", p.n || "Mechanic"); add("muted small", "Repair shop"); }
    if (state.trip && !readOnly() && ["fuel", "lodging", "mechanics"].includes(which)) {
      const [lon, lat] = feature.geometry.coordinates;
      const name = which === "fuel" ? [p.b, p.n].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(" ") || "Fuel" : p.n || (which === "lodging" ? "Overnight" : "Mechanic");
      const addBtn = el("button", { className: "small secondary", textContent: "Add to trip", style: "margin-top:8px" });
      addBtn.addEventListener("click", () => {
        addStopAt(lat, lon, name, which === "fuel" ? "fuel" : which === "lodging" ? "night" : "stop");
        popupRef?.remove();
      });
      box.append(addBtn);
    }
  } else if (p.layer === "safety") {
    add("name", `${p.department}, ${p.province}`);
    add("", `Robberies ${p.year}: ${p.robberyRate} per 100,000 people (${p.level}). SNIC figures by department: for awareness only.`);
  }
  popupRef = new maplibregl.Popup({ closeButton: true }).setLngLat(e.lngLat).setDOMContent(box).addTo(map);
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
  let { data: events, error } = await db.from("live_event").select(EVENT_QUERY).order("last_report_at", { ascending: false });
  // Before the `details` column exists (server not updated yet), read events without exact stretches.
  if (error && /details/.test(error.message)) {
    ({ data: events, error } = await db.from("live_event").select(EVENT_QUERY.replace(",details", "")).order("last_report_at", { ascending: false }));
  }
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
  map.getSource("stretches").setData({ type: "FeatureCollection", features: stretchFeatures(state.data.events, new Date(), decodePolyline) });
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

let selecting = false;
const POINT_LAYERS = [
  // [file, colour, min zoom, labels]
  ["tolls", "#F5A623", 5, true], ["cameras", "#E53935", 7, false], ["fuel", "#5fd08a", 7, true],
  ["lodging", "#8e7cc3", 8, true], ["mechanics", "#7fa7c9", 8, true],
];
const CLICKABLE = ["stretches-line", "events-dot", "crime-dot", "vialidad-point", "vialidad-line", "events-ring", "crime-ring",
  "tolls-dot", "cameras-dot", "fuel-dot", "lodging-dot", "mechanics-dot"];
const LAYERS = {
  events: ["events-ring", "events-dot", "stretches-casing", "stretches-line"], crime: ["crime-ring", "crime-dot"], vialidad: ["vialidad-line", "vialidad-point"],
  smn: ["smn-fill", "smn-line"], safety: ["safety-fill"], radar: ["radar"], covP: ["cov-p"], covM: ["cov-m"], covC: ["cov-c"],
  ...Object.fromEntries(POINT_LAYERS.map(([n, , , label]) => [n, label ? [`${n}-dot`, `${n}-label`] : [`${n}-dot`]])),
};
const FILE_FOR = { safety: "safety-zones", covP: "coverage", covM: "coverage", covC: "coverage", tolls: "tolls", cameras: "cameras", fuel: "fuel", lodging: "lodging", mechanics: "mechanics" };

for (const box of document.querySelectorAll("[data-layer]")) {
  box.checked = !!state.layers[box.dataset.layer];
  box.addEventListener("change", () => {
    state.layers[box.dataset.layer] = box.checked;
    applyLayerToggles(); loadLayerFiles(); renderAlong();
    if (box.dataset.layer === "weather") renderBriefing();
  });
}
$("layersButton").addEventListener("click", () => {
  const open = $("layersPanel").hidden;
  $("layersPanel").hidden = !open;
  $("layersButton").setAttribute("aria-expanded", String(open));
});

function applyLayerToggles() {
  if (!map?.getLayer("events-dot")) return;
  for (const [key, ids] of Object.entries(LAYERS)) for (const id of ids) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", state.layers[key] ? "visible" : "none");
  if (!state.layers.weather) clearWeatherMarkers();
}

/** Loads the static files of the layers that are on, once each. */
const sourceFilled = new Set();
async function loadLayerFiles() {
  if (!map?.getSource("events")) return;
  for (const [key, file] of Object.entries(FILE_FOR)) {
    if (!state.layers[key]) continue;
    const source = file === "safety-zones" ? "safety" : file;
    const { [file]: data } = await ensureFiles([file]);
    if (file === "coverage") $("coverageNote").textContent = data ? `${data.features.length.toLocaleString("en")} cell sites. Circles show each site's estimated reach.` : "Not published yet: the weekly map build adds it.";
    if (!data || sourceFilled.has(source)) continue;
    if (file === "safety-zones") for (const f of data.features) f.properties.layer = "safety";
    map.getSource(source).setData(data);
    sourceFilled.add(source);
  }
  if (state.layers.radar) loadRadar();
}

let radarLoaded = false;
async function loadRadar() {
  if (radarLoaded) return;
  radarLoaded = true;
  try {
    const info = await (await fetch(RAINVIEWER)).json();
    const frame = info.radar?.past?.at(-1);
    if (!frame) throw new Error("no frame");
    map.addSource("radar", { type: "raster", tileSize: 256, maxzoom: 7, attribution: "RainViewer",
      tiles: [`${info.host}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`] });
    map.addLayer({ id: "radar", type: "raster", source: "radar", paint: { "raster-opacity": 0.65 } }, "phone-line");
    applyLayerToggles();
  } catch (_) { radarLoaded = false; }
}

function renderAlong() {
  const box = $("along");
  box.replaceChildren();
  const line = tripLine();
  if (!state.trip || line.length < 2) { box.append(el("p", { className: "muted", textContent: "Open a trip to see what's along it." })); return; }
  const { road, crime } = alongTrip(line, state.data, new Date(), decodePolyline);
  const shown = road.filter((r) => ((r.type === "event" || r.type === "stretch") && state.layers.events) || (r.type === "vialidad" && state.layers.vialidad) || (r.type === "smn" && state.layers.smn));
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
  if (r.type === "stretch") {
    const { stretch } = i;
    const st = stretchState(stretch);
    title = `${SEVERITY_LABELS[stretch.severity] ?? "Restricted"} · ${stretch.road}`;
    detail = `${st.state === "upcoming" ? `Next ${windowText(st.window)}` : st.window ? `Now, ${windowText(st.window)}` : "In force"}${stretch.note ? `. ${stretch.note}` : ""}`;
    colour = stretch.severity === "closed" ? "#E53935" : "#F5A623";
  } else if (r.type === "event") { title = `${KINDS[i.kind] ?? i.kind}${i.route ? ` · ${i.route}` : ""}`; detail = i.summary; colour = eventColour(i); }
  else if (r.type === "vialidad") { title = `Vialidad · RN ${i.route}: ${VIALIDAD_LABELS[i.status] ?? i.statusText}`; detail = `${i.stretch}${i.notes ? `. ${i.notes}` : ""}`; colour = vialidadColour(i); }
  else { title = i.headline; detail = i.areaText; colour = SMN_COLOURS[i.colour]; }
  const node = el("div", { className: "along" },
    el("div", { className: "km", textContent: `km ${Math.round(r.km)}${r.offKm >= 1 ? `, ${Math.round(r.offKm)} km off the route` : ""}` }),
    el("div", { className: "name", textContent: title }),
    detail ? el("div", { className: "small", textContent: detail }) : null);
  node.style.borderLeftColor = colour;
  return node;
}

// ---------- Select area: what's in a box on the map right now, and a download of it ----------

$("areaButton").addEventListener("click", () => setSelecting(!selecting));
function setSelecting(on) {
  selecting = on;
  $("areaButton").setAttribute("aria-pressed", String(on));
  $("mapWrap").classList.toggle("selecting", on);
  if (!map) return;
  if (on) { map.dragPan.disable(); map.boxZoom.disable(); } else { map.dragPan.enable(); map.boxZoom.enable(); }
}

let dragStart = null;
function setUpAreaSelect() {
  const canvas = map.getCanvasContainer();
  canvas.addEventListener("pointerdown", (e) => {
    if (!selecting || e.button !== 0) return;
    const r = canvas.getBoundingClientRect();
    dragStart = [e.clientX - r.left, e.clientY - r.top];
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!dragStart) return;
    const r = canvas.getBoundingClientRect();
    const p = [e.clientX - r.left, e.clientY - r.top];
    Object.assign($("areaBox").style, { left: `${Math.min(p[0], dragStart[0])}px`, top: `${Math.min(p[1], dragStart[1])}px`, width: `${Math.abs(p[0] - dragStart[0])}px`, height: `${Math.abs(p[1] - dragStart[1])}px` });
    $("areaBox").hidden = false;
  });
  canvas.addEventListener("pointerup", (e) => {
    if (!dragStart) return;
    const r = canvas.getBoundingClientRect();
    const end = [e.clientX - r.left, e.clientY - r.top];
    const start = dragStart;
    dragStart = null;
    if (Math.abs(end[0] - start[0]) < 8 || Math.abs(end[1] - start[1]) < 8) { $("areaBox").hidden = true; return; }
    const a = map.unproject(start), b = map.unproject(end);
    setSelecting(false);
    showArea(bboxFrom([a.lng, a.lat], [b.lng, b.lat]));
  });
}

let currentArea = null;
async function showArea(bbox, refresh = false) {
  currentArea = bbox;
  const card = $("areaCard");
  card.hidden = false;
  card.replaceChildren(el("div", { className: "muted small", textContent: "Reading what's in this area…" }));
  if (refresh) await loadEvents();
  const files = await ensureFiles(["coverage", "fuel", "lodging", "mechanics", "tolls", "cameras", "towns"]);
  const takenAt = new Date();
  const size = bboxKm(bbox);
  const feats = (n) => files[n]?.features ?? [];
  const pointFeature = (x, props) => ({ type: "Feature", properties: props, geometry: { type: "Point", coordinates: [x.lon, x.lat] } });
  const events = state.data.events.filter((e) => isActive(e) && inBbox([e.lon, e.lat], bbox));
  const roadEvents = events.filter((e) => e.kind !== "crime"), crime = events.filter((e) => e.kind === "crime");
  const stretchLines = stretchFeatures(state.data.events, takenAt, decodePolyline).filter((f) => lineTouches(f.geometry.coordinates, bbox));
  const vialidad = state.data.stretches.filter((s) => [s.from, s.to].some((p) => p && inBbox([p.lon, p.lat], bbox)));
  const warnings = state.data.warnings.filter((w) => w.polygons.some((ring) => ringTouches(ring, bbox)));
  const sites = feats("coverage");
  const center = [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2];
  const weather = await currentWeather(center);
  if (currentArea !== bbox) return;

  const row = (label, value) => el("div", { className: "row2" }, el("span", { textContent: label }), el("span", { textContent: value }));
  const head = el("div", { className: "ctitle" }, "This area", el("span", { className: "right muted small", textContent: `${Math.round(size.width)} × ${Math.round(size.height)} km · ${hhmm(takenAt)}` }));
  const parts = [head];
  if (weather) parts.push(row("Weather now", `${Math.round(weather.temperature_2m)}°, ${sky(weather.weather_code)}, wind ${Math.round(weather.wind_speed_10m)} gusts ${Math.round(weather.wind_gusts_10m)} km/h from the ${compass(weather.wind_direction_10m)}`));
  parts.push(row("Road news", roadEvents.length ? `${roadEvents.length} in force${stretchLines.length ? `, ${stretchLines.length} exact stretches` : ""}` : "nothing reported"));
  for (const e of roadEvents.slice(0, 4)) parts.push(el("div", { className: "small muted", textContent: `• ${KINDS[e.kind] ?? e.kind}${e.route ? ` · ${e.route}` : ""}: ${e.summary ?? ""}` }));
  parts.push(row("Vialidad", vialidad.length ? `${vialidad.length} problem${vialidad.length > 1 ? "s" : ""}` : "nothing"));
  parts.push(row("SMN warnings", warnings.length ? warnings.map((w) => w.headline).slice(0, 2).join("; ") : "none"));
  parts.push(row("Robberies in the news", String(crime.length)));
  parts.push(el("div", { className: "ctitle", style: "margin-top:10px", textContent: "Cell coverage (estimate)" }));
  if (!files.coverage) parts.push(el("div", { className: "muted small", textContent: "Coverage map not published yet." }));
  else {
    for (const [o, name, colour] of [["p", "Personal", "#00B5E2"], ["m", "Movistar", "#5BC236"], ["c", "Claro", "#E5332A"]]) {
      const mine = sites.filter((f) => f.properties.o === o);
      const share = coverageShare(mine, bbox);
      const bar = el("div", { className: "bar" }, el("i", { style: `width:${Math.round(share * 100)}%;background:${colour}` }));
      parts.push(el("div", { style: "padding:4px 0" }, row(name, `${Math.round(share * 100)}% of the area · ${pointsIn(mine, bbox).length} sites`), bar));
    }
  }
  const counts = { fuel: pointsIn(feats("fuel"), bbox), lodging: pointsIn(feats("lodging"), bbox), mechanics: pointsIn(feats("mechanics"), bbox), tolls: pointsIn(feats("tolls"), bbox), cameras: pointsIn(feats("cameras"), bbox) };
  parts.push(row("Fuel · lodging · mechanics", `${counts.fuel.length} · ${counts.lodging.length} · ${counts.mechanics.length}`));
  parts.push(row("Tolls · cameras", `${counts.tolls.length} · ${counts.cameras.length}`));

  const download = el("button", { className: "primary small", textContent: "Download" });
  download.addEventListener("click", () => {
    const data = areaGeoJSON(bbox, takenAt.toISOString(), {
      roadNews: roadEvents.map((e) => pointFeature(e, { kind: e.kind, route: e.route, place: e.place, status: e.status, summary: e.summary, last_report_at: e.last_report_at, sources: (e.sources ?? []).map((s) => s.url) })),
      stretches: stretchLines.map((f) => { const ev = state.data.events.find((x) => x.id === f.properties.eventId); const st = ev.details.stretches[f.properties.index]; return { ...f, properties: { road: st.road, direction: st.direction, from: st.from, to: st.to, severity: st.severity, windows: st.windows, note: st.note, state: f.properties.state } }; }),
      vialidad: vialidad.map((s) => ({ type: "Feature", properties: { route: s.route, status: s.status, stretch: s.stretch, notes: s.notes }, geometry: s.from && s.to ? { type: "LineString", coordinates: [[s.from.lon, s.from.lat], [s.to.lon, s.to.lat]] } : { type: "Point", coordinates: [(s.from ?? s.to).lon, (s.from ?? s.to).lat] } })),
      smn: warnings.flatMap((w) => w.polygons.map((ring) => ({ type: "Feature", properties: { headline: w.headline, colour: w.colour, expires: w.expires }, geometry: { type: "Polygon", coordinates: [ring] } }))),
      crime: crime.map((e) => pointFeature(e, { summary: e.summary, place: e.place, last_report_at: e.last_report_at })),
      coverage: pointsIn(sites, bbox), ...counts,
      weather: weather ? [{ type: "Feature", properties: { ...weather }, geometry: { type: "Point", coordinates: center } }] : [],
    });
    const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/geo+json" }));
    const a = el("a", { href: url, download: areaFileName(takenAt) });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  });
  const again = el("button", { className: "secondary small", textContent: "Refresh" });
  again.addEventListener("click", () => showArea(bbox, true));
  const close = el("button", { className: "ghost small", textContent: "✕", title: "Close" });
  close.addEventListener("click", () => { $("areaCard").hidden = true; $("areaBox").hidden = true; currentArea = null; });
  parts.push(el("div", { className: "actions" }, download, again, close));
  parts.push(el("div", { className: "muted small", style: "margin-top:6px", textContent: "GeoJSON file: opens in Google Earth, QGIS, geojson.io and most map apps." }));
  card.replaceChildren(...parts);
  // Keep the box on the map where it was drawn, as the map moves.
  placeAreaBox();
}

function placeAreaBox() {
  if (!currentArea || !map) return;
  const a = map.project([currentArea[0], currentArea[3]]), b = map.project([currentArea[2], currentArea[1]]);
  Object.assign($("areaBox").style, { left: `${a.x}px`, top: `${a.y}px`, width: `${b.x - a.x}px`, height: `${b.y - a.y}px` });
  $("areaBox").hidden = false;
}

async function currentWeather([lon, lat]) {
  try {
    const res = await fetch(`${OPEN_METEO}?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&current=temperature_2m,weather_code,wind_speed_10m,wind_gusts_10m,wind_direction_10m,precipitation&wind_speed_unit=kmh&timezone=GMT`);
    return res.ok ? (await res.json()).current : null;
  } catch (_) { return null; }
}

start();

// ---------- Route library (Phase 6, L7) ----------
// Reads and writes the Supabase table `route`, shared with the phone. Until that table exists it says so.

const libraryOpen = () => document.querySelector('.tab[data-tab="library"]')?.classList.contains("active");

async function loadLibrary() {
  const { data, error } = await db.from("route").select("*").is("deleted_at", null).order("edited_at", { ascending: false });
  state.library.missing = tableMissing(error);
  $("libraryStatus").textContent = state.library.missing
    ? "The route library isn't set up on the server yet (its table is waiting for Harold's OK)."
    : error ? `Couldn't load the library: ${error.message}` : "";
  state.library.routes = error ? [] : data.map(normaliseRoute);
  // A link from the phone ("Open in the web planner") opens the route.
  const wanted = new URLSearchParams(location.search).get("route");
  if (wanted && state.library.routes.some((r) => r.id === wanted.toLowerCase())) {
    selectTab("library");
    pickRoute(wanted.toLowerCase());
  }
  renderLibrary();
}

function libraryFilter() {
  const [minKm, maxKm] = ($("libLength").value || "-").split("-").map((v) => (v === "" ? null : Number(v)));
  let bbox = null;
  if ($("libOnMap").checked && map) {
    const b = map.getBounds();
    bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  }
  return {
    text: $("librarySearch").value, bbox, minKm, maxKm, pavedOnly: $("libPaved").checked, curvy: $("libCurvy").checked,
    minRating: $("libRated").checked ? 4 : null,
  };
}

function shownRoutes() { return filterRoutes(state.library.routes, libraryFilter()); }

function renderLibrary() {
  const list = $("libraryList");
  list.replaceChildren();
  const routes = shownRoutes();
  if (!state.library.missing && !state.library.routes.length) {
    list.append(el("p", { className: "muted", textContent: "No saved routes yet. Save one on the phone, or plan a trip here and press Save to library." }));
  } else if (!state.library.missing && !routes.length) {
    list.append(el("p", { className: "muted", textContent: "No route matches. Try fewer filters." }));
  }
  for (const r of routes) {
    const open = r.id === state.library.selected;
    const card = el("div", { className: `card trip${open ? " selected" : ""}` },
      el("div", { className: "name", textContent: r.name }),
      el("div", { className: "facts" }, ...routeFacts(r).map((f) => el("span", { className: "badge", textContent: f }))),
      el("div", { className: "muted small", textContent: [SOURCE_LABELS[r.source] ?? r.source, r.sourceDetail, ...r.tags.map((t) => TAG_LABELS[t] ?? t)].filter(Boolean).join(" · ") }));
    if (open) {
      for (const review of r.reviews.slice(0, 3)) {
        card.append(el("div", { className: "small", textContent: `${"★".repeat(review.stars)} ${(review.tags ?? []).map((t) => TAG_LABELS[t] ?? t).join(", ")}${review.text ? ` — ${review.text}` : ""}` }));
      }
      const plan = el("button", { className: "secondary small", textContent: "Plan a trip on it" });
      plan.addEventListener("click", (e) => { e.stopPropagation(); planFromRoute(r); });
      card.append(el("div", { className: "actions" }, plan));
    }
    card.addEventListener("click", () => pickRoute(r.id));
    list.append(card);
  }
  drawLibrary();
}

function pickRoute(id) {
  state.library.selected = id;
  const r = state.library.routes.find((x) => x.id === id);
  if (r && map && r.line.length > 1) {
    const b = new maplibregl.LngLatBounds();
    for (const p of r.line) b.extend(p);
    map.fitBounds(b, { padding: 60, maxZoom: 12 });
  }
  renderLibrary();
}

function drawLibrary() {
  if (!map?.getSource("library")) return;
  const routes = libraryOpen() ? shownRoutes() : [];
  map.getSource("library").setData({ type: "FeatureCollection", features: routes.filter((r) => r.line.length > 1)
    .sort((a, b) => (a.id === state.library.selected) - (b.id === state.library.selected))
    .map((r) => lineFeature(r.line, { id: r.id, selected: r.id === state.library.selected })) });
}

/** A new trip with the route's ends as start and finish and a few via points on it, so the router follows it. */
function planFromRoute(r) {
  if (!confirmLeave()) return;
  const plan = newPlan();
  const pick = [0, 0.25, 0.5, 0.75, 1].map((f) => r.line[Math.round(f * (r.line.length - 1))]);
  pick.forEach(([lon, lat], i) => {
    const stop = newStop(lat, lon);
    if (i > 0 && i < pick.length - 1) stop.kind = "via";
    plan.stops.push(stop);
  });
  state.trip = { id: uuid(), name: r.name, startDate: "", status: "planned", plan, previousRev: 0, row: null };
  state.dirty = true;
  renderPlan();
  selectTab("plan");
  fitToPlan();
}

for (const id of ["librarySearch", "libOnMap", "libPaved", "libCurvy", "libRated", "libLength"]) {
  $(id).addEventListener(id === "librarySearch" ? "input" : "change", renderLibrary);
}

// Save the previewed (or phone-routed) line of the open trip to the library.
let saveTags = new Set();
$("saveToLibrary").addEventListener("click", () => {
  if (state.library.missing) { $("saveMessage").textContent = "The route library isn't set up on the server yet."; return; }
  if (tripLine().length < 2) { $("saveMessage").textContent = "There's no route to save yet."; return; }
  saveTags = new Set();
  $("libName").value = state.trip?.name ?? "";
  const tags = $("libTags");
  tags.replaceChildren(...SAVE_TAGS.map((t) => {
    const box = el("input", { type: "checkbox" });
    box.addEventListener("change", () => (box.checked ? saveTags.add(t) : saveTags.delete(t)));
    return el("label", { className: "chip" }, box, ` ${TAG_LABELS[t]}`);
  }));
  $("libSaveMessage").textContent = "";
  $("librarySave").hidden = false;
  selectTab("library");
});
$("libSaveCancel").addEventListener("click", () => { $("librarySave").hidden = true; });
$("libSaveConfirm").addEventListener("click", async () => {
  const p = state.trip?.plan;
  const detail = p ? [PROFILES[p.profile]?.label, p.avoid.tolls && "no tolls", p.avoid.highways && "no highways"].filter(Boolean).join(", ") : null;
  const made = rowForNewRoute({ name: $("libName").value, line: tripLine(), tags: [...saveTags], detail });
  if (made.error) { $("libSaveMessage").textContent = made.error; return; }
  $("libSaveMessage").textContent = "Saving…";
  const { error } = await db.from("route").insert(made.row);
  if (error) { $("libSaveMessage").textContent = `Couldn't save: ${error.message}`; return; }
  $("librarySave").hidden = true;
  state.library.selected = made.row.id;
  await loadLibrary();
});
