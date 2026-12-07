# Himalayan map data

Offline map data for Argentina, used by a personal touring app. Each Release holds:

- `argentina.pmtiles`: vector tiles (OpenMapTiles schema), built with Planetiler
- `pois.sqlite`: fuel stations, hospitals, clinics, police, ATMs, camping, lodging and food, with an R*Tree index
- `manifest.json`: version, sizes and SHA-256 of each file, POI counts

The app downloads the latest Release over Wi-Fi.

## Licence

Map data © OpenStreetMap contributors, available under the Open Database License (ODbL 1.0): https://www.openstreetmap.org/copyright
Source extract: Geofabrik, https://download.geofabrik.de/south-america/argentina.html
