import json
import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import add_safety  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))


class SafetyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.path = os.path.join(tempfile.mkdtemp(), "pois.sqlite")
        sqlite3.connect(cls.path).close()
        cls.counts = add_safety.build(os.path.join(HERE, "safety_sample.osm"), os.path.join(HERE, "snic_sample.csv"), cls.path)
        cls.db = sqlite3.connect(cls.path)

    @classmethod
    def tearDownClass(cls):
        cls.db.close()

    def test_names(self):
        self.assertEqual(add_safety.norm("Partido de Gral. Belgrano"), "general belgrano")
        self.assertEqual(add_safety.norm("Luján"), "lujan")

    def test_counts(self):
        self.assertEqual(self.counts["safetyZones"], 2)
        self.assertEqual(self.counts["departmentsInMap"], 3)

    def test_latest_year_robberies_only(self):
        rows = dict(self.db.execute("SELECT department, robberyRate FROM safetyZone").fetchall())
        self.assertEqual(rows, {"Partido de General Belgrano": 550.5, "Luján": 80.0})
        self.assertEqual({r[0] for r in self.db.execute("SELECT year FROM safetyZone")}, {2024})

    def test_levels_and_geometry(self):
        levels = dict(self.db.execute("SELECT department, level FROM safetyZone").fetchall())
        self.assertEqual(levels["Partido de General Belgrano"], "high")
        geo = json.loads(self.db.execute("SELECT geometry FROM safetyZone WHERE department='Luján'").fetchone()[0])
        self.assertIn(geo["type"], ("Polygon", "MultiPolygon"))
        hit = self.db.execute("SELECT count(*) FROM safetyIndex WHERE minLat <= -35.2 AND maxLat >= -35.2 "
                              "AND minLon <= -59.2 AND maxLon >= -59.2").fetchone()[0]
        self.assertEqual(hit, 1)
