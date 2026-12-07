# Molty for Android

The app opens on the animated Molty home with relay status and recent turns. Settings links to the existing device console. The app runs the voice box as an Android foreground service. The voice box receives audio from Molty over its configured relay. It uses no phone microphone or speaker and connects directly to the relay over Wi-Fi or mobile data. Molty also needs its own working relay connection, unless the two share a network (see Direct link to Molty).

## Build and install

Use an arm64 Android device running Android 9 or later. Install Node, pnpm, uv, Python 3, Java 17, Android SDK 34 and the Android NDK. Set `ANDROID_NDK_HOME` to the NDK directory. From this folder, install dependencies and build both local files.

```sh
npm ci
./scripts/prepare-model-pack.sh /path/to/arm64/llama-server /path/to/s6_r4_06_100_q8_0.gguf /absolute/path/molty-models.zip
./scripts/build-android.sh
```

Use the same arm64 llama.cpp Android executable and GGUF as the phone rig. The executable must support `/health`, `/completion`, grammar constraints and one slot. Use a self-contained executable apart from Android system libraries. Configure the Android llama.cpp build with `-DCMAKE_EXE_LINKER_FLAGS=-Wl,-z,max-page-size=16384`. The app build checks every native binary for 16 KB load segment alignment. The script compiles the shared speech worker with sherpa-onnx and packages the native executables into the debug APK. It places model weights and the VCTK p236 English reference and the Daniela Spanish reference in the separate ZIP. The APK is under `android/app/build/outputs/apk/debug/`.

Open **Settings**, import the ZIP, enter Molty's relay, device ID and link code, and choose **Pair voice box**. Tap Molty to approve. Start the voice box and leave its foreground notification running. Use a relay that supports external voice and handles language data from the box for localized fillers and ASCII display text. Set its voice mode to `auto` or `box`. Add a paired agent token in Settings to let Home check device status through the relay.

## Direct link to Molty

When Molty and the phone share a network, the app runs the whole turn with Molty directly: Molty's audio
comes straight to the app, and its lines, their text and skill commands go straight back, with no internet
needed unless the agent is. The relay is the fallback. It needs Molty's voice key:
use **Find Molty on Wi-Fi** in pairing once, then restart the voice box. The app listens on TCP
port 47811 and advertises `_molty-voice._tcp`. Details: `docs/AGENT-LINK.md` "Direct voice link".

## On-device replies

The on-device model answers simple turns, chooses bundled skills, or speaks a
short acknowledgment and delegates. Set a paired agent token in **Phone settings**
to enable these replies. For hard turns, enter the OpenAI-compatible base URL
including `/v1`, model, and API key. The endpoint must support streaming
Chat Completions. Keep the key in settings. Turn logs contain speech and timings.

## Device settings

- On the same network, open the console at `http://molty.local` or enter Molty's local IP address. This is the full device console, including Wi-Fi, relay URL, creature, pairing, agents and device settings.
- From another network, the relay supports voice-box pairing by link code, voice mode and agent management with Molty's owner key, and listing and selecting creatures with a paired agent token. Read and save the owner key while you can reach Molty's local console.
- Wi-Fi scanning or credentials, changing the device's relay URL, and other firmware-only settings need the local device console. The relay has no route for those settings.

## Turn logs

Home shows recent turns and timings. **Settings → Logs** exports JSON Lines through Android's file picker. Logs contain transcripts and relay messages. The app keeps the current log plus one previous file, each about 8 MiB. Only export logs you intend to share.

```sh
adb -s emulator-5554 logcat -s MoltyVoice
adb -s emulator-5554 shell run-as uno.molty.android cat files/voice-turns.jsonl
```

The `run-as` command works with the debug APK. Replace the emulator serial only on an authorized device.
