#!/usr/bin/env bash
# progress.sh <pct|-> ["step"] | progress.sh done
set -euo pipefail
exec node "$(dirname "$0")/molty.mjs" progress -- "$@"
