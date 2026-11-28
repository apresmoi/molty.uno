#!/usr/bin/env bash
# cells_build.sh: the sparse cells pass and the drawing's cache made the fast way against the reference (cells_test.c:
# mole_fluid.c as the web module's native build, in device mode): the idle cat, two gestures, the rhythm clock, the waves
# scope, the atlas's cards, a say, a question, the rain and changes of picture, with the lab's knob `cells` at 0 (the
# full pass), 1 (sparse), 2 (its check), 3 (the producers' flags) and 4 (theirs), and `strokes` at 1 (fast), 2 (its check)
# and 3; the panel the same on every frame, no cell passed over that was not settled, no change a producer did not flag,
# no pixel of the cache made otherwise. Needs cJSON from ESP-IDF (IDF_PATH, default ~/esp/esp-idf) and node.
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
# runs: "cells strokes"; the first is the reference
RUNS=("0 0" "1 0" "2 0" "3 0" "4 0" "0 1" "0 2" "0 3" "0 4" "3 1" "3 4" "3 4 1" "3 1 1")
for r in "${RUNS[@]}"; do
  t="${r// /-}"
  "$OUT/cells_test" "$ROOT" "$OUT/chords.json" "$OUT/lib.json" "$OUT/atlas.jsonl" $r > "$OUT/panel$t.txt" 2> "$OUT/log$t.txt" || { cat "$OUT/log$t.txt"; echo "FAIL cells, strokes $r: a part of the run did not show"; exit 1; }
  cat "$OUT/log$t.txt"
done
fail=0
for r in "${RUNS[@]:1}"; do
  t="${r// /-}"
  if ! cmp -s "$OUT/panel0-0.txt" "$OUT/panel$t.txt"; then
    echo "FAIL cells, strokes $r: the panel differs from the reference at frame $(cmp "$OUT/panel0-0.txt" "$OUT/panel$t.txt" | sed -n 's/.*line \([0-9]*\).*/\1/p')"; fail=1
  fi
done
grep -q 'misses 0$' "$OUT/log2-0.txt" || { echo "FAIL cells 2: cells passed over that were not settled"; fail=1; }
grep -q 'misses 0$' "$OUT/log4-0.txt" || { echo "FAIL cells 4: cells changed that no producer flagged"; fail=1; }
grep -q 'otherwise 0$' "$OUT/log0-2.txt" || { echo "FAIL strokes 2: the cache's pixels made otherwise"; fail=1; }
n=$(wc -l < "$OUT/panel0-0.txt" | tr -d ' ')
[ "$fail" = 0 ] && echo "cells_test: the same panel on all $n frames with cells 0 to 4, strokes 1 to 4, cells 3 with strokes 1 and 4, and group, no miss"
exit $fail
