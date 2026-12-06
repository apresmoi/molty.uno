#!/usr/bin/env bash
# talk.sh "text" [--no-listen] [--reply <turn_id>]
set -euo pipefail
[ $# -ge 1 ] || { echo 'usage: talk.sh "text" [--no-listen] [--reply <turn_id>]' >&2; exit 2; }
say=$1
shift
exec node "$(dirname "$0")/molty.mjs" talk "$@" -- "$say"
