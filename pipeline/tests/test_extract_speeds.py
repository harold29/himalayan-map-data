import json
import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import extract_places  # noqa: E402
import extract_speeds  # noqa: E402

SAMPLE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "speeds_sample.osm")


class ParseTests(unittest.TestCase):
    def test_speed_values(self):
        self.assertEqual(extract_speeds.parse_speed("60"), 60)
        self.assertEqual(extract_speeds.parse_speed("40 mph"), 64)
        self.assertEqual(extract_speeds.parse_speed("80;60"), 60)
        self.assertIsNone(extract_speeds.parse_speed("AR:urban"))
        self.assertIsNone(extract_speeds.parse_speed("none"))
        self.assertIsNone(extract_speeds.parse_speed("signals"))
        self.assertIsNone(extract_speeds.parse_speed("999"))

    def test_zones(self):
        self.assertEqual(extract_speeds.zone_of({"maxspeed": "AR:urban"}), "urban")
        self.assertEqual(extract_speeds.zone_of({"zone:maxspeed": "AR:rural"}), "rural")
        self.assertEqual(extract_speeds.zone_of({"motorroad": "yes"}), "semimotorway")
        self.assertIsNone(extract_speeds.zone_of({"maxspeed": "60"}))


class ExtractSpeedsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        path = os.path.join(cls.tmp, "speeds.sqlite")
        cls.counts = extract_speeds.extract(SAMPLE, path)
        cls.db = sqlite3.connect(path)

    @classmethod
    def tearDownClass(cls):
        cls.db.close()

    def test_counts(self):
        self.assertEqual(self.counts, {"speedWays": 4, "speedWaysWithLimit": 3, "cameras": 6,
                                       "redLightCameras": 3})

    def test_ways(self):
        rows = {r[0]: r[1:] for r in self.db.execute(
            "SELECT wayId, highway, maxForward, maxBackward, zone, oneway, line FROM speedWay")}
        self.assertEqual(rows[100][:5], ("primary", 60, 60, None, 0))
        self.assertEqual(rows[101][:5], ("residential", None, None, "urban", 0))
        self.assertEqual(rows[102][:5], ("trunk", 120, 100, "semimotorway", 0))
        self.assertEqual(rows[104][:5], ("motorway", 129, 129, None, 1))
        self.assertNotIn(103, rows)
        self.assertEqual(json.loads(rows[100][5]), [[-34.6, -58.4], [-34.601, -58.401]])

    def test_index_finds_way(self):
        ids = [r[0] for r in self.db.execute(
            "SELECT wayId FROM speedWay JOIN speedIndex ON speedIndex.id = speedWay.id "
            "WHERE minLat <= -34.6005 AND maxLat >= -34.6005 AND minLon <= -58.4005 AND maxLon >= -58.4005 ORDER BY wayId")]
        self.assertEqual(ids, [100, 102, 104])

    def test_cameras(self):
        rows = {r[0]: r[1:] for r in self.db.execute("SELECT osmId, maxspeed, facing, kind FROM camera")}
        self.assertEqual(rows["node/4"], (80, 45.0, "speed"))
        self.assertEqual(rows["node/5"], (100, None, "speed"))
        self.assertEqual(self.db.execute("SELECT count(*) FROM cameraIndex").fetchone()[0], 6)

    def test_red_light_cameras(self):
        rows = {r[0]: r[1:] for r in self.db.execute("SELECT osmId, maxspeed, kind FROM camera")}
        # enforcement=traffic_signals on the light itself
        self.assertEqual(rows["node/15"], (None, "red_light"))
        # a speed_camera node described as a red-light one; its maxspeed isn't what it checks
        self.assertEqual(rows["node/16"], (None, "red_light"))
        # the device of a traffic_signals enforcement relation
        self.assertEqual(rows["node/17"], (None, "red_light"))
        # in both a traffic_signals and a maxspeed relation: a speed camera
        self.assertEqual(rows["node/18"], (60, "speed"))

    def test_camera_kind(self):
        self.assertEqual(extract_speeds.camera_kind({"highway": "speed_camera"}), "speed")
        self.assertEqual(extract_speeds.camera_kind({"enforcement": "traffic_signals"}), "red_light")
        self.assertEqual(extract_speeds.camera_kind({"description": "Cámara de semáforo"}), "red_light")
        self.assertEqual(extract_speeds.camera_kind({"description": "Cruce en rojo"}, "speed"), "speed")


class ExtractPlacesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.path = os.path.join(cls.tmp, "pois.sqlite")
        sqlite3.connect(cls.path).close()
        cls.counts = extract_places.extract(SAMPLE, cls.path)
        cls.db = sqlite3.connect(cls.path)

    @classmethod
    def tearDownClass(cls):
        cls.db.close()

    def test_counts(self):
        self.assertEqual(self.counts, {"city": 1, "pass": 1, "repair": 3, "toll": 2})

    def test_tolls(self):
        rows = self.db.execute("SELECT osmId, kind, name, operator FROM toll ORDER BY osmId").fetchall()
        self.assertEqual(rows, [("node/13", "booth", "Peaje Hudson", "AUBASA"), ("node/14", "gantry", None, None)])
        self.assertEqual(self.db.execute("SELECT count(*) FROM tollIndex").fetchone()[0], 2)

    def test_repairs(self):
        rows = self.db.execute("SELECT osmId, kind, name FROM repair ORDER BY osmId").fetchall()
        self.assertEqual(rows, [("node/10", "motorcycle", "Motos Andes"), ("node/11", "tyres", None), ("node/12", "mechanic", None)])
        self.assertEqual(self.db.execute("SELECT count(*) FROM repairIndex").fetchone()[0], 3)

    def search(self, text):
        return [r[0] for r in self.db.execute(
            "SELECT place.name FROM placeSearch JOIN place ON place.id = placeSearch.rowid "
            "WHERE placeSearch MATCH ? ORDER BY place.rank", (text,))]

    def test_search_folds_accents(self):
        self.assertEqual(self.search("neuquen*"), ["Neuquén"])
        self.assertEqual(self.search("NEUQ*"), ["Neuquén"])

    def test_search_other_names(self):
        self.assertEqual(self.search("cumbre"), ["Paso Cristo Redentor"])

    def test_population(self):
        self.assertEqual(self.db.execute("SELECT population, rank FROM place WHERE kind='city'").fetchone(), (231198, 1))

    def test_rerun_replaces(self):
        extract_places.extract(SAMPLE, self.path)
        self.assertEqual(sqlite3.connect(self.path).execute("SELECT count(*) FROM place").fetchone()[0], 2)
