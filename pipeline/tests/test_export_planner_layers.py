import gzip
import json
import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import export_planner_layers  # noqa: E402


def make_db(path, sql):
    db = sqlite3.connect(path)
    db.executescript(sql)
    db.commit()
    db.close()


class PlannerLayersTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.pois = os.path.join(self.dir, "pois.sqlite")
        self.speeds = os.path.join(self.dir, "speeds.sqlite")
        make_db(self.pois, """
            CREATE TABLE poi (rowid INTEGER PRIMARY KEY, osmId TEXT, kind TEXT, latitude DOUBLE, longitude DOUBLE,
                              name TEXT, openingHours TEXT, tags TEXT);
            INSERT INTO poi VALUES (1, 'n/1', 'fuel', -34.6, -58.4, 'YPF', '24/7',
                                    '{"brand": "YPF", "price:super": "1215", "price:super:date": "2025-06-01"}');
            INSERT INTO poi VALUES (2, 'n/2', 'hotel', -34.7, -58.5, 'Hotel Sur', NULL, '{}');
            INSERT INTO poi VALUES (3, 'n/3', 'food', -34.8, -58.6, 'Parrilla', NULL, '{}');
            CREATE TABLE toll (id INTEGER PRIMARY KEY, osmId TEXT, kind TEXT, name TEXT, operator TEXT, ref TEXT,
                               latitude DOUBLE, longitude DOUBLE, tags TEXT);
            INSERT INTO toll VALUES (1, 'n/4', 'booth', 'Estación Márquez', 'Autopistas del Sol', NULL, -34.5, -58.5, '{}');
            CREATE TABLE place (id INTEGER PRIMARY KEY, osmId TEXT, kind TEXT, name TEXT, otherNames TEXT,
                                latitude DOUBLE, longitude DOUBLE, population INTEGER, rank INTEGER);
            INSERT INTO place VALUES (1, 'n/5', 'town', 'Pilar', '', -34.45, -58.91, NULL, 2);
            INSERT INTO place VALUES (2, 'n/6', 'locality', 'Paraje', '', -34.4, -58.9, NULL, 5);
        """)
        make_db(self.speeds, """
            CREATE TABLE camera (id INTEGER PRIMARY KEY, osmId TEXT, latitude DOUBLE, longitude DOUBLE, maxspeed INTEGER,
                                 facing DOUBLE, kind TEXT);
            INSERT INTO camera VALUES (1, 'n/7', -34.55, -58.45, 60, NULL, 'speed');
        """)

    def read(self, name):
        with open(os.path.join(self.dir, "out", name)) as f:
            return json.load(f)["features"]

    def test_layers(self):
        counts = export_planner_layers.export(self.pois, self.speeds, os.path.join(self.dir, "out"))
        self.assertEqual((counts["tolls"], counts["fuel"], counts["lodging"], counts["cameras"], counts["towns"]),
                         (1, 1, 1, 1, 1))
        self.assertEqual(counts["mechanics"], 0)  # no repair table: an empty layer
        self.assertNotIn("coverage", counts)
        fuel = self.read("fuel.geojson")[0]
        self.assertEqual(fuel["properties"], {"n": "YPF", "b": "YPF", "h": "24/7", "s": 1215, "d": "2025-06-01"})
        self.assertEqual(fuel["geometry"]["coordinates"], [-58.4, -34.6])
        self.assertEqual(self.read("cameras.geojson")[0]["properties"], {"k": "speed", "v": 60})
        self.assertEqual(self.read("towns.geojson")[0]["properties"], {"n": "Pilar", "k": "town"})

    def test_coverage_per_operator_merged_on_a_grid(self):
        csv_path = os.path.join(self.dir, "722.csv.gz")
        rows = [
            "LTE,722,7,1,1,0,-58.4000,-34.6000,3000,5,1,0,0,0",    # Movistar
            "UMTS,722,7,1,2,0,-58.4001,-34.6001,1000,5,1,0,0,0",   # same Movistar site
            "LTE,722,310,1,3,0,-58.4000,-34.6000,50000,5,1,0,0,0", # Claro, range capped
            "GSM,722,341,1,4,0,-58.5000,-34.7000,0,5,1,0,0,0",     # Personal, no range
            "LTE,722,99,1,5,0,-58.5000,-34.7000,900,5,1,0,0,0",    # unknown network: left out
        ]
        with gzip.open(csv_path, "wt") as f:
            f.write("\n".join(rows) + "\n")
        counts = export_planner_layers.export(self.pois, self.speeds, os.path.join(self.dir, "out"), csv_path)
        self.assertEqual(counts["coveragePerOperator"], {"p": 1, "m": 1, "c": 1})
        by_op = {f["properties"]["o"]: f["properties"] for f in self.read("coverage.geojson")}
        self.assertEqual(by_op["m"]["t"], "LTE")
        self.assertEqual(by_op["c"]["r"], 10000)
        self.assertEqual(by_op["p"]["r"], 2000)


if __name__ == "__main__":
    unittest.main()
