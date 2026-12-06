#!/usr/bin/env bash
# talk.sh "text" [--no-listen] [--reply <turn_id>]
set -euo pipefail
exec node "$(dirname "$0")/molty.mjs" talk "$@"
