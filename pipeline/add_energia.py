#!/usr/bin/env python3
"""Adds the Secretaría de Energía station list (Resolución 314/2016) to pois.sqlite.

Usage: add_energia.py SURTIDOR.csv POIS.sqlite

Every station in Argentina must report its pump prices to the Secretaría de Energía. The open data
(datos.energia.gob.ar, "Precios en surtidor") gives each station's flag, address, position, fuels and
latest prices. For each one:
  - the nearest OSM fuel station within MATCH_METRES gets its fuels and prices added;
  - stations OSM doesn't have are added as new fuel POIs (osmId "energia/<id>", tag energia:only=yes),
    but only when no OSM station is within DUPLICATE_METRES (likely the same one, placed differently) and
    the station reported a price within FRESH_DAYS of the newest report (an old report may be a closed station,
    and a station that isn't there is worse than one missing from the map).
Tags added: energia:id, energia:date (newest price date), fuel:* = yes, price:<fuel> (ARS, day price),
price:<fuel>:date. Prints counts as JSON.
"""
import csv
import datetime
import json
import math
import sqlite3
import sys

MATCH_METRES = 250
DUPLICATE_METRES = 600
FRESH_DAYS = 365

# Energía product → (fuel tag, price key)
PRODUCTS = {
    "Nafta (súper) entre 92 y 95 Ron": ("fuel:octane_95", "super"),
    "Nafta (premium) de más de 95 Ron": ("fuel:octane_98", "premium"),
    "Gas Oil Grado 2": ("fuel:diesel", "diesel"),
    "Gas Oil Grado 3": ("fuel:diesel", "diesel_premium"),
    "GNC": ("fuel:cng", "cng"),
}

# Flags written as the brand people see on the sign.
BRANDS = {"YPF": "YPF", "SHELL C.A.P.S.A.": "Shell", "AXION": "Axion", "PUMA": "Puma", "GULF": "Gulf",
          "REFINOR": "Refinor", "BLANCA": None, "SIN EMPRESA BANDERA": None, "DAPSA S.A.": "Dapsa",
          "OIL COMBUSTIBLES S.A.": "Oil", "PETROBRAS": "Petrobras"}


def metres(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6_371_008.8 * math.asin(math.sqrt(a))


def brand_of(flag):
    if flag in BRANDS:
        return BRANDS[flag]
    return flag.title() if flag else None


def read_stations(path):
    """One entry per station: position, address, flag and {price key: (price, date)} from day prices."""
    stations = {}
    with open(path, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            try:
                lat, lon = float(row["latitud"]), float(row["longitud"])
            except ValueError:
                continue
            if not (-56 < lat < -21 and -74 < lon < -53):
                continue  # outside Argentina: a bad position
            s = stations.setdefault(row["idempresa"], {
                "id": row["idempresa"], "lat": lat, "lon": lon, "brand": brand_of(row["empresabandera"].strip()),
                "operator": row["empresa"].strip(), "street": row["direccion"].strip(),
                "city": row["localidad"].strip().title(), "prices": {},
            })
            product = PRODUCTS.get(row["producto"])
            if product is None or row["tipohorario"] != "Diurno":
                continue
            try:
                price = float(row["precio"])
            except ValueError:
                continue
            if price <= 0:
                continue
            s["prices"][product[1]] = (price, row["fecha_vigencia"][:10])
    return list(stations.values())


def nearest_osm_fuel(db, lat, lon, taken, radius=MATCH_METRES):
    d = radius / 111_000
    dl = d / max(math.cos(math.radians(lat)), 0.1)
    best = None
    for rowid, plat, plon in db.execute(
        "SELECT poi.rowid, latitude, longitude FROM poiIndex JOIN poi ON poi.rowid = poiIndex.id "
        "WHERE minLat >= ? AND maxLat <= ? AND minLon >= ? AND maxLon <= ? AND kind = 'fuel' "
        "AND osmId NOT LIKE 'energia/%'",
        (lat - d, lat + d, lon - dl, lon + dl),
    ):
        if rowid in taken:
            continue
        m = metres(lat, lon, plat, plon)
        if m <= radius and (best is None or m < best[1]):
            best = (rowid, m)
    return best


def energia_tags(station):
    tags = {"energia:id": station["id"]}
    fuel_of = {key: tag for tag, key in PRODUCTS.values()}
    for key, (price, date) in station["prices"].items():
        tags[fuel_of[key]] = "yes"
        tags[f"price:{key}"] = f"{price:g}"
        tags[f"price:{key}:date"] = date
    if station["prices"]:
        tags["energia:date"] = max(date for _, date in station["prices"].values())
    return tags


def add(csv_path, db_path):
    db = sqlite3.connect(db_path)
    stations = read_stations(csv_path)
    # Closest pairs first, so two Energía rows don't fight over one OSM station.
    candidates = []
    for s in stations:
        hit = nearest_osm_fuel(db, s["lat"], s["lon"], set())
        candidates.append((hit[1] if hit else math.inf, s))
    candidates.sort(key=lambda c: c[0])

    dates = [d for s in stations for _, d in s["prices"].values()]
    newest = datetime.date.fromisoformat(max(dates)) if dates else datetime.date.today()
    fresh_from = (newest - datetime.timedelta(days=FRESH_DAYS)).isoformat()

    taken, matched, added, near_osm, stale = set(), 0, 0, 0, 0
    for _, s in candidates:
        hit = nearest_osm_fuel(db, s["lat"], s["lon"], taken)
        extra = energia_tags(s)
        if hit:
            rowid = hit[0]
            taken.add(rowid)
            (raw,) = db.execute("SELECT tags FROM poi WHERE rowid = ?", (rowid,)).fetchone()
            tags = json.loads(raw)
            for k, v in extra.items():
                if k.startswith("fuel:") and k in tags:
                    continue  # OSM's own value wins (it may say "no")
                tags[k] = v
            if s["brand"] and "brand" not in tags:
                tags["brand"] = s["brand"]
            db.execute("UPDATE poi SET tags = ? WHERE rowid = ?", (json.dumps(tags, ensure_ascii=False, sort_keys=True), rowid))
            matched += 1
        elif nearest_osm_fuel(db, s["lat"], s["lon"], set(), DUPLICATE_METRES):
            near_osm += 1
        elif extra.get("energia:date", "") < fresh_from:
            stale += 1
        else:
            tags = dict(extra)
            tags["energia:only"] = "yes"
            if s["brand"]:
                tags["brand"] = s["brand"]
            if s["operator"]:
                tags["operator"] = s["operator"]
            if s["street"]:
                tags["addr:street"] = s["street"]
            if s["city"]:
                tags["addr:city"] = s["city"]
            cur = db.execute(
                "INSERT INTO poi (osmId, kind, latitude, longitude, name, openingHours, tags) VALUES (?, 'fuel', ?, ?, NULL, NULL, ?)",
                (f"energia/{s['id']}", s["lat"], s["lon"], json.dumps(tags, ensure_ascii=False, sort_keys=True)),
            )
            db.execute("INSERT INTO poiIndex VALUES (?, ?, ?, ?, ?)", (cur.lastrowid, s["lat"], s["lat"], s["lon"], s["lon"]))
            added += 1
    db.commit()
    db.execute("VACUUM")
    db.close()
    return {"energia_stations": len(stations), "energia_matched": matched, "energia_added": added,
            "energia_skipped_near_osm": near_osm, "energia_skipped_stale": stale}


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    print(json.dumps(add(sys.argv[1], sys.argv[2]), sort_keys=True))
