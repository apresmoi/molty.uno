#!/usr/bin/env bash
# Produce repeatable mic input with the macOS voices Samantha and Paulina.
set -euo pipefail
out="$(cd "$(dirname "$0")" && pwd)/recordings/phone"
mkdir -p "$out"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
clip() {
    say -v "$2" -r 150 -o "$tmp/$1.aiff" "$3"
    ffmpeg -loglevel error -y -i "$tmp/$1.aiff" -ar 16000 -ac 1 "$out/$1.wav"
}
clip en-hello Samantha 'Hey Molty, how is it going?'
clip en-up Samantha 'What are you up to today?'
clip en-who Samantha 'Do you know who you are?'
clip es-hello Paulina 'Hola Molty, ¿cómo andás?'
clip es-up Paulina '¿Qué estás haciendo hoy?'
clip es-who Paulina '¿Sabés quién sos?'

# The remaining turns use fixed neural TTS clips from the voice lab.
for input in "$out"/../../phone-audio/*.mp3; do
    stem="$(basename "$input" .mp3)"
    ffmpeg -loglevel error -y -i pipe:0 -ar 16000 -ac 1 "$out/$stem.wav" < "$input"
done
