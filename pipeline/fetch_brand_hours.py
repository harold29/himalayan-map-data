#!/usr/bin/env python3
"""Downloads fuel station opening hours from the brands' public station finders.

Usage: fetch_brand_hours.py OUT.json

Only about 10% of Argentine stations have opening hours on OpenStreetMap. Two brands publish them for
every station in the finders on their websites, which the pages load without any login:
  - Shell (find.shell.com): an "open 24 hours" flag on each station, and forecourt hours per station.
  - Axion (axionenergy.com/estaciones-de-servicio): hours for each day of the week.
YPF's finder refuses requests that don't come from its own page, so YPF is not included.

Writes a list of {brand, id, lat, lon, hours} with hours in OSM opening_hours syntax ("24/7",
"Mo-Fr 06:00-22:00; Sa,Su 07:00-21:00"). Nothing else is kept (no phone numbers, emails or names).
These are the companies' websites, not open data: they can change or block them at any time, so the
build carries on without this file (and uses the last kept copy) when a fetch fails.
"""
import json
import os
import ssl
import sys
import time
import urllib.parse
import urllib.request

USER_AGENT = "himalayan-map-data/1.0 (personal touring app, weekly build)"
ARGENTINA = (-55.2, -73.6, -21.7, -53.6)  # south, west, north, east
DAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"]
PAUSE = 0.3  # seconds between requests to the same site

SHELL_BOUNDS = "https://shellretaillocator.geoapp.me/api/v2/locations/within_bounds"
SHELL_STATION = "https://shellretaillocator.geoapp.me/api/v2/locations/{id}"
AXION = "https://www.axionenergy.com/wp-json/axion/v1/estaciones"


# Axion's server leaves the intermediate certificate out of its chain (browsers fetch it themselves).
# The public DigiCert intermediate is kept here so the connection is still verified up to the root.
TLS = ssl.create_default_context()
TLS.load_verify_locations(os.path.join(os.path.dirname(os.path.abspath(__file__)), "data",
                                       "digicert-global-g2-tls-rsa-sha256-2020-ca1.pem"))


def get_json(url, params):
    full = url + "?" + urllib.parse.urlencode(params, doseq=True)
    req = urllib.request.Request(full, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=60, context=TLS) as r:
                return json.load(r)
        except Exception:
            if attempt == 3:
                raise
            time.sleep(2 ** attempt)


# MARK: - Hours

def week_to_osm(spans_by_day):
    """[spans for Mo … Su], each a list of "HH:MM-HH:MM" (empty = closed) → OSM opening_hours, or None."""
    if all(not s for s in spans_by_day):
        return None
    norm = []
    for spans in spans_by_day:
        out = []
        for span in spans:
            start, end = span.split("-")
            if end in ("23:59", "00:00"):  # to midnight
                end = "24:00"
            out.append(f"{start}-{end}")
        norm.append(",".join(out) or "off")
    if all(n == "00:00-24:00" for n in norm):
        return "24/7"
    if len(set(norm)) == 1:
        return norm[0]
    # Join runs of days with the same hours: "Mo-Fr 06:00-22:00; Sa,Su 07:00-21:00".
    groups = {}
    for i, n in enumerate(norm):
        groups.setdefault(n, []).append(i)
    parts = []
    for n, days in sorted(groups.items(), key=lambda g: g[1][0]):
        runs, run = [], [days[0]]
        for d in days[1:]:
            if d == run[-1] + 1:
                run.append(d)
            else:
                runs.append(run)
                run = [d]
        runs.append(run)
        text = ",".join(DAYS[r[0]] if len(r) == 1 else
                        f"{DAYS[r[0]]},{DAYS[r[1]]}" if len(r) == 2 else
                        f"{DAYS[r[0]]}-{DAYS[r[-1]]}" for r in runs)
        parts.append(f"{text} {n}")
    return "; ".join(parts)


def valid_span(text):
    try:
        start, end = text.split("-")
        for t in (start, end):
            h, m = t.split(":")
            if not (0 <= int(h) <= 24 and 0 <= int(m) < 60 and len(h) == 2 and len(m) == 2):
                return False
        return True
    except ValueError:
        return False


# MARK: - Axion

AXION_DAYS = ["lunes", "martes", "miercoles", "jueves", "viernes", "sabado", "domingo"]


def axion_hours(item):
    """Per-day fields such as lunesHorarios = "06:00-22:00" or "00:00-02:00, 06:00-24:00"."""
    days = []
    for day in AXION_DAYS:
        raw = (item.get(day + "Horarios") or "").strip()
        if not raw:
            return None  # a day missing means the station didn't list hours, not that it's closed
        if raw.lower() in ("cerrado", "cerrada"):
            days.append([])
            continue
        spans = [s.strip() for s in raw.split(",")]
        if not all(valid_span(s) for s in spans):
            return None
        days.append(spans)
    return week_to_osm(days)


def parse_coordinate(text):
    try:
        return float(str(text).replace(",", "."))
    except ValueError:
        return None


def fetch_axion():
    data = get_json(AXION, {"top": 1000, "filters": "Title eq 'EESS'"})
    if not data.get("ok"):
        raise RuntimeError("Axion finder answered without ok")
    stations = []
    for item in data.get("items", []):
        if (item.get("estado") or "abierta").lower() != "abierta":
            continue
        lat, lon = parse_coordinate(item.get("Latitud")), parse_coordinate(item.get("Longitud"))
        hours = axion_hours(item)
        if lat is None or lon is None or hours is None:
            continue
        stations.append({"brand": "Axion", "id": str(item.get("PBL") or item.get("id")), "lat": lat, "lon": lon,
                         "hours": hours})
    return stations


# MARK: - Shell

SHELL_DAYS = {"Mon": 0, "Tue": 1, "Wed": 2, "Thu": 3, "Fri": 4, "Sat": 5, "Sun": 6}


def shell_hours(detail):
    """forecourt_opening_hours = [{"days": ["Mon", "Sun"], "hours": [["06:00", "22:00"]]}, …].
    Two days are a range (Mon to Sun); one day is that day alone."""
    if detail.get("forecourt_open_status") == "twenty_four_hour" or detail.get("open_status") == "twenty_four_hour":
        return "24/7"
    rules = detail.get("forecourt_opening_hours") or detail.get("opening_hours") or []
    if not rules:
        return None
    days = [None] * 7
    for rule in rules:
        names = rule.get("days") or []
        idx = [SHELL_DAYS.get(n) for n in names]
        if not idx or None in idx:
            return None
        covered = list(range(idx[0], idx[-1] + 1)) if len(idx) == 2 else idx
        spans = [f"{a}-{b}" for a, b in rule.get("hours") or []]
        if not all(valid_span(s) for s in spans):
            return None
        for d in covered:
            days[d] = (days[d] or []) + spans
    if any(d is None for d in days):
        return None  # a day not listed: unknown, not closed
    return week_to_osm(days)


def shell_in(bounds, found, depth=0):
    """Shell's finder answers with clusters for a large area; ask again inside each cluster."""
    s, w, n, e = bounds
    data = get_json(SHELL_BOUNDS, {"sw[]": [s, w], "ne[]": [n, e], "autoload": "true", "format": "json",
                                   "locale": "es_AR"})
    time.sleep(PAUSE)
    for loc in data.get("locations", []):
        if loc.get("country_code") == "AR" and not loc.get("inactive"):
            found[loc["id"]] = loc
    for cluster in data.get("clusters", []):
        b = cluster.get("bounds") or {}
        sw, ne = b.get("sw"), b.get("ne")
        if not sw or not ne or depth > 12:
            continue
        inner = (sw[0], sw[1], ne[0], ne[1])
        if inner == tuple(bounds):
            # The cluster covers the whole box: split it in four instead.
            mid_lat, mid_lon = (s + n) / 2, (w + e) / 2
            for q in ((s, w, mid_lat, mid_lon), (s, mid_lon, mid_lat, e), (mid_lat, w, n, mid_lon), (mid_lat, mid_lon, n, e)):
                shell_in(q, found, depth + 1)
        else:
            pad = 0.0005
            shell_in((inner[0] - pad, inner[1] - pad, inner[2] + pad, inner[3] + pad), found, depth + 1)


def fetch_shell():
    found = {}
    shell_in(ARGENTINA, found)
    stations = []
    for loc in found.values():
        if "twenty_four_hour" in (loc.get("amenities") or []):
            hours = "24/7"
        else:
            detail = get_json(SHELL_STATION.format(id=urllib.parse.quote(str(loc["id"]))), {"locale": "es_AR", "format": "json"})
            time.sleep(PAUSE)
            hours = shell_hours(detail)
        if hours:
            stations.append({"brand": "Shell", "id": str(loc["id"]), "lat": loc["lat"], "lon": loc["lng"], "hours": hours})
    return stations, len(found)


def main(out_path):
    stations, counts = [], {}
    for name, fetch in (("shell", fetch_shell), ("axion", fetch_axion)):
        try:
            result = fetch()
            got, seen = (result if isinstance(result, tuple) else (result, len(result)))
            stations += got
            counts[name] = {"stations": seen, "with_hours": len(got)}
        except Exception as error:  # one brand failing shouldn't lose the other
            counts[name] = {"error": str(error)[:200]}
    if not stations:
        sys.exit("No brand station hours fetched: " + json.dumps(counts))
    stations.sort(key=lambda s: (s["brand"], s["id"]))
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(stations, f, ensure_ascii=False, indent=0)
    print(json.dumps(counts, sort_keys=True))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
