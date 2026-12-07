# Molty for Android

The app loads the existing Molty device console and runs a separate voice box as an Android foreground service. The voice box receives audio from Molty over its configured relay. It uses no phone microphone or speaker and needs no host computer after setup.

## Build and install

Use an arm64 Android device running Android 9 or later. Install Node, pnpm, uv, Java 17, Android SDK 34 and the Android NDK. Set `ANDROID_NDK_HOME` to the NDK directory. From this folder, install dependencies and build both local files.

```sh
npm ci
./scripts/prepare-model-pack.sh /path/to/arm64/llama-server /path/to/qwen3-0.6b-s4-q8_0.gguf /absolute/path/molty-models.zip
./scripts/build-android.sh
```

Use the same arm64 llama.cpp Android executable and GGUF as the phone rig. The executable must support `/health`, `/completion`, grammar constraints and one slot. Use a self-contained executable apart from Android system libraries. The script compiles the shared speech worker with sherpa-onnx and packages the native executables into the debug APK. It places model weights and Alba's reference WAV in the separate ZIP. The APK is under `android/app/build/outputs/apk/debug/`.

Open **Phone settings**, import the ZIP, enter Molty's relay, device ID and link code, and choose **Pair voice box**. Tap Molty to approve. Start the voice box and leave its foreground notification running. Use a relay that supports external voice and handles language data from the box for localized fillers and ASCII display text. Set its voice mode to `auto` or `box`.

## Device settings

- On the same network, open the console at `http://molty.local` or enter Molty's local IP address. This is the full device console, including Wi-Fi, relay URL, creature, pairing, agents and device settings.
- From another network, the relay supports voice-box pairing by link code, voice mode and agent management with Molty's owner key, and listing and selecting creatures with a paired agent token. Read and save the owner key while you can reach Molty's local console.
- Wi-Fi scanning or credentials, changing the device's relay URL, and other firmware-only settings need the local device console. The relay has no route for those settings.

## Turn logs

**Voice turns** shows recent timings and exports JSON Lines through Android's file picker. Logs contain transcripts and relay messages. The app keeps the current log plus one previous file, each about 8 MiB. Only export logs you intend to share.

```sh
adb -s emulator-5554 logcat -s MoltyVoice
adb -s emulator-5554 shell run-as uno.molty.android cat files/voice-turns.jsonl
```

The `run-as` command works with the debug APK. Replace the emulator serial only on an authorized device.
