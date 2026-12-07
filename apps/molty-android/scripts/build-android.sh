#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
app_dir="$PWD"
if [ -z "${JAVA_HOME:-}" ] && [ -d /opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home ]; then
    export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
fi
if [ -z "${ANDROID_HOME:-}" ] && [ -d "$HOME/Library/Android/sdk" ]; then
    export ANDROID_HOME="$HOME/Library/Android/sdk"
fi
for lib in molty_speech molty_llama onnxruntime sherpa-onnx-c-api; do
    if [ ! -s "android/app/src/main/jniLibs/arm64-v8a/lib$lib.so" ]; then
        echo "Native voice runtime missing. Run scripts/prepare-model-pack.sh first." >&2
        exit 1
    fi
done
pnpm --dir ../../device/console install --frozen-lockfile
pnpm --dir ../../device/console exec vite build --outDir "$app_dir/dist" --emptyOutDir
npx --no-install cap sync android
cd android
./gradlew assembleDebug testDebugUnitTest
