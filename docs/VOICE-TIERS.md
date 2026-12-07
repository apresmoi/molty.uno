# Voice tiers

Molty speaks and listens through one of six tiers. The relay keeps each Molty's persona, rules and memory
(`front:persona`, `front:manners`, `front:known`), so every tier speaks for the same agent. The box tiers are one
program, `molty-voice` (`services/molty-voice`), with one engine each; it pairs with Molty like an agent and dials out
to the relay. The owner picks per Molty whether the box or the cloud speaks (`voice_mode`: `auto`, `box`, `cloud`).

| Tier | What you get | Needs | Who pays | Default voice | Change it | Install |
|---|---|---|---|---|---|---|
| 0 silent | no speech: text, moods, tap answers (`ask`) | nothing | nobody | none | | relay with `VOICE_PROVIDER=none`, no voice box |
| 1 cloud voice | speech through the relay: Whisper STT, Deepgram Aura 2 TTS (Workers AI), no voice box | your own relay deployment on Cloudflare | your Cloudflare account (Workers AI) | `luna` | `TTS_VOICE` in the relay's `wrangler.jsonc` | `skills/molty/references/self-hosting.md`, `VOICE_PROVIDER=workers-ai` |
| 2 live voice | the voice front: a realtime model hears you while you speak and answers in a fraction of a second | your OpenAI key, an always-on computer | you, per minute (about $0.02 a mixed minute on `gpt-realtime-2.1-mini`) | `marin` | `realtime_voice` (`--realtime-voice`) | `uv tool install './services/molty-voice[realtime]'`, then `molty-voice run --engine realtime` |
| 3 laptop voice | streaming STT and TTS on your Mac, offline: Apple's on-device speech to text, Kyutai's Pocket TTS on the CPU | Apple Silicon, macOS 26, Xcode command line tools (`swiftc`), about 2 GB of disk | nobody | `alba` | `laptop_voice` (`--laptop-voice`), a Pocket TTS catalog name | `uv tool install './services/molty-voice[laptop]'`, then `molty-voice run --engine laptop` |
| 4 GPU voice box | Kyutai STT and TTS on your GPU (engine `kyutai`): streaming STT, semantic end of turn; or the voice front on it (engine `haru`) | an NVIDIA GPU (9.6 GB for STT and TTS), Docker | nobody | `alba-mackenna/casual.wav` (`kyutai`); your WAV (`haru`) | `default_voice` (`--default-voice`); `haru_voice` (`--haru-voice`) | `docker compose` (`services/molty-voice/README.md`), or `uv tool install './services/molty-voice[gpu]'` |
| 5 phone voice | streaming recognition, quick lines and speech on Android | arm64 Android, USB ADB, Mac bridge | nobody | English Alba, Spanish Daniela High | automatic per turn | `services/molty-voice/README.md` |

The laptop and GPU tiers sound alike: Pocket's `alba` and Kyutai's `alba-mackenna/casual.wav` are the same speaker. The
GPU box's old default, `expresso/ex03-ex01_happy_001_channel1_334s.wav`, stays in its voice list; a box paired before
keeps the voice its config file names.

Every box tier is set up the same way:

```sh
uv tool install --force './services/molty-voice[laptop]'   # or [realtime], [gpu]
molty-voice pair --relay https://<your relay> --device molty-xxxxxxxxxx --link-code K7M2W9C4
molty-voice check --engine laptop                           # a line through its TTS, heard back through its STT
molty-voice run --engine laptop                             # or "engine" in ~/.config/molty-voice/config.json
```

The phone tier also talks to Molty directly on a shared network (Molty on the phone's hotspot, or both on home
Wi-Fi): the whole turn skips the relay, audio up and speech, text and skill commands down, so easy and skill
turns work with no internet. The relay is the fallback. See [AGENT-LINK.md](AGENT-LINK.md#direct-voice-link).

## The laptop tier

The laptop engine plays the GPU box's `kyutai` part (STT and TTS for the relay, the same messages), with no GPU and no
key. The ears are a small Swift helper (`molty_voice/ears.swift`, built once with `swiftc` on first start) around
Apple's SpeechAnalyzer; the first start also downloads Apple's speech model and Pocket TTS (about 1 GB with PyTorch).
Apple's model has no pause predictor, so a turn ends after `laptop_silence_ms` (300) of quiet once you spoke. A pause
that long inside a sentence ends the turn too: raise `laptop_silence_ms` (`--laptop-silence-ms`) if that bites. Words
on Molty's screen follow the voice: each sentence's words are placed on its audio by the forced aligner. English
only (`laptop_locale`). There is no voice front on this tier yet.

## Measured latency

| Tier | Turn end after you stop, p50 / p90 | Molty's first sound after you stop, p50 / p90 | Where |
|---|---|---|---|
| 1 cloud voice | not measured | not measured | |
| 2 live voice | transcript 0.26 to 0.91 s after the turn (live) | not measured | `services/molty-voice/README.md` |
| 3 laptop voice | 480 / 618 ms | 762 / 884 ms (the agent answering at once) | below |
| 4 GPU voice box, `kyutai` | 896 / 1056 ms (47 turns replayed offline) | not measured on its own | |
| 4 GPU voice box, `haru` | | 1066 / 1134 ms | |
| 5 phone voice, English cached | 417 / 469 ms | 672 / 731 ms | `services/molty-voice/README.md` |
| 5 phone voice, English dynamic | 419 / 451 ms | 905 / 1,069 ms | `services/molty-voice/README.md` |
| 5 phone voice, Spanish cached | 340 / 516 ms | 738 / 932 ms | `services/molty-voice/README.md` |
| 5 phone voice, Spanish dynamic | 339 / 526 ms | 1,102 / 1,257 ms | `services/molty-voice/README.md` |

Laptop tier, 2026-12-05: an M5 Pro under load (load average 10 to 13), `molty-sim run scenarios/laptop.yaml --engine
laptop --filler-ms 0 --reps 3` (`tools/sim`): a local relay, the sim device, 8 turns recorded live, 3 times.

- The 300 ms silence rule ends turns 480 ms after the voice: Molty sends its audio in 300 ms frames, and the quiet is
  counted from the last loud frame of the word's tail.
- The transcript is ready 31 / 51 ms after the listen ends; 9 word errors in 123 (7.3%), all "Molty" heard as "Malty"
  and "today" as "to day". A hum ends as nobody spoke (the relay's rule).
- Pocket's first audio reaches the device 82 / 194 ms after the request (24 ms on an idle machine); no speaker
  underrun; about one word a line shows a little late (its sentence's cues come after its first sound).
- The pilot's estimate of about 330 ms to first sound assumed a pre-rendered cue played the instant the turn ends; this
  tier has no cue of its own, so its first sound is the agent's line.
- Pauses of 0.5 and 0.8 s inside a sentence were cut (4 of 4, macOS `say` clips): the cost of a silence rule.

Initial phone run, 2026-12-07: Galaxy S23 Ultra over USB ADB, with a Mac bridge, local relay and simulated Molty.
`molty-sim run scenarios/phone.yaml --engine phone --agent phone --filler-ms 0 --reps 3` (`tools/sim`) replayed
three synthetic turns in each language, three times. All 18 replies came from the phone talker.

- English had 12 word errors in 54 reference words (22.2%). Spanish had 12 in 33 (36.4%).
- First sound in the table is the first voiced reply. The simulated device's acknowledgement chirp came at
  521 / 542 ms in English and 701 / 722 ms in Spanish (p50 / p90).
- All turns ended as expected and the simulator recorded zero speaker underruns.

The cached phone rows use eight English and 12 Spanish synthetic clips and pre-rendered holding
lines. The latest dynamic rows use the same local simulator with eight English and 20 Spanish
inputs, including eight human recordings. The bridge synthesizes the scripted facts when the
transcript arrives. English WER is 6.5% (3/46). Spanish WER with language-specific normalization
is 12.5% (14/112), including 3.8% (2/52) on human clips. Parakeet outperformed both quantized
Whisper.cpp models in the matched final-pass replay.

For dynamic Spanish, chunking reduced first PCM p90 at the relay from 673 to 408 ms and first
voice p90 from 1,449 to 1,257 ms. The Spanish fact request itself arrived at 927 ms p90. English
first voice p90 was 984 ms in the whole-reply control and 1,069 ms with Alba's voice embedding
cache enabled. Both dynamic arms completed all 28 turns with zero speaker underruns.
