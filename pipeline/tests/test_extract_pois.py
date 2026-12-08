import json
import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import extract_pois  # noqa: E402

SAMPLE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sample.osm")


class ExtractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.db_path = os.path.join(cls.tmp, "pois.sqlite")
        cls.counts = extract_pois.extract(SAMPLE, cls.db_path)
        cls.db = sqlite3.connect(cls.db_path)

    @classmethod
    def tearDownClass(cls):
        cls.db.close()

    def test_counts_by_kind(self):
        self.assertEqual(self.counts, {
            "fuel": 2, "hospital": 1, "clinic": 1, "atm": 1, "camp": 1, "hotel": 1, "food": 1, "police": 1,
        })

    def test_fuel_station_fields(self):
        row = self.db.execute(
            "SELECT kind, latitude, longitude, name, openingHours, tags FROM poi WHERE osmId = 'node/1'"
        ).fetchone()
        self.assertEqual(row[:5], ("fuel", -47.445, -70.928, "YPF Bajo Caracoles", "08:00-20:00"))
        tags = json.loads(row[5])
        self.assertEqual(tags["brand"], "YPF")
        self.assertEqual(tags["shop"], "convenience")
        self.assertEqual(tags["toilets"], "yes")
        self.assertEqual(tags["fuel:cng"], "yes")
        self.assertNotIn("source", tags)

    def test_way_gets_the_centre_of_its_nodes(self):
        lat, lon = self.db.execute("SELECT latitude, longitude FROM poi WHERE osmId = 'way/100'").fetchone()
        # Closed area: the repeated first node is not counted twice.
        self.assertAlmostEqual(lat, -48.0005, places=6)
        self.assertAlmostEqual(lon, -70.0005, places=6)

    def test_bank_without_atm_and_other_tags_are_skipped(self):
        ids = {r[0] for r in self.db.execute("SELECT osmId FROM poi")}
        self.assertNotIn("node/5", ids)
        self.assertNotIn("node/10", ids)

    def test_rtree_matches_poi_rows(self):
        found = self.db.execute(
            "SELECT poi.osmId FROM poi JOIN poiIndex ON poiIndex.id = poi.rowid "
            "WHERE maxLat >= -47.5 AND minLat <= -47.4 AND maxLon >= -71 AND minLon <= -70.9"
        ).fetchall()
        self.assertEqual(found, [("node/1",)])
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM poi").fetchone(),
            self.db.execute("SELECT COUNT(*) FROM poiIndex").fetchone(),
        )

    def test_schema_matches_the_app(self):
        columns = [r[1] for r in self.db.execute("PRAGMA table_info(poi)")]
        self.assertEqual(columns, ["rowid", "osmId", "kind", "latitude", "longitude", "name", "openingHours", "tags"])


if __name__ == "__main__":
    unittest.main()
