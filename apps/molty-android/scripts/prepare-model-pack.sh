#!/usr/bin/env bash
# Build the arm64 native runtime and a separate, importable model pack.
set -euo pipefail
app="$(cd "$(dirname "$0")/.." && pwd)"
: "${ANDROID_NDK_HOME:?Set ANDROID_NDK_HOME to an installed Android NDK}"
# Router weights keep their file names (VoiceService.MODELS): s7_full_q8_0.gguf, and s6_r4_06_100_q8_0.gguf to roll back to.
test "$#" -ge 3 || { echo "Usage: $0 /path/to/llama-server /path/to/s7_full_q8_0.gguf [/path/to/s6_r4_06_100_q8_0.gguf] /absolute/output.zip"; exit 2; }
llama="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
ggufs=()
for g in "${@:2:$#-2}"; do test -f "$g"; ggufs+=("$(cd "$(dirname "$g")" && pwd)/$(basename "$g")"); done
output="${@: -1}"
[[ "$output" = /* && ! -e "$output" ]]
test -f "$llama"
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
# sherpa-onnx from source with Pocket streaming (services/molty-voice/android/pocket-stream.patch): the English
# voice sends its first audio after two frames instead of after the whole sentence.
(
    git clone -q --depth 1 --branch "$version" "$base.git" sherpa-onnx
    cd sherpa-onnx
    git apply "$app/../../services/molty-voice/android/pocket-stream.patch"
    # Idle ONNX threads sleep: spinning ones starve the rest on the three small cores the app gets out of the top app.
    git apply "$app/../../services/molty-voice/android/ort-no-spin.patch"
    # The Spanish Pocket model: a learned frame before the voice, an explicit KV cache, a few frames before its end.
    git apply "$app/../../services/molty-voice/android/pocket-es.patch"
    ort=1.28.2
    mkdir -p "build-android-arm64-v8a/$ort"
    curl -fLsS --retry 3 "https://github.com/csukuangfj/onnxruntime-libs/releases/download/v$ort/onnxruntime-android-$ort.zip" \
        -o "build-android-arm64-v8a/$ort/ort.zip"
    (cd "build-android-arm64-v8a/$ort" && unzip -q ort.zip && rm ort.zip)
    ANDROID_NDK="$ANDROID_NDK_HOME" SHERPA_ONNX_ENABLE_C_API=ON SHERPA_ONNX_ENABLE_JNI=OFF \
        SHERPA_ONNX_ENABLE_SPEAKER_DIARIZATION=OFF CMAKE_POLICY_VERSION_MINIMUM=3.5 \
        ./build-android-arm64-v8a.sh > ../sherpa-build.log 2>&1
    mkdir -p ../jniLibs/arm64-v8a
    cp build-android-arm64-v8a/install/lib/{libonnxruntime,libsherpa-onnx-c-api}.so ../jniLibs/arm64-v8a/
) &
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
(
    # Spanish Pocket (the official 6-layer model, int8 ONNX export checked against it) speaking as Lola. Lola's
    # recording sits in the gated kyutai/pocket-tts repo: accept its terms once and log in with the Hugging Face CLI.
    export_repo=https://huggingface.co/btxev3/pocket-tts-onnx/resolve/042402264d4543bf193bf3f1c6320679fc354674/spanish
    mkdir -p models/pocket-es pocket-es
    get() { curl -fLsS --retry 3 "$export_repo/$1" -o "$2"; }
    get flow_lm_flow_int8.onnx models/pocket-es/lm_flow.int8.onnx
    get flow_lm_main_int8.onnx models/pocket-es/lm_main.int8.onnx
    get mimi_encoder_int8.onnx models/pocket-es/encoder.onnx
    get mimi_decoder_int8.onnx models/pocket-es/decoder.int8.onnx
    get text_conditioner_int8.onnx models/pocket-es/text_conditioner.onnx
    get tokenizer.model pocket-es/tokenizer.model
    get bos_before_voice.npy pocket-es/bos_before_voice.npy
    uv run --no-project --with numpy --with sentencepiece python - pocket-es models/pocket-es <<'PY'
import json, sys
import numpy as np, sentencepiece as spm
src, out = sys.argv[1], sys.argv[2]
np.load(f"{src}/bos_before_voice.npy").astype("<f4").reshape(-1).tofile(f"{out}/bos_before_voice.f32")
sp = spm.SentencePieceProcessor(model_file=f"{src}/tokenizer.model")
pieces = [sp.id_to_piece(i) for i in range(sp.get_piece_size())]
json.dump({p: i for i, p in enumerate(pieces)}, open(f"{out}/vocab.json", "w"), ensure_ascii=False)
json.dump({p: sp.get_score(i) for i, p in enumerate(pieces)}, open(f"{out}/token_scores.json", "w"), ensure_ascii=False)
PY
    token="${HF_TOKEN:-$(cat "${HF_HOME:-$HOME/.cache/huggingface}/token")}"
    curl -fLsS --retry 3 -H "Authorization: Bearer $token" \
        https://huggingface.co/kyutai/pocket-tts/resolve/64ab7d24c479d736a83b8cc666c4a776fca30fda/common_voice_es_19762977-enhanced-v2.mp3 \
        -o pocket-es/lola.mp3
    ffmpeg -nostdin -loglevel error -i pocket-es/lola.mp3 -ac 1 -ar 24000 -c:a pcm_s16le models/lola.wav
) &
lola=$!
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
for job in "$en" "$es" "$parakeet" "$pocket" "$daniela" "$lola"; do wait "$job"; done
for g in "${ggufs[@]}"; do ln "$g" "models/$(basename "$g")" || cp "$g" "models/$(basename "$g")"; done
uv run --no-project --with py3langid==0.4.0 python "$app/scripts/export-language.py" models/language.bin
cd models
zip -q -r "$output" .
