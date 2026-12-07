-- Same layout as the app's RideStore migration v1 (tables poi and poiIndex),
-- so the phone can copy rows straight across.
CREATE TABLE poi (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    osmId TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    latitude DOUBLE NOT NULL,
    longitude DOUBLE NOT NULL,
    name TEXT,
    openingHours TEXT,
    tags TEXT NOT NULL
);
CREATE INDEX poi_on_kind ON poi(kind);
CREATE VIRTUAL TABLE poiIndex USING rtree(id, minLat, maxLat, minLon, maxLon);
