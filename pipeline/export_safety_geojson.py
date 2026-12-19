#!/usr/bin/env python3
"""Exports the SNIC safety zones in pois.sqlite as one small GeoJSON file for the web planner (W10 in
motorcycle-app docs/web-planner.md). Browsers can't read Release assets (no CORS), so the file is served by
GitHub Pages from docs/planner/.

Usage: export_safety_geojson.py POIS.sqlite OUT.geojson

Each department is simplified further than on the phone (about 1 km) and rounded to 4 decimals (about 10 m), so the
whole country stays well under a few MB. For awareness only: the web never routes with it, like the phone.
"""
import json
import sqlite3
import sys

import shapely
from shapely.geometry import mapping, shape

SIMPLIFY_DEGREES = 0.01  # about 1 km
DECIMALS = 4


def _round(coords):
    if isinstance(coords, (list, tuple)) and coords and isinstance(coords[0], (int, float)):
        return [round(c, DECIMALS) for c in coords]
    return [_round(c) for c in coords]


def export(pois_path, out_path):
    db = sqlite3.connect(pois_path)
    try:
        rows = db.execute(
            "SELECT osmId, province, department, year, robberyRate, level, geometry FROM safetyZone ORDER BY id").fetchall()
    except sqlite3.OperationalError:
        rows = []  # a build without safety zones: an empty layer
    finally:
        db.close()
    features = []
    for osm_id, province, department, year, rate, level, geometry in rows:
        geom = shapely.simplify(shape(json.loads(geometry)), SIMPLIFY_DEGREES, preserve_topology=True)
        if geom.is_empty:
            continue
        g = mapping(geom)
        features.append({
            "type": "Feature",
            "properties": {"osmId": osm_id, "province": province, "department": department, "year": year,
                           "robberyRate": round(rate, 1), "level": level},
            "geometry": {"type": g["type"], "coordinates": _round(g["coordinates"])},
        })
    collection = {
        "type": "FeatureCollection",
        "attribution": "SNIC, Ministerio de Seguridad (datos.gob.ar); boundaries © OpenStreetMap contributors (ODbL)",
        "features": features,
    }
    with open(out_path, "w") as f:
        json.dump(collection, f, ensure_ascii=False, separators=(",", ":"))
    return len(features)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    print(json.dumps({"safetyZonesExported": export(sys.argv[1], sys.argv[2])}))
