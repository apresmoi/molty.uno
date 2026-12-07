#!/usr/bin/env bash
set -euo pipefail
speech_port=18081
talker_port=18082
adb forward --no-rebind "tcp:$speech_port" "tcp:$speech_port" >/dev/null
cleanup() {
    adb forward --remove "tcp:$speech_port"
}
trap cleanup EXIT
adb forward --no-rebind "tcp:$talker_port" "tcp:$talker_port" >/dev/null
cleanup() {
    adb forward --remove "tcp:$speech_port"
    adb forward --remove "tcp:$talker_port"
}
adb shell -t -t "cd /data/local/tmp/molty-phone || exit 1
    export LD_LIBRARY_PATH=\$PWD
    ./speech &
    speech=\$!
    trap 'kill \$speech \$talker 2>/dev/null || true' EXIT
    trap 'exit 130' INT HUP TERM
    cd /data/local/tmp/molty-talker || exit 1
    export LD_LIBRARY_PATH=\$PWD
    taskset f8 ./llama-server-kleidi -m qwen3-0.6b-s4-q8_0.gguf -t 5 -tb 5 -np 1 -c 2048 --host 127.0.0.1 --port $talker_port &
    talker=\$!
    wait \$speech"
