#!/usr/bin/env bash
# floor_build.sh: the water floor on the device's screen (floor_test.c: mole_fluid.c as the web module's native build)
# with packages/duck, duckling and cat. FLOOR_RENDER=<dir> also writes a few screens there as PNG. Needs cJSON from
# ESP-IDF (IDF_PATH, default ~/esp/esp-idf).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/molty-floor.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT
"$HERE/../../web/build.sh" test "$OUT" "$HERE/floor_test.c"
if [ -n "${FLOOR_RENDER:-}" ]; then
  mkdir -p "$FLOOR_RENDER"
  "$OUT/floor_test" "$ROOT" "$FLOOR_RENDER"
  for f in "$FLOOR_RENDER"/*.ppm; do sips -s format png "$f" --out "${f%.ppm}.png" >/dev/null && rm "$f"; done
else
  "$OUT/floor_test" "$ROOT"
fi
