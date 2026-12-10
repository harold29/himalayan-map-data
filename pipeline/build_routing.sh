#!/usr/bin/env bash
# Builds Valhalla routing tiles for the phone (Phase 5, offline routing) from the Geofabrik Argentina extract:
#   out/valhalla_tiles.tar     routing graph as one tar, read by valhalla-mobile on the iPhone
#   out/routing-stats.json     tile size, build time, and a test route's time and length
# Needs: docker, curl. Runs Valhalla's own image (VALHALLA_IMAGE), pinned to the Valhalla version
# that valhalla-mobile bundles, so the tile format matches.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${OUT:-$HERE/out}"
SRC_URL="${SRC_URL:-https://download.geofabrik.de/south-america/argentina-latest.osm.pbf}"
VALHALLA_IMAGE="${VALHALLA_IMAGE:-ghcr.io/valhalla/valhalla:3.9.2}"

mkdir -p "$OUT"
PBF="$OUT/argentina-latest.osm.pbf"
if [ ! -f "$PBF" ]; then
  echo "== Download extract"
  curl -fL --retry 6 --retry-all-errors --retry-delay 30 -o "$PBF" "$SRC_URL"
  curl -fL --retry 6 --retry-all-errors --retry-delay 30 -o "$PBF.md5" "$SRC_URL.md5"
  (cd "$OUT" && sed "s#  .*#  argentina-latest.osm.pbf#" argentina-latest.osm.pbf.md5 | md5sum -c -)
fi

echo "== Valhalla tiles ($VALHALLA_IMAGE)"
START=$(date +%s)
docker run --rm --user "$(id -u):$(id -g)" -v "$OUT:/data" -w /data "$VALHALLA_IMAGE" bash -euo pipefail -c '
  rm -rf valhalla_tiles valhalla_tiles.tar
  mkdir -p valhalla_tiles
  valhalla_build_config \
    --mjolnir-tile-dir /data/valhalla_tiles \
    --mjolnir-tile-extract /data/valhalla_tiles.tar \
    --mjolnir-admin /data/valhalla_tiles/admins.sqlite \
    --mjolnir-timezone /data/valhalla_tiles/timezones.sqlite \
    --mjolnir-concurrency "$(nproc)" \
    --service-limits-motorcycle-max-distance 5000000.0 \
    --service-limits-auto-max-distance 5000000.0 > /data/valhalla.json
  valhalla_build_admins -c /data/valhalla.json /data/argentina-latest.osm.pbf
  valhalla_build_timezones > /data/valhalla_tiles/timezones.sqlite
  valhalla_build_tiles -c /data/valhalla.json /data/argentina-latest.osm.pbf
  valhalla_build_extract -c /data/valhalla.json -v
'
BUILD_SECONDS=$(( $(date +%s) - START ))

echo "== Test route: Buenos Aires to Mendoza, motorcycle"
# One-shot request with the CLI; proves the tar routes and gives a rough time on the runner.
REQUEST='{"locations":[{"lat":-34.6037,"lon":-58.3816},{"lat":-32.8895,"lon":-68.8458}],"costing":"motorcycle","costing_options":{"motorcycle":{"use_highways":1.0,"use_trails":0.0}},"units":"kilometers"}'
ROUTE_START=$(date +%s%N)
docker run --rm --user "$(id -u):$(id -g)" -v "$OUT:/data" -w /data "$VALHALLA_IMAGE" \
  valhalla_service /data/valhalla.json route "$REQUEST" > "$OUT/test-route.json" || {
  # The CLI exits non-zero when Valhalla answers with an error; the answer says why.
  echo "::error::Test route failed:"; head -c 2000 "$OUT/test-route.json"; echo; exit 1; }
ROUTE_MS=$(( ($(date +%s%N) - ROUTE_START) / 1000000 ))

python3 - "$OUT" "$BUILD_SECONDS" "$ROUTE_MS" <<'PY'
import json, os, sys
out, build_s, route_ms = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
route = json.load(open(os.path.join(out, "test-route.json")))
km = route["trip"]["summary"]["length"]
if not 900 < km < 1300:
    sys.exit(f"test route length {km} km is not plausible for Buenos Aires to Mendoza")
stats = {
    "tilesBytes": os.path.getsize(os.path.join(out, "valhalla_tiles.tar")),
    "buildSeconds": build_s,
    "testRouteKm": round(km),
    "testRouteMinutes": round(route["trip"]["summary"]["time"] / 60),
    "testRouteMsOnRunner": route_ms,
}
json.dump(stats, open(os.path.join(out, "routing-stats.json"), "w"), indent=2, sort_keys=True)
print(json.dumps(stats, indent=2, sort_keys=True))
PY
