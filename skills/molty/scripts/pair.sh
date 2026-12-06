#!/usr/bin/env bash
# pair.sh <DEVICE> <LINK_CODE|INVITE> [agent name]
set -euo pipefail
[ $# -ge 2 ] || { echo "usage: pair.sh <DEVICE> <LINK_CODE|INVITE> [agent name]" >&2; exit 2; }
exec node "$(dirname "$0")/molty.mjs" pair --device "$1" --secret "$2" --name "${3:-Molty agent}" --save-shell
