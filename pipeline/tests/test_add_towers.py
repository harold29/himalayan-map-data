import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import add_towers  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))


class AddTowersTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db_path = os.path.join(tempfile.mkdtemp(), "pois.sqlite")
        cls.counts = add_towers.add(os.path.join(HERE, "opencellid_sample.csv"), cls.db_path)
        cls.db = sqlite3.connect(cls.db_path)

    @classmethod
    def tearDownClass(cls):
        cls.db.close()

    def test_counts(self):
        # Two Rosario cells 60 m apart are one site; Movistar (7) and Claro (310) go to carrierTower; 0,0 and
        # another country are dropped; a broken row is skipped.
        self.assertEqual(self.counts, {
            "towers": 2, "tower_cells": 3, "towers_movistar": 1, "towers_claro": 1,
            "cells_per_net": {"7": 1, "34": 1, "310": 1, "341": 3},
        })

    def test_tower_stays_personal_only(self):
        # Older app versions read every row of `tower` as Personal.
        self.assertEqual(self.db.execute("SELECT count(*) FROM tower WHERE longitude < -64 OR longitude > -59").fetchone()[0], 0)

    def test_other_carriers_in_carrier_tower(self):
        rows = self.db.execute("SELECT operator, latitude, longitude FROM carrierTower ORDER BY operator").fetchall()
        self.assertEqual([r[0] for r in rows], ["c", "m"])
        self.assertAlmostEqual(rows[1][1], -31.42)
        ids = self.db.execute(
            "SELECT id FROM carrierTowerIndex WHERE minLat >= -34.7 AND maxLat <= -34.5 AND minLon >= -58.5 AND maxLon <= -58.3"
        ).fetchall()
        self.assertEqual(len(ids), 1)

    def test_site_keeps_newest_radio_and_update(self):
        lat, lon, radio, cells, updated = self.db.execute(
            "SELECT latitude, longitude, radio, cells, updated FROM tower WHERE cells = 2").fetchone()
        self.assertAlmostEqual(lat, -32.95025)
        self.assertAlmostEqual(lon, -60.6505)
        self.assertEqual((radio, updated), ("LTE", 1700000000))

    def test_rtree_finds_a_tower_in_a_box(self):
        ids = self.db.execute(
            "SELECT id FROM towerIndex WHERE minLat >= -32.1 AND maxLat <= -31.9 AND minLon >= -63.1 AND maxLon <= -62.9"
        ).fetchall()
        self.assertEqual(len(ids), 1)

    def test_running_twice_replaces(self):
        add_towers.add(os.path.join(HERE, "opencellid_sample.csv"), self.db_path)
        self.assertEqual(self.db.execute("SELECT count(*) FROM tower").fetchone()[0], 2)
        self.assertEqual(self.db.execute("SELECT count(*) FROM carrierTower").fetchone()[0], 2)


if __name__ == "__main__":
    unittest.main()
