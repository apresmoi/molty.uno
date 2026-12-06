#!/usr/bin/env bash
# mood.sh <idle|listening|thinking|speaking|happy|sleepy|surprised> [hold_s]
set -euo pipefail
exec node "$(dirname "$0")/molty.mjs" mood -- "$@"
