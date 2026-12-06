#!/usr/bin/env bash
# buzz.sh [tick|tap|double|nudge] [strength 0..100]
set -euo pipefail
exec node "$(dirname "$0")/molty.mjs" buzz -- "$@"
