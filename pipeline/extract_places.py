#!/usr/bin/env python3
"""Adds named places for offline search to an existing pois.sqlite.

Usage: extract_places.py INPUT.osm.pbf POIS.sqlite

Tables (separate from poi/poiIndex, so app versions that copy poi rows are not affected):
  place        city, town, village, hamlet, locality, pass (mountain_pass=yes), border
               (barrier=border_control), viewpoint (tourism=viewpoint); rank orders search results
               (cities first, then by population).
  repair       motorcycle shops and mechanics (shop=motorcycle, shop=motorcycle_repair, craft=mechanic,
               shop=car_repair, shop=tyres), with an R*Tree repairIndex. Kept out of the poi table because
               app versions before Phase 5 can't read an unknown POI kind.
  toll         toll booths (barrier=toll_booth) and free-flow gantries (highway=toll_gantry) with name,
               operator and ref, plus an R*Tree tollIndex.
  placeSearch  FTS5 index over name and alternative names, accents folded
               ("Neuquen" finds "Neuquén"); content table is place.
Ways and areas get the centre of their nodes.
"""
import json
import os
import sqlite3
import sys

import osmium

SCHEMA = """
DROP TABLE IF EXISTS placeSearch;
DROP TABLE IF EXISTS repairIndex;
DROP TABLE IF EXISTS tollIndex;
DROP TABLE IF EXISTS toll;
DROP TABLE IF EXISTS repair;
DROP TABLE IF EXISTS place;
CREATE TABLE place (
    id INTEGER PRIMARY KEY,
    osmId TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    otherNames TEXT NOT NULL DEFAULT '',
    latitude DOUBLE NOT NULL,
    longitude DOUBLE NOT NULL,
    population INTEGER,
    rank INTEGER NOT NULL
);
CREATE INDEX place_on_kind ON place(kind);
CREATE TABLE repair (
    id INTEGER PRIMARY KEY,
    osmId TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    name TEXT,
    latitude DOUBLE NOT NULL,
    longitude DOUBLE NOT NULL,
    openingHours TEXT,
    tags TEXT NOT NULL
);
CREATE VIRTUAL TABLE repairIndex USING rtree(id, minLat, maxLat, minLon, maxLon);
CREATE TABLE toll (
    id INTEGER PRIMARY KEY,
    osmId TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    name TEXT,
    operator TEXT,
    ref TEXT,
    latitude DOUBLE NOT NULL,
    longitude DOUBLE NOT NULL,
    tags TEXT NOT NULL
);
CREATE VIRTUAL TABLE tollIndex USING rtree(id, minLat, maxLat, minLon, maxLon);
CREATE VIRTUAL TABLE placeSearch USING fts5(
    name, otherNames, content='place', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);
"""

PLACE_RANK = {"city": 1, "town": 2, "village": 3, "pass": 3, "border": 3, "hamlet": 4, "locality": 5, "viewpoint": 5}


def kind_of(tags):
    place = tags.get("place")
    if place in ("city", "town", "village", "hamlet", "locality"):
        return place
    if tags.get("mountain_pass") == "yes":
        return "pass"
    if tags.get("barrier") == "border_control":
        return "border"
    if tags.get("tourism") == "viewpoint":
        return "viewpoint"
    return None


REPAIR_KEPT = ("name", "brand", "phone", "contact:phone", "website", "opening_hours", "service:vehicle:motorcycle",
               "motorcycle:repair", "motorcycle:tyres", "addr:city", "addr:street", "addr:housenumber")


def repair_kind_of(tags):
    """'motorcycle' for motorcycle shops and repairers, 'tyres' for gomerías, 'mechanic' for general ones, or None."""
    shop = tags.get("shop")
    if shop in ("motorcycle", "motorcycle_repair") or tags.get("service:vehicle:motorcycle") == "yes":
        return "motorcycle"
    if shop == "tyres":
        return "tyres"
    if shop == "car_repair" or tags.get("craft") == "mechanic":
        return "mechanic"
    return None


TOLL_KEPT = ("name", "operator", "ref", "fee", "payment:cash", "payment:telepeaje", "toll:motorcar",
             "charge", "charge:motorcycle", "opening_hours")


def toll_kind_of(tags):
    """'booth' for toll plazas, 'gantry' for free-flow gantries (AUSA), or None."""
    if tags.get("barrier") == "toll_booth":
        return "booth"
    if tags.get("highway") == "toll_gantry":
        return "gantry"
    return None


def population_of(tags):
    try:
        return int(tags.get("population", "").replace(".", "").replace(",", "").strip())
    except ValueError:
        return None


class Handler(osmium.SimpleHandler):
    def __init__(self, db):
        super().__init__()
        self.db = db
        self.counts = {}

    def _add(self, osm_id, tags, lat, lon):
        repair = repair_kind_of(tags)
        if repair:
            json_tags = json.dumps({k: tags[k] for k in REPAIR_KEPT if k in tags}, ensure_ascii=False, sort_keys=True)
            cur = self.db.execute(
                "INSERT OR IGNORE INTO repair (osmId, kind, name, latitude, longitude, openingHours, tags) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (osm_id, repair, tags.get("name"), lat, lon, tags.get("opening_hours"), json_tags))
            if cur.rowcount:
                self.db.execute("INSERT INTO repairIndex VALUES (?, ?, ?, ?, ?)", (cur.lastrowid, lat, lat, lon, lon))
                self.counts["repair"] = self.counts.get("repair", 0) + 1
        toll = toll_kind_of(tags)
        if toll:
            cur = self.db.execute(
                "INSERT OR IGNORE INTO toll (osmId, kind, name, operator, ref, latitude, longitude, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (osm_id, toll, tags.get("name"), tags.get("operator"), tags.get("ref"), lat, lon,
                 json.dumps({k: tags[k] for k in TOLL_KEPT if k in tags}, ensure_ascii=False, sort_keys=True)))
            if cur.rowcount:
                self.db.execute("INSERT INTO tollIndex VALUES (?, ?, ?, ?, ?)", (cur.lastrowid, lat, lat, lon, lon))
                self.counts["toll"] = self.counts.get("toll", 0) + 1
        kind = kind_of(tags)
        name = tags.get("name")
        if kind is None or not name:
            return
        others = sorted({tags[k] for k in ("official_name", "alt_name", "short_name", "name:es") if tags.get(k)} - {name})
        cur = self.db.execute(
            "INSERT OR IGNORE INTO place (osmId, kind, name, otherNames, latitude, longitude, population, rank) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (osm_id, kind, name, " ".join(others), lat, lon, population_of(tags), PLACE_RANK[kind]),
        )
        if cur.rowcount:
            self.counts[kind] = self.counts.get(kind, 0) + 1

    def node(self, n):
        if n.location.valid() and n.tags:
            self._add(f"node/{n.id}", dict(n.tags), n.location.lat, n.location.lon)

    def way(self, w):
        tags = dict(w.tags)
        if kind_of(tags) is None and repair_kind_of(tags) is None and toll_kind_of(tags) is None:
            return
        points = [(nd.lat, nd.lon) for nd in w.nodes if nd.location.valid()]
        if points:
            self._add(f"way/{w.id}", tags, sum(p[0] for p in points) / len(points),
                      sum(p[1] for p in points) / len(points))


def extract(source, target):
    db = sqlite3.connect(target)
    db.executescript(SCHEMA)
    handler = Handler(db)
    handler.apply_file(source, locations=True)
    db.execute("INSERT INTO placeSearch(rowid, name, otherNames) SELECT id, name, otherNames FROM place")
    db.commit()
    db.execute("VACUUM")
    db.close()
    return handler.counts


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    print(json.dumps(extract(sys.argv[1], sys.argv[2]), sort_keys=True))
