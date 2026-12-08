#!/usr/bin/env bash
# Refreshes pipeline/data/energia-surtidor.csv.gz from the Secretaría de Energía portal.
# Run it from a machine in Argentina: the portal often refuses connections from abroad.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
URL="$(curl -fsSL --retry 4 "https://datos.energia.gob.ar/api/3/action/package_show?id=precios-en-surtidor" \
  | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]["resources"]; print(next(x["url"] for x in r if "314" in x["name"]))')"
TMP="$(mktemp)"
curl -fL --retry 4 -o "$TMP" "$URL"
head -1 "$TMP" | grep -q "latitud" || { echo "Unexpected file from $URL" >&2; exit 1; }
gzip -9 -c "$TMP" > "$HERE/data/energia-surtidor.csv.gz"
rm "$TMP"
echo "Updated data/energia-surtidor.csv.gz ($(wc -l < <(gunzip -c "$HERE/data/energia-surtidor.csv.gz")) lines)"
