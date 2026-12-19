#!/usr/bin/env bash
# Builds the offline data for the phone from the Geofabrik Argentina extract:
#   out/pois.sqlite        POIs in the app's layout (poi + poiIndex R*Tree), fuel stations
#                          merged with the Secretaría de Energía list (add_energia.py)
#                          opening hours from the Shell and Axion station finders (fetch/add_brand_hours.py)
#                          and cell towers from OpenCelliD (add_towers.py: Personal in tower + towerIndex,
#                          Movistar and Claro in carrierTower + carrierTowerIndex)
#                          and named places for offline search (extract_places.py, tables place + placeSearch)
#   out/speeds.sqlite      speed limits and fixed speed cameras (extract_speeds.py)
#   out/argentina.pmtiles  OpenMapTiles-schema vector tiles (Planetiler)
# Routing tiles are built separately by build_routing.sh (its own job in the workflow).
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
curl -fL --retry 6 --retry-all-errors --retry-delay 30 -o "$PBF" "$SRC_URL"
curl -fL --retry 6 --retry-all-errors --retry-delay 30 -o "$PBF.md5" "$SRC_URL.md5"
(cd "$OUT" && sed "s#  .*#  argentina-latest.osm.pbf#" argentina-latest.osm.pbf.md5 | md5sum -c -)

echo "== POIs"
python3 "$HERE/extract_pois.py" "$PBF" "$OUT/pois.sqlite" > "$OUT/poi-counts.json"
cat "$OUT/poi-counts.json"

echo "== Places for offline search"
python3 "$HERE/extract_places.py" "$PBF" "$OUT/pois.sqlite" > "$OUT/place-counts.json"
cat "$OUT/place-counts.json"

echo "== Safety zones (SNIC crime figures by department)"
# Ministerio de Seguridad open data on datos.gob.ar. The file's link changes with each upload, so ask the
# portal (CKAN) for the current department file. Without it the map still builds, with no safety zones.
SNIC_FILE="$OUT/snic-departamentos"
if SNIC_URL="$(curl -fsSL --connect-timeout 20 --retry 2 "https://datos.gob.ar/api/3/action/package_search?q=snic+departamentos&rows=20" \
      | python3 -c '
import json, sys
best = None
for pkg in json.load(sys.stdin)["result"]["results"]:
    for r in pkg["resources"]:
        text = (r.get("name", "") + " " + r.get("url", "")).lower()
        fmt = (r.get("format") or "").lower()
        if "departament" not in text or fmt not in ("csv", "zip"):
            continue
        score = (("anual" in text) * 2) + ("mes" not in text) + ("snic" in text)
        if best is None or score > best[0]:
            best = (score, r["url"])
print(best[1])')" \
   && curl -fL --connect-timeout 20 --retry 3 --retry-all-errors -o "$SNIC_FILE" "$SNIC_URL"; then
  echo "SNIC file: $SNIC_URL"
  python3 "$HERE/add_safety.py" "$PBF" "$SNIC_FILE" "$OUT/pois.sqlite" > "$OUT/safety-counts.json" \
    || { echo "::warning::SNIC file could not be read; building without safety zones"; echo '{}' > "$OUT/safety-counts.json"; }
else
  echo "::warning::SNIC department file not reachable; building without safety zones"
  echo '{}' > "$OUT/safety-counts.json"
fi
cat "$OUT/safety-counts.json"

echo "== Speed limits and cameras"
python3 "$HERE/extract_speeds.py" "$PBF" "$OUT/speeds.sqlite" > "$OUT/speed-counts.json"
cat "$OUT/speed-counts.json"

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

echo "== Station hours (Shell and Axion station finders)"
# The brands' websites, not open data: they can change or block them. When the fetch fails the build uses
# the copy kept in pipeline/data (refresh it with: python3 pipeline/fetch_brand_hours.py hours.json && gzip).
HOURS_JSON="$OUT/brand-hours.json"
HOURS_COPY="$HERE/data/brand-hours.json.gz"
HOURS_DATE="$VERSION"
if python3 "$HERE/fetch_brand_hours.py" "$HOURS_JSON"; then
  echo "Using live station hours"
elif [ -f "$HOURS_COPY" ]; then
  HOURS_DATE="$(git -C "$HERE" log -1 --format=%cs -- data/brand-hours.json.gz 2>/dev/null || echo "$VERSION")"
  echo "::warning::Station finders not reachable; using the copy in pipeline/data ($HOURS_DATE)"
  gunzip -c "$HOURS_COPY" > "$HOURS_JSON"
else
  HOURS_JSON=""
  echo "::warning::No brand station hours; building with OSM hours only"
fi
if [ -n "$HOURS_JSON" ]; then
  python3 "$HERE/add_brand_hours.py" "$HOURS_JSON" "$OUT/pois.sqlite" "$HOURS_DATE" > "$OUT/hours-counts.json"
  cat "$OUT/hours-counts.json"
  python3 - "$OUT/poi-counts.json" "$OUT/hours-counts.json" <<'PY'
import json, sys
counts = json.load(open(sys.argv[1])); hours = json.load(open(sys.argv[2]))
counts["fuel_with_brand_hours"] = hours["brand_hours_added"] + hours["brand_hours_replaced_osm"]
json.dump(counts, open(sys.argv[1], "w"), sort_keys=True)
PY
fi

echo "== Cell towers (OpenCelliD: Personal, Movistar, Claro)"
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
counts["towersMovistar"] = towers["towers_movistar"]
counts["towersClaro"] = towers["towers_claro"]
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

echo "== Counts"
# Places and speed counts join the POI counts shown in the manifest (whole numbers only).
python3 - "$OUT/poi-counts.json" "$OUT/place-counts.json" "$OUT/speed-counts.json" "$OUT/safety-counts.json" <<'PY'
import json, sys
counts = json.load(open(sys.argv[1]))
places = json.load(open(sys.argv[2]))
counts["repairs"] = places.pop("repair", 0)
counts["tolls"] = places.pop("toll", 0)
counts["places"] = sum(places.values())
counts.update(json.load(open(sys.argv[3])))
counts.update({k: v for k, v in json.load(open(sys.argv[4])).items() if k in ("safetyZones", "safetyZonesHigh")})
json.dump(counts, open(sys.argv[1], "w"), indent=2, sort_keys=True)
PY

# The workflow writes the manifest after the routing job, so it can list valhalla_tiles.tar too.
if [ -z "${SKIP_MANIFEST:-}" ]; then
  echo "== Manifest"
  EXTRA=""
  [ -f "$OUT/valhalla_tiles.tar" ] && EXTRA="$OUT/valhalla_tiles.tar"
  python3 "$HERE/make_manifest.py" "$VERSION" "$OUT/manifest.json" \
    "$OUT/pois.sqlite" "$OUT/argentina.pmtiles" "$OUT/speeds.sqlite" $EXTRA --counts "$OUT/poi-counts.json"
  cat "$OUT/manifest.json"
fi
