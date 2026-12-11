#!/usr/bin/env python3
"""Adds crime-rate safety zones by department to pois.sqlite (spec "Safety zones", Phase 3 task 12).

Usage: add_safety.py INPUT.osm.pbf SNIC.csv POIS.sqlite

SNIC (Ministerio de Seguridad, datos.gob.ar) publishes crime figures by department, not by street,
so the app uses them for awareness only: shading on the map and a parking reminder at night stops.
Robberies (every SNIC offence whose name starts with "Robo") of the latest year in the file are summed
per department, matched by name to OSM departments (admin_level=5) inside their province (admin_level=4).

Table:
  safetyZone   province, department, year, robberyRate (per 100,000 people when the file gives a rate,
               else the count), level (high = top 20 % of departments, medium = next 30 %, low),
               geometry (GeoJSON, simplified to about 200 m)
  safetyIndex  R*Tree over each department's bounding box
"""
import csv
import difflib
import io
import json
import sqlite3
import sys
import unicodedata
import zipfile

import osmium
import shapely
from shapely import wkb
from shapely.geometry import mapping

SCHEMA = """
DROP TABLE IF EXISTS safetyIndex;
DROP TABLE IF EXISTS safetyZone;
CREATE TABLE safetyZone (
    id INTEGER PRIMARY KEY,
    osmId TEXT NOT NULL,
    province TEXT NOT NULL,
    department TEXT NOT NULL,
    year INTEGER NOT NULL,
    robberyRate DOUBLE NOT NULL,
    level TEXT NOT NULL,
    geometry TEXT NOT NULL
);
CREATE VIRTUAL TABLE safetyIndex USING rtree(id, minLat, maxLat, minLon, maxLon);
"""

SIMPLIFY_DEGREES = 0.002  # about 200 m


def norm(name):
    """Lower case, no accents, no 'partido de' / 'departamento', 'gral.' spelled out."""
    text = unicodedata.normalize("NFKD", name or "").encode("ascii", "ignore").decode().lower()
    for word in ("provincia de ", "provincia del ", "partido de ", "departamento de ", "departamento ", "municipio de "):
        text = text.replace(word, "")
    text = text.replace("gral.", "general").replace("gdor.", "gobernador").replace("cnel.", "coronel")
    text = text.replace("pte.", "presidente").replace("tte.", "teniente")
    return " ".join(text.replace(".", " ").replace(",", " ").split())


class Areas(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.factory = osmium.geom.WKBFactory()
        self.provinces = []    # (name, shape)
        self.departments = []  # (osmId, name, shape)

    def area(self, a):
        tags = a.tags
        if tags.get("boundary") != "administrative" or tags.get("admin_level") not in ("4", "5"):
            return
        name = tags.get("name")
        if not name:
            return
        try:
            shape = wkb.loads(self.factory.create_multipolygon(a), hex=True)
        except Exception:  # broken boundary in OSM: skip it, the rest still works
            return
        kind = "relation" if not a.from_way() else "way"
        osm_id = f"{kind}/{a.orig_id()}"
        if tags["admin_level"] == "4":
            self.provinces.append((name, shape))
        else:
            self.departments.append((osm_id, name, shape))


def read_snic(path):
    """{(province_norm, department_norm): (province, department, year, value)} for the latest year."""
    raw = open(path, "rb").read()
    if raw[:2] == b"PK":
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            raw = z.read(next(n for n in z.namelist() if n.lower().endswith(".csv")))
    text = raw.decode("utf-8-sig", errors="replace")
    dialect = csv.Sniffer().sniff(text[:5000], delimiters=",;")
    rows = list(csv.DictReader(io.StringIO(text), dialect=dialect))
    if not rows:
        raise SystemExit("SNIC file is empty")
    cols = rows[0].keys()

    def col(*parts):
        for c in cols:
            if all(p in c.lower() for p in parts):
                return c
        raise SystemExit(f"SNIC file has no column with {parts}: {list(cols)}")

    c_prov, c_dept, c_year = col("provincia", "nombre"), col("departamento", "nombre"), col("anio")
    c_crime = col("delito", "nombre")
    try:
        c_value = col("tasa", "hechos")
    except SystemExit:
        c_value = col("cantidad", "hechos")
    year = max(int(float(r[c_year])) for r in rows if r[c_year])
    out = {}
    for r in rows:
        if not r[c_year] or int(float(r[c_year])) != year or not norm(r[c_crime]).startswith("robo"):
            continue
        try:
            value = float((r[c_value] or "0").replace(",", "."))
        except ValueError:
            continue
        key = (norm(r[c_prov]), norm(r[c_dept]))
        prov, dept, _, total = out.get(key, (r[c_prov], r[c_dept], year, 0.0))
        out[key] = (prov, dept, year, total + value)
    return out


def province_of(shape, provinces):
    point = shape.representative_point()
    for name, prov in provinces:
        if prov.contains(point):
            return name
    return None


def match(snic, prov_name, dept_name):
    """The SNIC entry for an OSM department, by exact then close name within the province."""
    p, d = norm(prov_name), norm(dept_name)
    same_province = {k: v for k, v in snic.items() if k[0] == p or k[0].startswith(p) or p.startswith(k[0])}
    for k, v in same_province.items():
        if k[1] == d:
            return v
    names = {k[1]: v for k, v in same_province.items()}
    close = difflib.get_close_matches(d, list(names), n=1, cutoff=0.85)
    return names[close[0]] if close else None


def build(pbf, snic_csv, db_path):
    snic = read_snic(snic_csv)
    areas = Areas()
    areas.apply_file(pbf, locations=True)
    zones = []
    for osm_id, name, shape in areas.departments:
        prov = province_of(shape, areas.provinces)
        if prov is None:
            continue
        hit = match(snic, prov, name)
        if hit:
            zones.append((osm_id, prov, name, hit[2], hit[3], shape))
    rates = sorted(z[4] for z in zones)

    def level(rate):
        if not rates:
            return "low"
        rank = sum(1 for r in rates if r <= rate) / len(rates)
        return "high" if rank > 0.8 else "medium" if rank > 0.5 else "low"

    db = sqlite3.connect(db_path)
    db.executescript(SCHEMA)
    for osm_id, prov, name, year, rate, shape in zones:
        simple = shapely.simplify(shape, SIMPLIFY_DEGREES, preserve_topology=True)
        geo = json.dumps(mapping(shapely.set_precision(simple, 0.0001)), separators=(",", ":"))
        cur = db.execute(
            "INSERT INTO safetyZone (osmId, province, department, year, robberyRate, level, geometry) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (osm_id, prov, name, year, round(rate, 1), level(rate), geo))
        min_lon, min_lat, max_lon, max_lat = shape.bounds
        db.execute("INSERT INTO safetyIndex VALUES (?, ?, ?, ?, ?)", (cur.lastrowid, min_lat, max_lat, min_lon, max_lon))
    db.commit()
    db.execute("VACUUM")
    db.close()
    counts = {"safetyZones": len(zones), "departmentsInMap": len(areas.departments), "snicDepartments": len(snic)}
    counts["safetyZonesHigh"] = sum(1 for z in zones if level(z[4]) == "high")
    return counts


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    print(json.dumps(build(*sys.argv[1:]), sort_keys=True))
