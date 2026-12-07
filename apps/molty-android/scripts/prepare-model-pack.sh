#!/usr/bin/env bash
# Build the arm64 native runtime and a separate, importable model pack.
set -euo pipefail
app="$(cd "$(dirname "$0")/.." && pwd)"
: "${ANDROID_NDK_HOME:?Set ANDROID_NDK_HOME to an installed Android NDK}"
test "$#" = 3 || { echo "Usage: $0 /path/to/llama-server /path/to/qwen3-0.6b-s4-q8_0.gguf /absolute/output.zip"; exit 2; }
llama="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
gguf="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
output="$3"
[[ "$output" = /* && ! -e "$output" ]]
test -f "$llama"
test -f "$gguf"
temp="$(mktemp -d)"
trap 'rm -rf "$temp"' EXIT
cd "$temp"
version=v1.13.8
base=https://github.com/k2-fsa/sherpa-onnx
mkdir models
fetch() {
    curl -fLsS --retry 3 "$base/releases/download/$1/$2.tar.bz2" -o "$2.tar.bz2"
    tar xjf "$2.tar.bz2"
    rm "$2.tar.bz2"
}
fetch "$version" "sherpa-onnx-$version-android" &
native=$!
(
    fetch asr-models sherpa-onnx-streaming-zipformer-en-2023-06-26
    mkdir models/en
    for part in encoder decoder joiner; do
        cp sherpa-onnx-streaming-zipformer-en-2023-06-26/"$part"-*.int8.onnx "models/en/$part.onnx"
    done
    cp sherpa-onnx-streaming-zipformer-en-2023-06-26/tokens.txt models/en/
) &
en=$!
(
    fetch asr-models sherpa-onnx-streaming-zipformer-es-kroko-2025-08-06
    mv sherpa-onnx-streaming-zipformer-es-kroko-2025-08-06 models/es
) &
es=$!
(
    fetch asr-models sherpa-onnx-moonshine-base-en-quantized-2026-02-27
    mv sherpa-onnx-moonshine-base-en-quantized-2026-02-27 models/moonshine-en
) &
refiner=$!
(
    fetch asr-models sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8
    mkdir models/parakeet
    cp sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/{encoder,decoder,joiner}.int8.onnx \
        sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/tokens.txt models/parakeet/
) &
parakeet=$!
(
    fetch tts-models sherpa-onnx-pocket-tts-int8-2026-01-26
    mv sherpa-onnx-pocket-tts-int8-2026-01-26 models/pocket
    curl -fLsS --retry 3 https://huggingface.co/kyutai/tts-voices/resolve/main/vctk/p236_023.wav -o models/alba.wav
) &
pocket=$!
(
    fetch tts-models vits-piper-es_AR-daniela-high
    mv vits-piper-es_AR-daniela-high models/daniela
) &
daniela=$!
wait "$native"
libs="$app/android/app/src/main/jniLibs/arm64-v8a"
mkdir native-runtime
curl -fLsS --retry 3 "https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/$version/sherpa-onnx/c-api/c-api.h" -o c-api.h
toolchain=("$ANDROID_NDK_HOME"/toolchains/llvm/prebuilt/*/bin)
"${toolchain[0]}/aarch64-linux-android28-clang" -Wall -Wextra -Werror -O2 -Wl,-z,max-page-size=16384 -I . \
    "$app/../../services/molty-voice/android/speech.c" -L jniLibs/arm64-v8a -lsherpa-onnx-c-api -o native-runtime/libmolty_speech.so
cp jniLibs/arm64-v8a/{libonnxruntime,libsherpa-onnx-c-api}.so native-runtime/
cp "$llama" native-runtime/libmolty_llama.so
"${toolchain[0]}/llvm-strip" --strip-unneeded native-runtime/libmolty_llama.so
python3 "$app/scripts/check-native-alignment.py" native-runtime/*.so
mkdir -p "$libs"
cp native-runtime/*.so "$libs/"
for job in "$en" "$es" "$refiner" "$parakeet" "$pocket" "$daniela"; do wait "$job"; done
ln "$gguf" models/qwen3-0.6b-s4-q8_0.gguf || cp "$gguf" models/qwen3-0.6b-s4-q8_0.gguf
uv run --no-project --with py3langid==0.4.0 python "$app/scripts/export-language.py" models/language.bin
cd models
zip -q -r "$output" .
