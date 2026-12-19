// A large, dark date picker (the browser's own one is tiny and looks different in every browser).
// attachDatePicker(button, { get: () => "2026-12-20" | "", set: (day) => … }). Monday first, Argentina dates.

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEK = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const pad = (n) => String(n).padStart(2, "0");
const iso = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}`;
/** Today in Argentina (UTC−3), as "YYYY-MM-DD". */
export function todayAR(now = new Date()) {
  return new Date(now.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
}
export function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** "Sat 20 Dec 2026". */
export function longDay(day) {
  if (!day) return "";
  const d = new Date(`${day}T12:00:00Z`);
  return `${DAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].slice(0, 3)} ${d.getUTCFullYear()}`;
}

export function attachDatePicker(button, { get, set }) {
  let pop = null, view = null;
  const close = () => { pop?.remove(); pop = null; document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", onKey); };
  const outside = (e) => { if (pop && !pop.contains(e.target) && e.target !== button) close(); };
  const onKey = (e) => { if (e.key === "Escape") { close(); button.focus(); } };
  const pick = (day) => { set(day); close(); button.focus(); };

  function render() {
    const value = get();
    const today = todayAR();
    const [y, m] = view;
    const first = new Date(Date.UTC(y, m, 1));
    const lead = (first.getUTCDay() + 6) % 7;
    const daysIn = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    pop.replaceChildren();
    const head = document.createElement("div");
    head.className = "dp-head";
    const prev = navButton("‹", "Previous month", () => { view = m === 0 ? [y - 1, 11] : [y, m - 1]; render(); });
    const next = navButton("›", "Next month", () => { view = m === 11 ? [y + 1, 0] : [y, m + 1]; render(); });
    const title = document.createElement("div");
    title.className = "dp-title";
    title.textContent = `${MONTHS[m]} ${y}`;
    head.append(prev, title, next);
    const grid = document.createElement("div");
    grid.className = "dp-grid";
    for (const w of WEEK) { const c = document.createElement("div"); c.className = "dp-week"; c.textContent = w; grid.append(c); }
    for (let i = 0; i < lead; i++) grid.append(document.createElement("div"));
    for (let d = 1; d <= daysIn; d++) {
      const day = iso(y, m, d);
      const b = document.createElement("button");
      b.type = "button";
      b.className = "dp-day" + (day === value ? " selected" : "") + (day === today ? " today" : "") + (day < today ? " past" : "");
      b.textContent = String(d);
      b.setAttribute("aria-label", longDay(day));
      b.addEventListener("click", () => pick(day));
      grid.append(b);
    }
    const foot = document.createElement("div");
    foot.className = "dp-foot";
    foot.append(
      textButton("Today", () => pick(today)),
      textButton("Tomorrow", () => pick(addDays(today, 1))),
      textButton("This Saturday", () => { const d = new Date(`${today}T12:00:00Z`); pick(addDays(today, (6 - d.getUTCDay() + 7) % 7 || 7)); }),
      textButton("Clear", () => pick("")),
    );
    pop.append(head, grid, foot);
  }

  button.addEventListener("click", () => {
    if (pop) { close(); return; }
    const value = get() || todayAR();
    view = [Number(value.slice(0, 4)), Number(value.slice(5, 7)) - 1];
    pop = document.createElement("div");
    pop.className = "datepicker";
    pop.setAttribute("role", "dialog");
    button.parentElement.append(pop);
    render();
    pop.querySelector(".dp-day.selected, .dp-day.today")?.focus();
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", onKey);
  });
}

function navButton(text, label, onClick) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "dp-nav"; b.textContent = text; b.setAttribute("aria-label", label);
  b.addEventListener("click", onClick);
  return b;
}
function textButton(text, onClick) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "dp-text"; b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}
