#!/usr/bin/env python3
"""Adds Personal's cell tower positions from OpenCelliD to pois.sqlite, for likely dead zones on a route.

Usage: add_towers.py 722.csv.gz POIS.sqlite

OpenCelliD (https://opencellid.org, CC BY-SA 4.0) publishes one CSV per country code (MCC 722 = Argentina),
without a header: radio, mcc, net, area, cell, unit, lon, lat, range, samples, changeable, created, updated,
averageSignal. Positions are estimated from phones' measurements, so they say where Personal had signal,
not real coverage: the app treats them as an estimate.

Only Telecom Personal's networks (NETS) are kept. Cells closer than GRID_DEGREES are merged into one
tower (sites carry many cells), keeping the newest radio, so the table stays small. Writes:
  tower(rowid, latitude, longitude, radio, cells, updated) and its R*Tree towerIndex.
Prints counts as JSON (per network too, to check which codes Personal uses).
"""
import csv
import gzip
import json
import sqlite3
import sys

MCC = 722
# Telecom Personal: 341 is its ITU code; 34 and 340 appear in other listings and in OpenCelliD data.
NETS = {34, 340, 341}
GRID_DEGREES = 0.005  # about 500 m
RADIO_RANK = {"GSM": 0, "CDMA": 0, "UMTS": 1, "LTE": 2, "NR": 3}

SCHEMA = """
DROP TABLE IF EXISTS tower;
DROP TABLE IF EXISTS towerIndex;
CREATE TABLE tower (
    rowid INTEGER PRIMARY KEY,
    latitude DOUBLE NOT NULL,
    longitude DOUBLE NOT NULL,
    radio TEXT NOT NULL,
    cells INTEGER NOT NULL,
    updated INTEGER NOT NULL
);
CREATE VIRTUAL TABLE towerIndex USING rtree(id, minLat, maxLat, minLon, maxLon);
"""


def read_towers(path):
    """{grid key: [lat sum, lon sum, cells, best radio, newest update]} and counts per network."""
    sites, per_net = {}, {}
    opener = gzip.open if path.endswith(".gz") else open
    with opener(path, "rt", encoding="utf-8", newline="") as f:
        for row in csv.reader(f):
            if len(row) < 13 or row[0] == "radio":  # header, if a file has one
                continue
            try:
                mcc, net = int(row[1]), int(row[2])
                lon, lat = float(row[6]), float(row[7])
                updated = int(row[12])
            except ValueError:
                continue
            if mcc != MCC:
                continue
            per_net[net] = per_net.get(net, 0) + 1
            if net not in NETS or not (-56 <= lat <= -21 and -74 <= lon <= -53):
                continue
            key = (round(lat / GRID_DEGREES), round(lon / GRID_DEGREES))
            site = sites.setdefault(key, [0.0, 0.0, 0, row[0], 0])
            site[0] += lat
            site[1] += lon
            site[2] += 1
            if RADIO_RANK.get(row[0], 0) > RADIO_RANK.get(site[3], 0):
                site[3] = row[0]
            site[4] = max(site[4], updated)
    return sites, per_net


def add(csv_path, db_path):
    sites, per_net = read_towers(csv_path)
    db = sqlite3.connect(db_path)
    with db:
        db.executescript(SCHEMA)
        for i, (lat_sum, lon_sum, cells, radio, updated) in enumerate(sites.values(), start=1):
            lat, lon = lat_sum / cells, lon_sum / cells
            db.execute("INSERT INTO tower VALUES (?, ?, ?, ?, ?, ?)", (i, lat, lon, radio, cells, updated))
            db.execute("INSERT INTO towerIndex VALUES (?, ?, ?, ?, ?)", (i, lat, lat, lon, lon))
    db.close()
    return {
        "towers": len(sites),
        "tower_cells": sum(s[2] for s in sites.values()),
        "cells_per_net": {str(k): v for k, v in sorted(per_net.items())},
    }


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    print(json.dumps(add(sys.argv[1], sys.argv[2]), indent=2, sort_keys=True))
