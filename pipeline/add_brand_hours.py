#!/usr/bin/env python3
"""Adds opening hours from the brands' station finders (fetch_brand_hours.py) to pois.sqlite.

Usage: add_brand_hours.py BRAND-HOURS.json POIS.sqlite DATE

Each brand station is matched to the nearest fuel POI within MATCH_METRES (OSM stations and Energía-only
ones), skipping POIs tagged with a different brand. A matched station gets the brand's hours in `openingHours`,
with tags opening_hours:source = "<brand> station finder" and opening_hours:date = DATE (the day they were
fetched). The brand's own list wins over OSM: it is kept up to date by the company, while OSM hours are often
old or in forms the app can't read ("PH,Mo-Su 08:00"). A different OSM value is kept in opening_hours:osm.
The rider's own hours notes in the app still win over both.
Prints counts as JSON.
"""
import json
import math
import sqlite3
import sys

MATCH_METRES = 150


def metres(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6_371_008.8 * math.asin(math.sqrt(a))


# Older names still on the map: Axion took over Esso's stations in Argentina, Shell's are run by Raízen.
ALIASES = {"axion": ("axion", "esso"), "shell": ("shell", "raizen", "raízen")}


def same_brand(poi_tags, brand):
    tagged = (poi_tags.get("brand") or "").lower()
    if not tagged:
        return True  # no brand on the map: the position decides
    return any(name in tagged for name in ALIASES.get(brand.lower(), (brand.lower(),)))


def nearest_fuel(db, lat, lon, brand, taken):
    d = MATCH_METRES / 111_000
    dl = d / max(math.cos(math.radians(lat)), 0.1)
    best = None
    for rowid, plat, plon, raw in db.execute(
        "SELECT poi.rowid, latitude, longitude, tags FROM poiIndex JOIN poi ON poi.rowid = poiIndex.id "
        "WHERE minLat >= ? AND maxLat <= ? AND minLon >= ? AND maxLon <= ? AND kind = 'fuel'",
        (lat - d, lat + d, lon - dl, lon + dl),
    ):
        if rowid in taken or not same_brand(json.loads(raw), brand):
            continue
        m = metres(lat, lon, plat, plon)
        if m <= MATCH_METRES and (best is None or m < best[1]):
            best = (rowid, m)
    return best


def add(hours_path, db_path, date):
    with open(hours_path, encoding="utf-8") as f:
        stations = json.load(f)
    db = sqlite3.connect(db_path)
    # Closest pairs first, so two brand stations don't fight over one POI.
    candidates = sorted(((nearest_fuel(db, s["lat"], s["lon"], s["brand"], set()) or (None, math.inf))[1], i)
                        for i, s in enumerate(stations))
    taken, added, replaced, unmatched = set(), 0, 0, 0
    for _, i in candidates:
        s = stations[i]
        hit = nearest_fuel(db, s["lat"], s["lon"], s["brand"], taken)
        if not hit:
            unmatched += 1
            continue
        rowid = hit[0]
        taken.add(rowid)
        current, raw = db.execute("SELECT openingHours, tags FROM poi WHERE rowid = ?", (rowid,)).fetchone()
        tags = json.loads(raw)
        if current and current != s["hours"]:
            tags["opening_hours:osm"] = current
            replaced += 1
        elif not current:
            added += 1
        tags["opening_hours:source"] = f"{s['brand']} station finder"
        tags["opening_hours:date"] = date
        db.execute("UPDATE poi SET openingHours = ?, tags = ? WHERE rowid = ?",
                   (s["hours"], json.dumps(tags, ensure_ascii=False, sort_keys=True), rowid))
    db.commit()
    db.execute("VACUUM")
    db.close()
    return {"brand_hours_stations": len(stations), "brand_hours_added": added,
            "brand_hours_replaced_osm": replaced, "brand_hours_unmatched": unmatched}


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    print(json.dumps(add(sys.argv[1], sys.argv[2], sys.argv[3]), sort_keys=True))
