#!/usr/bin/env bash
# cells_build.sh: the sparse cells pass against the full one (cells_test.c: mole_fluid.c as the web module's native
# build, in device mode): the idle cat, two gestures, the rhythm clock, the waves scope, the atlas's cards and changes of
# picture, with the lab's knob `cells` at 0 (the full pass), 1 (sparse) and 2 (the check); the panel the same on every
# frame and no cell passed over that was not settled. Needs cJSON from ESP-IDF (IDF_PATH, default ~/esp/esp-idf) and node.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/molty-cells.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT
node --input-type=module -e "import { wire } from '$ROOT/skills/molty-waves/scripts/chords.mjs'; console.log(JSON.stringify(wire()));" > "$OUT/chords.json"
node --input-type=module -e "import { load, wireLibrary } from '$ROOT/skills/molty-rhythm/scripts/library.mjs'; console.log(JSON.stringify(wireLibrary(load())));" > "$OUT/lib.json"
mkdir -p "$OUT/place"
echo '{"name":"Berlin","lat":52.5,"lon":13.4,"tz":"Europe/Berlin"}' > "$OUT/place/atlas-place.json"
MOLTY_CONFIG_DIR="$OUT/place" node "$ROOT/skills/molty-atlas/scripts/atlas.mjs" show orion --at 2026-11-27T21:00:00Z --dry-run | grep '^{' > "$OUT/atlas.jsonl"
"$HERE/../../web/build.sh" test "$OUT" "$HERE/cells_test.c"
for m in 0 1 2 3; do
  "$OUT/cells_test" "$ROOT" "$OUT/chords.json" "$OUT/lib.json" "$OUT/atlas.jsonl" "$m" > "$OUT/panel$m.txt" 2> "$OUT/log$m.txt" || { cat "$OUT/log$m.txt"; echo "FAIL cells $m: a part of the run did not show"; exit 1; }
  cat "$OUT/log$m.txt"
done
fail=0
for m in 1 2 3; do
  if ! cmp -s "$OUT/panel0.txt" "$OUT/panel$m.txt"; then
    echo "FAIL cells $m: the panel differs from the full pass at frame $(cmp "$OUT/panel0.txt" "$OUT/panel$m.txt" | sed -n 's/.*line \([0-9]*\).*/\1/p')"; fail=1
  fi
done
grep -q 'misses 0$' "$OUT/log2.txt" || { echo "FAIL cells 2: cells passed over that were not settled"; fail=1; }
n=$(wc -l < "$OUT/panel0.txt" | tr -d ' ')
[ "$fail" = 0 ] && echo "cells_test: the same panel on all $n frames with cells 0, 1, 2 and 3, no miss"
exit $fail
