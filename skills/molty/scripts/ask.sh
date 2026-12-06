#!/usr/bin/env bash
# ask.sh "question" opt1 opt2 [... up to 5]
set -euo pipefail
exec node "$(dirname "$0")/molty.mjs" ask-shell -- "$@"
