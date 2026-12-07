#!/usr/bin/env bash
# Builds the offline data for the phone from the Geofabrik Argentina extract:
#   out/pois.sqlite        POIs in the app's layout (poi + poiIndex R*Tree)
#   out/argentina.pmtiles  OpenMapTiles-schema vector tiles (Planetiler)
#   out/manifest.json      version, sizes, SHA-256
# Needs: python3 with `osmium`, Java 25+, curl. TILER_JAR points at planetiler.jar.
set -euo pipefail
# Planetiler treats any PLANETILER_* environment variable as an option, so none are used here.

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${OUT:-$HERE/out}"
SRC_URL="${SRC_URL:-https://download.geofabrik.de/south-america/argentina-latest.osm.pbf}"
VERSION="${VERSION:-$(date -u +%Y-%m-%d)}"
TILER_JAR="${TILER_JAR:?set TILER_JAR}"

mkdir -p "$OUT"
PBF="$OUT/argentina-latest.osm.pbf"

echo "== Download extract"
curl -fL --retry 4 -o "$PBF" "$SRC_URL"
curl -fL --retry 4 -o "$PBF.md5" "$SRC_URL.md5"
(cd "$OUT" && sed "s#  .*#  argentina-latest.osm.pbf#" argentina-latest.osm.pbf.md5 | md5sum -c -)

echo "== POIs"
python3 "$HERE/extract_pois.py" "$PBF" "$OUT/pois.sqlite" > "$OUT/poi-counts.json"
cat "$OUT/poi-counts.json"

echo "== Tiles"
java -Xmx5g -jar "$TILER_JAR" \
  --osm-path="$PBF" \
  --output="$OUT/argentina.pmtiles" \
  --download \
  --download-dir="$OUT/sources" \
  --tmpdir="$OUT/tmp" \
  --force

echo "== Manifest"
python3 "$HERE/make_manifest.py" "$VERSION" "$OUT/manifest.json" \
  "$OUT/pois.sqlite" "$OUT/argentina.pmtiles" --counts "$OUT/poi-counts.json"
cat "$OUT/manifest.json"
