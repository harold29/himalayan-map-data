#!/usr/bin/env python3
"""Extracts speed limits and fixed speed cameras from an OSM extract into speeds.sqlite.

Usage: extract_speeds.py INPUT.osm.pbf OUTPUT.sqlite

Tables (read by the app's speed-limit lookup, RideCore `SpeedLimits`):
  speedWay     roads that say something about their limit: a maxspeed tag (also :forward/:backward),
               a zone (zone:maxspeed, maxspeed:type, source:maxspeed, or maxspeed="AR:urban"),
               or motorroad=yes (a semi-motorway in Ley 24.449). Roads with none of these are not stored:
               the app falls back to the legal default for the road class it reads from the map tiles.
               line is a JSON array of [lat, lon] with 5 decimals (about 1 m).
  speedIndex   R*Tree over each road's bounding box.
  camera       fixed cameras: highway=speed_camera nodes, the device node of type=enforcement relations
               (enforcement=maxspeed or traffic_signals), and nodes tagged enforcement=traffic_signals.
               facing is the OSM direction in degrees when it is a number (the way the camera looks), else NULL.
               kind is 'speed' (a speed camera) or 'red_light' (a traffic-light camera: an enforcement=traffic_signals
               relation or node, or a speed_camera node described as a red-light one). A device in a maxspeed
               relation is a speed camera even when it also watches a light.
  cameraIndex  R*Tree over cameras.
"""
import json
import os
import re
import sqlite3
import sys

import osmium

ROAD_CLASSES = {
    "motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link",
    "secondary", "secondary_link", "tertiary", "tertiary_link", "unclassified",
    "residential", "living_street", "service", "road", "track",
}

SCHEMA = """
CREATE TABLE speedWay (
    id INTEGER PRIMARY KEY,
    wayId INTEGER NOT NULL,
    highway TEXT NOT NULL,
    maxForward INTEGER,
    maxBackward INTEGER,
    zone TEXT,
    oneway INTEGER NOT NULL,
    line TEXT NOT NULL
);
CREATE VIRTUAL TABLE speedIndex USING rtree(id, minLat, maxLat, minLon, maxLon);
CREATE TABLE camera (
    id INTEGER PRIMARY KEY,
    osmId TEXT NOT NULL UNIQUE,
    latitude DOUBLE NOT NULL,
    longitude DOUBLE NOT NULL,
    maxspeed INTEGER,
    facing DOUBLE,
    kind TEXT NOT NULL DEFAULT 'speed'
);
CREATE VIRTUAL TABLE cameraIndex USING rtree(id, minLat, maxLat, minLon, maxLon);
"""

ZONE_WORDS = {
    "urban": "urban", "rural": "rural", "motorway": "motorway", "living_street": "urban",
    "trunk": "rural", "nsl_single": "rural", "nsl_dual": "rural",
}


def parse_speed(value):
    """km/h from an OSM maxspeed value, or None. '60' -> 60, '40 mph' -> 64, 'AR:urban' -> None."""
    if not value:
        return None
    value = value.strip().lower()
    if ";" in value:  # several values: keep the lowest, the safe side
        speeds = [s for s in (parse_speed(v) for v in value.split(";")) if s]
        return min(speeds) if speeds else None
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*(km/h|kmh|kph|mph|knots)?", value)
    if not m:
        return None
    speed = float(m.group(1))
    if m.group(2) == "mph":
        speed *= 1.609344
    elif m.group(2) == "knots":
        speed *= 1.852
    speed = int(round(speed))
    return speed if 5 <= speed <= 150 else None


def zone_of(tags):
    """'urban', 'rural', 'motorway' or 'semimotorway' from the zone tags, or None."""
    for key in ("zone:maxspeed", "maxspeed:type", "source:maxspeed", "maxspeed"):
        value = tags.get(key, "")
        if ":" in value:
            word = value.split(":", 1)[1].strip().lower()
            if word in ZONE_WORDS:
                return ZONE_WORDS[word]
    if tags.get("motorroad") == "yes":
        return "semimotorway"
    return None


def oneway_of(tags):
    value = tags.get("oneway")
    if value in ("yes", "true", "1"):
        return 1
    if value == "-1":
        return -1
    if tags.get("highway") == "motorway" or tags.get("junction") == "roundabout":
        return 1 if value != "no" else 0
    return 0


RED_LIGHT_WORDS = ("semaforo", "semáforo", "luz roja", "en rojo", "red light")


def camera_kind(tags, relation_kind=None):
    """'speed' or 'red_light' for a camera node; relation_kind is what its enforcement relation says, if any."""
    if relation_kind == "speed":
        return "speed"
    if relation_kind == "red_light" or tags.get("enforcement") == "traffic_signals":
        return "red_light"
    text = " ".join(tags.get(k, "") for k in ("description", "enforcement:description", "name")).lower()
    return "red_light" if any(word in text for word in RED_LIGHT_WORDS) else "speed"


def facing_of(tags):
    value = tags.get("direction", "").strip()
    try:
        degrees = float(value)
    except ValueError:
        compass = {"n": 0, "ne": 45, "e": 90, "se": 135, "s": 180, "sw": 225, "w": 270, "nw": 315}
        return float(compass[value.lower()]) if value.lower() in compass else None
    return degrees % 360


class Relations(osmium.SimpleHandler):
    """Pass 1: device nodes of speed and traffic-light enforcement relations."""

    KINDS = {"maxspeed": "speed", "traffic_signals": "red_light"}

    def __init__(self):
        super().__init__()
        self.devices = {}  # node id -> (maxspeed, kind)

    def relation(self, r):
        tags = dict(r.tags)
        kind = self.KINDS.get(tags.get("enforcement"))
        if tags.get("type") != "enforcement" or kind is None:
            return
        for m in r.members:
            if m.type == "n" and m.role == "device":
                old = self.devices.get(m.ref)
                # A device in both kinds of relation is a speed camera (it can fine you for speed).
                if old is None or (old[1] == "red_light" and kind == "speed"):
                    self.devices[m.ref] = (parse_speed(tags.get("maxspeed")), kind)


class Handler(osmium.SimpleHandler):
    def __init__(self, db, devices):
        super().__init__()
        self.db = db
        self.devices = devices
        self.counts = {"speedWays": 0, "speedWaysWithLimit": 0, "cameras": 0, "redLightCameras": 0}

    def _camera(self, osm_id, lat, lon, maxspeed, facing, kind):
        cur = self.db.execute(
            "INSERT OR IGNORE INTO camera (osmId, latitude, longitude, maxspeed, facing, kind) VALUES (?, ?, ?, ?, ?, ?)",
            (osm_id, lat, lon, maxspeed, facing, kind),
        )
        if cur.rowcount:
            self.db.execute("INSERT INTO cameraIndex VALUES (?, ?, ?, ?, ?)", (cur.lastrowid, lat, lat, lon, lon))
            self.counts["cameras"] += 1
            if kind == "red_light":
                self.counts["redLightCameras"] += 1

    def node(self, n):
        if not n.location.valid():
            return
        tags = dict(n.tags)
        is_camera = tags.get("highway") == "speed_camera" or tags.get("enforcement") == "traffic_signals"
        if is_camera or n.id in self.devices:
            relation_speed, relation_kind = self.devices.get(n.id, (None, None))
            kind = camera_kind(tags, relation_kind)
            # A red-light camera's maxspeed (if tagged) is the road's, not what it checks: kept only for speed ones.
            maxspeed = (parse_speed(tags.get("maxspeed")) or relation_speed) if kind == "speed" else None
            self._camera(f"node/{n.id}", n.location.lat, n.location.lon, maxspeed, facing_of(tags), kind)

    def way(self, w):
        tags = dict(w.tags)
        if tags.get("highway") not in ROAD_CLASSES:
            return
        both = parse_speed(tags.get("maxspeed"))
        forward = parse_speed(tags.get("maxspeed:forward")) or both
        backward = parse_speed(tags.get("maxspeed:backward")) or both
        zone = zone_of(tags)
        if forward is None and backward is None and zone is None:
            return
        points = [(round(nd.lat, 5), round(nd.lon, 5)) for nd in w.nodes if nd.location.valid()]
        if len(points) < 2:
            return
        lats = [p[0] for p in points]
        lons = [p[1] for p in points]
        cur = self.db.execute(
            "INSERT INTO speedWay (wayId, highway, maxForward, maxBackward, zone, oneway, line) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (w.id, tags["highway"], forward, backward, zone, oneway_of(tags),
             json.dumps([list(p) for p in points], separators=(",", ":"))),
        )
        self.db.execute("INSERT INTO speedIndex VALUES (?, ?, ?, ?, ?)",
                        (cur.lastrowid, min(lats), max(lats), min(lons), max(lons)))
        self.counts["speedWays"] += 1
        if forward or backward:
            self.counts["speedWaysWithLimit"] += 1


def extract(source, target):
    if os.path.exists(target):
        os.remove(target)
    relations = Relations()
    relations.apply_file(source)
    db = sqlite3.connect(target)
    db.executescript(SCHEMA)
    handler = Handler(db, relations.devices)
    handler.apply_file(source, locations=True)
    db.commit()
    db.execute("VACUUM")
    db.close()
    return handler.counts


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    print(json.dumps(extract(sys.argv[1], sys.argv[2]), sort_keys=True))
