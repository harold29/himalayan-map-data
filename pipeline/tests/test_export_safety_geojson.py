import json
import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import add_safety  # noqa: E402
import export_safety_geojson  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))


class ExportSafetyTests(unittest.TestCase):
    def test_export(self):
        folder = tempfile.mkdtemp()
        pois = os.path.join(folder, "pois.sqlite")
        sqlite3.connect(pois).close()
        add_safety.build(os.path.join(HERE, "safety_sample.osm"), os.path.join(HERE, "snic_sample.csv"), pois)
        out = os.path.join(folder, "safety-zones.geojson")
        self.assertEqual(export_safety_geojson.export(pois, out), 2)
        with open(out) as f:
            data = json.load(f)
        self.assertEqual(data["type"], "FeatureCollection")
        props = {f["properties"]["department"]: f["properties"] for f in data["features"]}
        self.assertEqual(props["Luján"]["robberyRate"], 80.0)
        self.assertEqual(props["Partido de General Belgrano"]["level"], "high")
        for feature in data["features"]:
            self.assertIn(feature["geometry"]["type"], ("Polygon", "MultiPolygon"))

    def test_no_safety_table_gives_an_empty_layer(self):
        folder = tempfile.mkdtemp()
        pois = os.path.join(folder, "pois.sqlite")
        sqlite3.connect(pois).close()
        out = os.path.join(folder, "safety-zones.geojson")
        self.assertEqual(export_safety_geojson.export(pois, out), 0)


if __name__ == "__main__":
    unittest.main()
