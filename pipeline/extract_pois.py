#!/usr/bin/env python3
"""Extracts points of interest from an OSM extract into the app's SQLite layout.

Usage: extract_pois.py INPUT.osm.pbf OUTPUT.sqlite

Kinds (RideCore POI.Kind): fuel, hospital, clinic, police, atm, camp, hotel, food.
Ways and areas (e.g. a fuel station drawn as a polygon) get the centre of their nodes.
"""
import json
import os
import sqlite3
import sys

import osmium

HERE = os.path.dirname(os.path.abspath(__file__))

# OSM tags kept in the `tags` JSON (the rest are dropped to keep the file small).
KEPT_TAGS = (
    "name", "brand", "operator", "opening_hours", "phone", "contact:phone", "website",
    "fuel:octane_95", "fuel:octane_98", "fuel:diesel", "payment:cash", "payment:cards",
    "atm", "beds", "emergency", "healthcare", "addr:city", "addr:street", "addr:housenumber",
    # Fuel station services shown when a station is tapped in the app.
    "fuel:cng", "fuel:lpg", "shop", "toilets", "compressed_air", "car_wash",
    "payment:credit_cards", "payment:debit_cards",
)


def kind_of(tags):
    """The POI kind for a set of OSM tags, or None."""
    amenity = tags.get("amenity")
    tourism = tags.get("tourism")
    if amenity == "fuel":
        return "fuel"
    if amenity == "hospital":
        return "hospital"
    if amenity in ("clinic", "doctors"):
        return "clinic"
    if amenity == "police":
        return "police"
    if amenity == "atm" or (amenity == "bank" and tags.get("atm") == "yes"):
        return "atm"
    if tourism in ("camp_site", "caravan_site"):
        return "camp"
    if tourism in ("hotel", "motel", "guest_house", "hostel"):
        return "hotel"
    if amenity in ("restaurant", "cafe", "fast_food"):
        return "food"
    return None


class Handler(osmium.SimpleHandler):
    def __init__(self, db):
        super().__init__()
        self.db = db
        self.counts = {}

    def _add(self, osm_id, tags, lat, lon):
        kind = kind_of(tags)
        if kind is None or lat is None:
            return
        kept = {k: tags[k] for k in KEPT_TAGS if k in tags}
        cur = self.db.execute(
            "INSERT OR REPLACE INTO poi (osmId, kind, latitude, longitude, name, openingHours, tags) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (osm_id, kind, lat, lon, tags.get("name"), tags.get("opening_hours"),
             json.dumps(kept, ensure_ascii=False, sort_keys=True)),
        )
        rowid = cur.lastrowid
        self.db.execute("INSERT OR REPLACE INTO poiIndex VALUES (?, ?, ?, ?, ?)", (rowid, lat, lat, lon, lon))
        self.counts[kind] = self.counts.get(kind, 0) + 1

    def node(self, n):
        if n.location.valid():
            self._add(f"node/{n.id}", dict(n.tags), n.location.lat, n.location.lon)

    def way(self, w):
        tags = dict(w.tags)
        if kind_of(tags) is None:
            return
        nodes = [nd for nd in w.nodes if nd.location.valid()]
        if len(nodes) > 1 and nodes[0].ref == nodes[-1].ref:
            nodes = nodes[:-1]  # a closed area repeats its first node
        points = [(nd.lat, nd.lon) for nd in nodes]
        if not points:
            return
        lat = sum(p[0] for p in points) / len(points)
        lon = sum(p[1] for p in points) / len(points)
        self._add(f"way/{w.id}", tags, lat, lon)


def extract(source, target):
    if os.path.exists(target):
        os.remove(target)
    db = sqlite3.connect(target)
    with open(os.path.join(HERE, "schema.sql"), encoding="utf-8") as f:
        db.executescript(f.read())
    handler = Handler(db)
    # locations=True keeps node positions so ways can be placed.
    handler.apply_file(source, locations=True)
    db.commit()
    db.execute("VACUUM")
    db.close()
    return handler.counts


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    counts = extract(sys.argv[1], sys.argv[2])
    print(json.dumps(counts, sort_keys=True))
