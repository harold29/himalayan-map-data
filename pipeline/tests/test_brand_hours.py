import json
import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import add_brand_hours  # noqa: E402
import fetch_brand_hours as fetch  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))


class HoursTextTests(unittest.TestCase):
    def test_every_day_all_day_is_24_7(self):
        self.assertEqual(fetch.week_to_osm([["00:00-24:00"]] * 7), "24/7")
        self.assertEqual(fetch.week_to_osm([["00:00-23:59"]] * 7), "24/7")

    def test_same_hours_every_day_has_no_days(self):
        self.assertEqual(fetch.week_to_osm([["06:00-22:00"]] * 7), "06:00-22:00")

    def test_runs_of_days_are_joined(self):
        week = [["06:00-22:00"]] * 5 + [["07:00-21:00"]] * 2
        self.assertEqual(fetch.week_to_osm(week), "Mo-Fr 06:00-22:00; Sa,Su 07:00-21:00")

    def test_closed_day_and_split_hours(self):
        week = [["06:00-13:00", "16:00-22:00"]] * 6 + [[]]
        self.assertEqual(fetch.week_to_osm(week), "Mo-Sa 06:00-13:00,16:00-22:00; Su off")

    def test_closing_at_midnight(self):
        self.assertEqual(fetch.week_to_osm([["06:00-00:00"]] * 7), "06:00-24:00")

    def test_no_hours(self):
        self.assertIsNone(fetch.week_to_osm([[]] * 7))


class AxionTests(unittest.TestCase):
    def item(self, **days):
        base = {d + "Horarios": "06:00-22:00" for d in fetch.AXION_DAYS}
        base.update({k + "Horarios": v for k, v in days.items()})
        return base

    def test_week(self):
        self.assertEqual(fetch.axion_hours(self.item(domingo="08:00-20:00")), "Mo-Sa 06:00-22:00; Su 08:00-20:00")

    def test_two_spans_in_a_day(self):
        self.assertEqual(fetch.axion_hours(self.item(sabado="00:00-02:00, 06:00-24:00", domingo="00:00-02:00, 06:00-24:00")),
                         "Mo-Fr 06:00-22:00; Sa,Su 00:00-02:00,06:00-24:00")

    def test_a_missing_day_is_unknown_not_closed(self):
        item = self.item()
        del item["martesHorarios"]
        self.assertIsNone(fetch.axion_hours(item))

    def test_closed_day(self):
        self.assertEqual(fetch.axion_hours(self.item(domingo="Cerrado")), "Mo-Sa 06:00-22:00; Su off")

    def test_unreadable_text_is_dropped(self):
        self.assertIsNone(fetch.axion_hours(self.item(lunes="de 6 a 22")))

    def test_coordinates_with_a_comma(self):
        self.assertEqual(fetch.parse_coordinate("-33,624167"), -33.624167)


class ShellTests(unittest.TestCase):
    def test_open_24_hours(self):
        self.assertEqual(fetch.shell_hours({"forecourt_open_status": "twenty_four_hour"}), "24/7")

    def test_two_days_are_a_range(self):
        detail = {"forecourt_opening_hours": [{"days": ["Mon", "Fri"], "hours": [["06:00", "22:00"]]},
                                              {"days": ["Sat"], "hours": [["07:00", "21:00"]]},
                                              {"days": ["Sun"], "hours": [["08:00", "20:00"]]}]}
        self.assertEqual(fetch.shell_hours(detail), "Mo-Fr 06:00-22:00; Sa 07:00-21:00; Su 08:00-20:00")

    def test_a_day_not_listed_is_unknown(self):
        detail = {"forecourt_opening_hours": [{"days": ["Mon", "Fri"], "hours": [["06:00", "22:00"]]}]}
        self.assertIsNone(fetch.shell_hours(detail))

    def test_no_hours(self):
        self.assertIsNone(fetch.shell_hours({"forecourt_opening_hours": []}))


class AddBrandHoursTests(unittest.TestCase):
    """Four fuel POIs near Córdoba, and brand stations placed around them."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.db_path = os.path.join(self.tmp, "pois.sqlite")
        db = sqlite3.connect(self.db_path)
        with open(os.path.join(HERE, "..", "schema.sql"), encoding="utf-8") as f:
            db.executescript(f.read())
        pois = [
            ("node/1", -31.40000, -64.18000, None, {"amenity": "fuel"}),                      # no brand, no hours
            ("node/2", -31.50000, -64.18000, None, {"amenity": "fuel", "brand": "Esso"}),     # Axion's old name
            ("node/3", -31.60000, -64.18000, "PH,Mo-Su 08:00", {"amenity": "fuel", "brand": "Shell"}),
            ("node/4", -31.70000, -64.18000, None, {"amenity": "fuel", "brand": "YPF"}),      # other brand
        ]
        for osm_id, lat, lon, hours, tags in pois:
            cur = db.execute("INSERT INTO poi (osmId, kind, latitude, longitude, name, openingHours, tags) "
                             "VALUES (?, 'fuel', ?, ?, NULL, ?, ?)", (osm_id, lat, lon, hours, json.dumps(tags)))
            db.execute("INSERT INTO poiIndex VALUES (?, ?, ?, ?, ?)", (cur.lastrowid, lat, lat, lon, lon))
        db.commit()
        db.close()
        stations = [
            {"brand": "Shell", "id": "a", "lat": -31.40050, "lon": -64.18000, "hours": "24/7"},         # 56 m
            {"brand": "Axion", "id": "b", "lat": -31.50000, "lon": -64.18100, "hours": "06:00-22:00"},  # 95 m
            {"brand": "Shell", "id": "c", "lat": -31.60000, "lon": -64.18000, "hours": "24/7"},
            {"brand": "Axion", "id": "d", "lat": -31.70000, "lon": -64.18000, "hours": "24/7"},         # YPF there
            {"brand": "Axion", "id": "e", "lat": -31.80000, "lon": -64.18000, "hours": "24/7"},         # nothing there
            {"brand": "Shell", "id": "f", "lat": -31.40300, "lon": -64.18000, "hours": "07:00-23:00"},  # 333 m
        ]
        self.hours_path = os.path.join(self.tmp, "brand-hours.json")
        with open(self.hours_path, "w", encoding="utf-8") as f:
            json.dump(stations, f)
        self.counts = add_brand_hours.add(self.hours_path, self.db_path, "2026-12-08")
        self.db = sqlite3.connect(self.db_path)

    def tearDown(self):
        self.db.close()

    def row(self, osm_id):
        hours, tags = self.db.execute("SELECT openingHours, tags FROM poi WHERE osmId = ?", (osm_id,)).fetchone()
        return hours, json.loads(tags)

    def test_counts(self):
        self.assertEqual(self.counts, {"brand_hours_stations": 6, "brand_hours_added": 2,
                                       "brand_hours_replaced_osm": 1, "brand_hours_unmatched": 3})

    def test_station_with_no_hours_gets_the_brands(self):
        hours, tags = self.row("node/1")
        self.assertEqual(hours, "24/7")
        self.assertEqual(tags["opening_hours:source"], "Shell station finder")
        self.assertEqual(tags["opening_hours:date"], "2026-12-08")

    def test_esso_on_the_map_matches_axion(self):
        self.assertEqual(self.row("node/2")[0], "06:00-22:00")

    def test_brand_hours_win_and_osm_value_is_kept(self):
        hours, tags = self.row("node/3")
        self.assertEqual(hours, "24/7")
        self.assertEqual(tags["opening_hours:osm"], "PH,Mo-Su 08:00")

    def test_other_brand_is_not_touched(self):
        hours, tags = self.row("node/4")
        self.assertIsNone(hours)
        self.assertNotIn("opening_hours:source", tags)


if __name__ == "__main__":
    unittest.main()
