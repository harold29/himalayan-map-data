#!/usr/bin/env python3
"""Exports the map layers the web planner shows (motorcycle-app docs/web-planner.md) as small GeoJSON files.
Browsers can't read Release assets (no CORS), so GitHub Pages serves them from docs/planner/.

Usage: export_planner_layers.py POIS.sqlite SPEEDS.sqlite OUT_DIR [OPENCELLID_722.csv.gz]

Writes, each a FeatureCollection with short property names to stay small:
  tolls.geojson      toll booths and plazas: n name, op operator
  cameras.geojson    speed and red-light cameras: k kind, v maxspeed
  fuel.geojson       fuel stations: n name, b brand, h opening hours, s super price (ARS/L), d price date
  lodging.geojson    hotels and campsites: k kind (hotel/camp), n name
  mechanics.geojson  repair shops: n name
  towns.geojson      cities, towns and villages: n name, k kind (for suggestions along a route)
  safety-zones.geojson  SNIC robbery rate by department (export_safety_geojson.py)
  coverage.geojson   (only with the OpenCelliD file) cell sites of Personal, Movistar and Claro: o operator
                     (p/m/c), r range in metres, t best radio. Sites within about 500 m are merged per operator.
Coordinates are rounded to 5 decimals (about 1 m). Prints counts as JSON.
"""
import csv
import gzip
import json
import os
import sqlite3
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import export_safety_geojson  # noqa: E402

DECIMALS = 5
# MCC 722 networks (ITU and OpenCelliD listings): Personal 34/340/341, Movistar 7/70, Claro 310/320/330.
OPERATORS = {34: "p", 340: "p", 341: "p", 7: "m", 70: "m", 310: "c", 320: "c", 330: "c"}
GRID_DEGREES = 0.005
RADIO_RANK = {"GSM": 0, "CDMA": 0, "UMTS": 1, "LTE": 2, "NR": 3}
# OpenCelliD's range is an estimate from phones' reports; very large values are mostly bad data.
MIN_RANGE, MAX_RANGE, DEFAULT_RANGE = 500, 10_000, 2_000


def point(lat, lon, props):
    return {"type": "Feature", "properties": {k: v for k, v in props.items() if v not in (None, "")},
            "geometry": {"type": "Point", "coordinates": [round(lon, DECIMALS), round(lat, DECIMALS)]}}


def write(out_dir, name, features):
    with open(os.path.join(out_dir, name), "w") as f:
        json.dump({"type": "FeatureCollection", "features": features}, f, ensure_ascii=False, separators=(",", ":"))
    return len(features)


def _table_rows(db, sql):
    try:
        return db.execute(sql).fetchall()
    except sqlite3.OperationalError:
        return []  # a build without that table: an empty layer


def coverage(csv_path):
    """[(lat, lon, operator, range, radio)] merged on a grid per operator."""
    sites = {}
    opener = gzip.open if csv_path.endswith(".gz") else open
    with opener(csv_path, "rt", encoding="utf-8", newline="") as f:
        for row in csv.reader(f):
            if len(row) < 13 or row[0] == "radio":
                continue
            try:
                mcc, net = int(row[1]), int(row[2])
                lon, lat = float(row[6]), float(row[7])
                rng = int(float(row[8] or 0))
            except ValueError:
                continue
            op = OPERATORS.get(net) if mcc == 722 else None
            if not op or not (-56 <= lat <= -21 and -74 <= lon <= -53):
                continue
            key = (op, round(lat / GRID_DEGREES), round(lon / GRID_DEGREES))
            s = sites.setdefault(key, [0.0, 0.0, 0, [], row[0]])
            s[0] += lat
            s[1] += lon
            s[2] += 1
            if rng > 0:
                s[3].append(rng)
            if RADIO_RANK.get(row[0], 0) > RADIO_RANK.get(s[4], 0):
                s[4] = row[0]
    out = []
    for (op, _, _), (lat_sum, lon_sum, n, ranges, radio) in sites.items():
        ranges.sort()
        rng = ranges[len(ranges) // 2] if ranges else DEFAULT_RANGE
        out.append((lat_sum / n, lon_sum / n, op, max(MIN_RANGE, min(MAX_RANGE, rng)), radio))
    return out


def export(pois_path, speeds_path, out_dir, csv_path=None):
    os.makedirs(out_dir, exist_ok=True)
    counts = {}
    db = sqlite3.connect(pois_path)
    counts["tolls"] = write(out_dir, "tolls.geojson", [
        point(lat, lon, {"n": name, "op": op})
        for name, op, lat, lon in _table_rows(db, "SELECT name, operator, latitude, longitude FROM toll")])
    fuel = []
    for name, hours, tags, lat, lon in _table_rows(
            db, "SELECT name, openingHours, tags, latitude, longitude FROM poi WHERE kind = 'fuel'"):
        t = json.loads(tags or "{}")
        price = t.get("price:super")
        fuel.append(point(lat, lon, {"n": name, "b": t.get("brand"), "h": hours or t.get("opening_hours"),
                                     "s": int(float(price)) if price and price.replace(".", "", 1).isdigit() else None,
                                     "d": t.get("price:super:date")}))
    counts["fuel"] = write(out_dir, "fuel.geojson", fuel)
    counts["lodging"] = write(out_dir, "lodging.geojson", [
        point(lat, lon, {"k": kind, "n": name})
        for kind, name, lat, lon in _table_rows(
            db, "SELECT kind, name, latitude, longitude FROM poi WHERE kind IN ('hotel', 'camp')")])
    counts["mechanics"] = write(out_dir, "mechanics.geojson", [
        point(lat, lon, {"n": name})
        for name, lat, lon in _table_rows(db, "SELECT name, latitude, longitude FROM repair")])
    counts["towns"] = write(out_dir, "towns.geojson", [
        point(lat, lon, {"n": name, "k": kind})
        for name, kind, lat, lon in _table_rows(
            db, "SELECT name, kind, latitude, longitude FROM place WHERE kind IN ('city', 'town', 'village')")])
    db.close()

    speeds = sqlite3.connect(speeds_path)
    counts["cameras"] = write(out_dir, "cameras.geojson", [
        point(lat, lon, {"k": kind, "v": maxspeed})
        for kind, maxspeed, lat, lon in _table_rows(speeds, "SELECT kind, maxspeed, latitude, longitude FROM camera")])
    speeds.close()

    counts["safetyZones"] = export_safety_geojson.export(pois_path, os.path.join(out_dir, "safety-zones.geojson"))
    if csv_path and os.path.exists(csv_path):
        sites = coverage(csv_path)
        counts["coverage"] = write(out_dir, "coverage.geojson", [
            point(lat, lon, {"o": op, "r": rng, "t": radio}) for lat, lon, op, rng, radio in sites])
        counts["coveragePerOperator"] = {o: sum(1 for s in sites if s[2] == o) for o in ("p", "m", "c")}
    return counts


if __name__ == "__main__":
    if len(sys.argv) not in (4, 5):
        sys.exit(__doc__)
    print(json.dumps(export(*sys.argv[1:]), indent=2, sort_keys=True))
