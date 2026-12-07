#!/usr/bin/env bash
# Build and stage the native speech service. Run with the intended adb target selected.
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd)"
remote=/data/local/tmp/molty-phone
build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT
voice_config="${MOLTY_VOICE_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/molty-voice/config.json}"
stage_english_reference() {
    local voice cache source
    voice="$(python3 - "$voice_config" <<'PYVOICE'
import json
import re
import sys
from pathlib import Path

path = Path(sys.argv[1])
voice = json.loads(path.read_text()).get("default_voice") if path.is_file() else None
if not voice or voice == "alba":
    voice = "alba-mackenna/casual.wav"
if not re.fullmatch(r"[a-zA-Z0-9_/-]+(?:[.][a-zA-Z0-9_-]+)*[.]wav", voice):
    raise SystemExit("English phone voice must be a Kyutai WAV path")
print(voice)
PYVOICE
)"
    cache="${XDG_CACHE_HOME:-$HOME/.cache}/molty-voice/phone-reference"
    source="${MOLTY_PHONE_REFERENCE_WAV:-$cache/$voice}"
    if [[ ! -s "$source" && -z "${MOLTY_PHONE_REFERENCE_WAV:-}" ]]; then
        mkdir -p "$(dirname "$source")"
        curl -fLsS --max-time 60 "https://huggingface.co/kyutai/tts-voices/resolve/main/$voice" -o "$build/reference.wav"
        mv "$build/reference.wav" "$source"
    fi
    ffmpeg -y -nostdin -loglevel error -i "$source" -t 10 -ac 1 -ar 48000 -c:a pcm_s16le "$build/english.wav"
    adb shell mkdir -p "$remote"
    adb push "$build/english.wav" "$remote/alba.next.wav"
    adb shell mv "$remote/alba.next.wav" "$remote/alba.wav"
}
if [[ "${1:-}" == "--reference-only" ]]; then
    stage_english_reference
    exit
fi
cd "$build"
base=https://github.com/k2-fsa/sherpa-onnx
# Piper uses the bundled eSpeak phonemizer through the sherpa-onnx 1.x API.
version=v1.13.8
en=sherpa-onnx-streaming-zipformer-en-2023-06-26
es=sherpa-onnx-streaming-zipformer-es-kroko-2025-08-06
refiner=sherpa-onnx-moonshine-base-en-quantized-2026-02-27
parakeet=sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8
pocket=sherpa-onnx-pocket-tts-int8-2026-01-26
daniela=vits-piper-es_AR-daniela-high
fetch() {
    curl -fLsS "$base/releases/download/$1/$2.tar.bz2" -o "$2.tar.bz2"
    tar xf "$2.tar.bz2"
}
fetch "$version" "sherpa-onnx-$version-android"
fetch asr-models "$en"
fetch asr-models "$es"
fetch asr-models "$refiner"
fetch asr-models "$parakeet"
fetch tts-models "$pocket"
fetch tts-models "$daniela"
curl -fLsS "https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/$version/sherpa-onnx/c-api/c-api.h" -o c-api.h
"$ANDROID_NDK_HOME"/toolchains/llvm/prebuilt/*/bin/aarch64-linux-android28-clang \
    -Wall -Wextra -Werror -O2 -I . "$src/speech.c" -L jniLibs/arm64-v8a -lsherpa-onnx-c-api -o speech
adb shell mkdir -p "$remote/en" "$remote/es" "$remote/moonshine-en" "$remote/parakeet" "$remote/pocket" "$remote/daniela"
stage_english_reference
adb push speech jniLibs/arm64-v8a/{libonnxruntime,libsherpa-onnx-c-api}.so "$remote/"
for part in encoder decoder joiner; do
    adb push "$en"/"$part"-*.int8.onnx "$remote/en/$part.onnx"
done
adb push "$en/tokens.txt" "$remote/en/"
adb push "$es/." "$remote/es/"
adb push "$refiner"/{encoder_model.ort,decoder_model_merged.ort,tokens.txt} "$remote/moonshine-en/"
adb push "$parakeet"/{encoder,decoder,joiner}.int8.onnx "$parakeet/tokens.txt" "$remote/parakeet/"
adb push "$pocket/." "$remote/pocket/"
adb push "$daniela/." "$remote/daniela/"
