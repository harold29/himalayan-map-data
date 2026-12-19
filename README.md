# Himalayan map data

Offline map data for Argentina, used by a personal touring app. Each Release holds:

- `argentina.pmtiles`: vector tiles (OpenMapTiles schema), built with Planetiler
- `pois.sqlite`: fuel stations, hospitals, clinics, police, ATMs, camping, lodging and food, with an R*Tree index; and cell tower positions for likely dead zones and signal maps: Personal in `tower`, `towerIndex`; Movistar and Claro in `carrierTower` (`operator` m/c), `carrierTowerIndex`
- `pois.sqlite` also holds named places (`place`, FTS5 `placeSearch`) for offline search: towns, passes, border posts, viewpoints
- `pois.sqlite` also holds toll booths and gantries (`toll`, `tollIndex`), and crime-rate safety zones by department (`safetyZone`, `safetyIndex`) from the Ministerio de Seguridad's SNIC figures (datos.gob.ar), matched to OSM department boundaries; awareness only, never used for routing
- `speeds.sqlite`: roads with a speed limit or zone tag (`speedWay`, `speedIndex`) and fixed speed cameras (`camera`, `cameraIndex`)
- `valhalla_tiles.tar`: Valhalla routing tiles for offline routing on the phone (built with `pipeline/build_routing.sh`, Valhalla's Docker image pinned to the version in valhalla-mobile)
- `manifest.json`: version, sizes and SHA-256 of each file, POI counts

The app downloads the latest Release over Wi-Fi.

## Licence

Map data © OpenStreetMap contributors, available under the Open Database License (ODbL 1.0): https://www.openstreetmap.org/copyright
Source extract: Geofabrik, https://download.geofabrik.de/south-america/argentina.html

Crime figures: Sistema Nacional de Información Criminal (SNIC), Ministerio de Seguridad de la Nación, via datos.gob.ar.

Cell tower positions © OpenCelliD (Unwired Labs), CC BY-SA 4.0: https://opencellid.org. Downloaded with the `OPENCELLID_TOKEN` repository secret.

## Build

`pipeline/` builds the files; `.github/workflows/osm-build.yml` runs it every Monday 06:00 UTC (and on demand) and publishes a Release `osm-YYYY-MM-DD`, keeping the 4 newest.

Locally: Python 3 with `osmium`, Java 25, then

```bash
TILER_JAR=/path/to/planetiler.jar pipeline/build.sh
```

`pipeline/schema.sql` must match the app's `poi` / `poiIndex` tables.

## Family page

`docs/family/index.html` is the touring app's family live page, published with GitHub Pages (main branch, `docs/`) at https://harold29.github.io/himalayan-map-data/family/. It holds no data: a private link carries a secret after the `#`, and the page reads the rider's latest position from the app's Supabase function with it. The source lives in the app repo (`web/family/index.html`); this is a copy.
