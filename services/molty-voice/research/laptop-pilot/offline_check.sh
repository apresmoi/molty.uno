#!/bin/sh
# Item 1, offline and resource check for Apple's on-device recognizer (run after stt_bench.py built bin/stt_stream).
# 1) runs the recognizer with this process's network denied (sandbox-exec);
# 2) while a run is going, lists the recognition service's processes, their open network sockets, CPU and memory.
cd "$(dirname "$0")"
W=/Users/apresmoi/Documents/molty.uno/research/voice-front-live/wav2
echo "== network denied for the client process"
sandbox-exec -p '(version 1)(allow default)(deny network*)' bin/stt_stream analyzer 0 1 $W/t5.wav $W/t7.wav 2>&1 | grep -o '"text":"[^"]*"'
echo "== recognition service during a 3-run stream of all turns"
bin/stt_stream analyzer 300 3 $W/*.wav > /dev/null 2>&1 &
sleep 8
ps -axo pid,pcpu,rss,comm | grep -E "localspeechrecognition|corespeechd|stt_stream" | grep -v grep
for p in $(pgrep -f "localspeechrecognition|stt_stream"); do lsof -nP -a -i -p "$p" 2>/dev/null; done
echo "(no lines above this one listing TCP/UDP = no open network sockets)"
wait
