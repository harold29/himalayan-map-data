#!/usr/bin/env bash
# Builds the offline data for the phone from the Geofabrik Argentina extract:
#   out/pois.sqlite        POIs in the app's layout (poi + poiIndex R*Tree), fuel stations
#                          merged with the Secretaría de Energía list (add_energia.py)
#                          and Personal's cell towers from OpenCelliD (add_towers.py, tables tower + towerIndex)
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

echo "== Energía stations (fuels and prices)"
# The CSV's file name changes with each upload, so ask the data portal (CKAN) for the current link.
# The portal often refuses connections from outside Argentina (GitHub's runners included), so when the
# download fails the build uses the copy kept in pipeline/data (refreshed with refresh_energia.sh).
ENERGIA_CSV="$OUT/surtidor.csv"
ENERGIA_COPY="$HERE/data/energia-surtidor.csv.gz"
if ENERGIA_URL="$(curl -fsSL --connect-timeout 20 --retry 2 "https://datos.energia.gob.ar/api/3/action/package_show?id=precios-en-surtidor" \
      | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]["resources"]; print(next(x["url"] for x in r if "314" in x["name"]))')" \
   && curl -fL --connect-timeout 20 --retry 2 -o "$ENERGIA_CSV" "$ENERGIA_URL"; then
  echo "Using the live Energía file"
  python3 "$HERE/add_energia.py" "$ENERGIA_CSV" "$OUT/pois.sqlite"
elif [ -f "$ENERGIA_COPY" ]; then
  echo "::warning::Energía site not reachable; using the copy in pipeline/data ($(git -C "$HERE" log -1 --format=%cs -- data/energia-surtidor.csv.gz 2>/dev/null || echo 'date unknown'))"
  gunzip -c "$ENERGIA_COPY" > "$ENERGIA_CSV"
  python3 "$HERE/add_energia.py" "$ENERGIA_CSV" "$OUT/pois.sqlite"
else
  # The map is still useful without it; the build goes on with OSM data only.
  echo "::warning::Energía station data not available; building with OSM stations only"
fi

echo "== Cell towers (OpenCelliD, Personal)"
# OPENCELLID_TOKEN is a repository secret. OpenCelliD limits downloads per token per day, so the last good
# file is kept in TOWERS_CACHE (a GitHub Actions cache) and used when the download fails.
TOWERS_CACHE="${TOWERS_CACHE:-$OUT/towers-cache}"
TOWERS_CSV="$TOWERS_CACHE/opencellid-722.csv.gz"
mkdir -p "$TOWERS_CACHE"
if [ -n "${OPENCELLID_TOKEN:-}" ] \
   && curl -fsSL --connect-timeout 20 --retry 2 -o "$TOWERS_CSV.new" \
        "https://opencellid.org/ocid/downloads?token=${OPENCELLID_TOKEN}&type=mcc&file=722.csv.gz" \
   && gzip -t "$TOWERS_CSV.new" 2>/dev/null; then
  # A refused download answers with a short text page, not a gzip file; gzip -t catches it.
  mv "$TOWERS_CSV.new" "$TOWERS_CSV"
  echo "Using a fresh OpenCelliD file"
else
  rm -f "$TOWERS_CSV.new"
  echo "::warning::OpenCelliD download failed or no token; using the cached file if there is one"
fi
if [ -f "$TOWERS_CSV" ]; then
  python3 "$HERE/add_towers.py" "$TOWERS_CSV" "$OUT/pois.sqlite" > "$OUT/tower-counts.json"
  cat "$OUT/tower-counts.json"
  # The manifest's counts are whole numbers only: add the tower totals, keep the per-network ones in the log.
  python3 - "$OUT/poi-counts.json" "$OUT/tower-counts.json" <<'PY'
import json, sys
counts = json.load(open(sys.argv[1])); towers = json.load(open(sys.argv[2]))
counts["towers"] = towers["towers"]
json.dump(counts, open(sys.argv[1], "w"), indent=2, sort_keys=True)
PY
else
  # The map works without towers; the phone then shows no dead-zone estimate.
  echo "::warning::No OpenCelliD data; building without towers"
fi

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
