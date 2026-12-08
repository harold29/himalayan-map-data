import json
import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import add_energia  # noqa: E402
import extract_pois  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))


class AddEnergiaTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.db_path = os.path.join(cls.tmp, "pois.sqlite")
        extract_pois.extract(os.path.join(HERE, "sample.osm"), cls.db_path)
        cls.counts = add_energia.add(os.path.join(HERE, "energia_sample.csv"), cls.db_path)
        cls.db = sqlite3.connect(cls.db_path)

    @classmethod
    def tearDownClass(cls):
        cls.db.close()

    def tags(self, osm_id):
        row = self.db.execute("SELECT tags FROM poi WHERE osmId = ?", (osm_id,)).fetchone()
        return json.loads(row[0]) if row else None

    def test_counts(self):
        self.assertEqual(self.counts, {
            "energia_stations": 4,  # the one at 0,0 is dropped as a bad position
            "energia_matched": 1, "energia_added": 1, "energia_skipped_near_osm": 1, "energia_skipped_stale": 1,
        })

    def test_osm_station_gets_fuels_and_day_prices(self):
        tags = self.tags("node/1")
        self.assertEqual(tags["energia:id"], "10")
        self.assertEqual(tags["fuel:octane_95"], "yes")
        self.assertEqual(tags["price:super"], "1500")
        self.assertEqual(tags["price:super:date"], "2026-11-20")
        self.assertEqual(tags["price:cng"], "800")
        self.assertEqual(tags["energia:date"], "2026-11-20")
        self.assertEqual(tags["brand"], "YPF")       # OSM's own tags are kept
        self.assertEqual(tags["fuel:cng"], "yes")

    def test_station_missing_from_osm_is_added(self):
        tags = self.tags("energia/20")
        self.assertEqual(tags["brand"], "Puma")
        self.assertEqual(tags["energia:only"], "yes")
        self.assertEqual(tags["addr:city"], "Los Antiguos")
        self.assertEqual(tags["price:diesel"], "1600")
        kind, lat = self.db.execute("SELECT kind, latitude FROM poi WHERE osmId = 'energia/20'").fetchone()
        self.assertEqual((kind, lat), ("fuel", -46.55))
        rowid = self.db.execute("SELECT rowid FROM poi WHERE osmId = 'energia/20'").fetchone()[0]
        self.assertEqual(self.db.execute("SELECT count(*) FROM poiIndex WHERE id = ?", (rowid,)).fetchone()[0], 1)

    def test_likely_duplicates_and_old_reports_are_not_added(self):
        self.assertIsNone(self.tags("energia/40"))  # 330 m from an OSM station
        self.assertIsNone(self.tags("energia/30"))  # last report in 2024
        self.assertIsNone(self.tags("energia/50"))


if __name__ == "__main__":
    unittest.main()
