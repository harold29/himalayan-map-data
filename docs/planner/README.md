# Web planner

Copy of `web/planner/` from harold29/motorcycle-app (the source and its tests live there; see its
`docs/web-planner.md`). Served at https://harold29.github.io/himalayan-map-data/planner/. Trips and events are behind
Supabase sign-in.

The `*.geojson` map layers (tolls, cameras, fuel, lodging, mechanics, towns, safety zones and, once OpenCelliD
answers, `coverage.geojson` for Personal, Movistar and Claro) are written here by the "Web planner layers" workflow
(`pipeline/export_planner_layers.py`) from the latest OSM build release. Browsers can't read Release assets.
