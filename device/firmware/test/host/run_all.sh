#!/usr/bin/env bash
# run_all.sh — every firmware host test (plain C, no device, no ESP-IDF build).
# link_build.sh compiles cJSON from ESP-IDF: set IDF_PATH (default ~/esp/esp-idf).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
for t in fluid_build.sh fluid_golden_build.sh director_build.sh ask_build.sh askview_build.sh gesture_build.sh vad_build.sh cute_build.sh creature_build.sh clip_build.sh improv_build.sh link_build.sh seal_build.sh local_voice_build.sh e2e_board_build.sh e2e_integrated_build.sh trace_build.sh update_build.sh log_upload_build.sh guard_build.sh pkg_build.sh lcd_build.sh tap_build.sh nap_build.sh nap_flow_build.sh sky_build.sh sky_flow_build.sh ask_flow_build.sh picture_flow_build.sh say_flow_build.sh weather_build.sh weather_flow_build.sh haptic_build.sh rhythm_build.sh wave_build.sh beat_build.sh waves_build.sh lab_build.sh atlas_build.sh cells_build.sh floor_build.sh; do
  echo "== $t"
  "$HERE/$t"
done
echo "== all firmware host tests passed"
