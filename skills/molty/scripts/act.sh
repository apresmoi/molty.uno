#!/usr/bin/env bash
# act.sh <gesture>
set -euo pipefail
exec node "$(dirname "$0")/molty.mjs" act -- "$@"
