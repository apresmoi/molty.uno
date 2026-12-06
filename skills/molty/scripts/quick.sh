#!/usr/bin/env bash
# quick.sh <phrase id> [--reply <turn_id>]
set -euo pipefail
[ $# -ge 1 ] || { echo "usage: quick.sh <phrase id> [--reply <turn_id>]" >&2; exit 2; }
id=$1
shift
exec node "$(dirname "$0")/molty.mjs" quick "$@" -- "$id"
