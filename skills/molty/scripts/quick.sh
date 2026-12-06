#!/usr/bin/env bash
# quick.sh <phrase id> [--reply <turn_id>]
set -euo pipefail
exec node "$(dirname "$0")/molty.mjs" quick "$@"
