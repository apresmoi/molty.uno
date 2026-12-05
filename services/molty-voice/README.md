# molty-voice — your own voice box for Molty

Run Molty's speech on your own GPU instead of the cloud: Kyutai's
[moshi-server](https://github.com/kyutai-labs/delayed-streams-modeling) does STT and TTS,
and `molty-voice` bridges it to the Molty relay.

```
Molty ──WSS──▶ relay ◀──WSS── molty-voice ──ws://127.0.0.1──▶ moshi-server (STT :8090, TTS :8089)
                 ▲                (your GPU box: dials out,
              agents               no inbound ports, no tunnel)
```

- **Voice tiers:** silent, cloud, live (realtime), laptop, GPU: what each gives, needs and costs, its default
  voice and how to install it, in one table: [docs/VOICE-TIERS.md](../../docs/VOICE-TIERS.md).
- No GPU? The **laptop engine** (below) does the same STT and TTS on a Mac, offline, no key; the **realtime
  engine** (below) makes the box a realtime voice model with your own key: Molty's fast conversational voice.
- Molty doesn't change: it talks to the relay as before.
- The box is one more relay client. It pairs like an agent (same tap on Molty) with the
  role `voice`. Its token opens only the voice socket and is refused on every agent call.
- Speech-to-text streams while you talk, so the transcript arrives about 0.1–0.5 s after
  you stop speaking instead of after a 3–8 s batch upload.
- If the box goes offline, the relay falls back to its cloud voice (mode `auto`, the
  default). The modes are set on the agent page of Molty's console:
  - `auto`: the box when it's connected, else the cloud
  - `box`: the box only
  - `cloud`: the cloud only

Wire protocol: `docs/AGENT-LINK.md`, section "Voice box".

## Deploy

You need Docker with Compose, an NVIDIA GPU with its container toolkit, and the Molty relay's
address. On Molty's console, the **agent** page shows the device id and the current link code; the
code rotates every 15 minutes. Then, from a checkout of this repo:

```sh
cd services/molty-voice
docker compose build
docker compose run --rm --no-deps bridge pair --relay https://<your relay> --device molty-xxxxxxxxxx --link-code K7M2W9C4
docker compose up -d stt tts
docker compose run --rm --no-deps bridge check   # once STT and TTS are up; repeat until it prints ok
docker compose up -d
```

Molty shows a 4-digit code during `pair`: tap it to accept. `check` speaks a line through TTS and
hears it back through STT. The first start compiles Kyutai's server and downloads its models, so
expect 15 minutes or more; follow it with `docker compose logs -f tts`. Later starts take seconds.

Everything is kept in `./data`, including the pairing token (`config/config.json`, mode 0600).

| | |
|---|---|
| GPU memory | 9.6 GB for STT + TTS; first words add 3.9 GB (measured on an RTX 4090) |
| Disk | about 40 GB: server image 11, build caches 20, models 6 |
| Smaller GPU | lower `batch_size` in `moshi/stt.toml` (fewer simultaneous listens); not measured |
| Hugging Face | no account needed. A busy IP can get `429 Too Many Requests` on the voices: the container restarts and resumes. To avoid it, put `HUGGING_FACE_HUB_TOKEN=...` (a read token) in `.env` |

Update with `git pull && docker compose up -d --build`.

Without Docker, run your own moshi-server (STT at `ws://127.0.0.1:8090/api/asr-streaming`, TTS at
`ws://127.0.0.1:8089/api/tts_streaming`, header `kyutai-api-key: public_token`; configs in `moshi/`)
and install the bridge with Python ≥ 3.12: `uv tool install './services/molty-voice[gpu]'`.
Then use `molty-voice pair`, `check` and `run` directly; `examples/molty-voice.service` keeps it running.

## Laptop engine (no GPU, no key, macOS)

The kyutai engine's part on a Mac: Apple's on-device SpeechAnalyzer hears (offline, a small Swift helper built on the
first start, `molty_voice/ears.swift`), Kyutai's Pocket TTS speaks on the CPU (`molty_voice/laptop.py`). The relay sees
a voice box like any other: streaming partials, an end of turn, the final transcript, audio with word cues. Needs Apple
Silicon, macOS 26 and the Xcode command line tools (`swiftc`). From a clean state:

```sh
git clone https://github.com/apresmoi/molty.uno && cd molty.uno
uv tool install --force './services/molty-voice[laptop]'   # Pocket TTS (pulls PyTorch) and the word aligner
molty-voice pair --relay https://<your relay> --device molty-xxxxxxxxxx --link-code K7M2W9C4
molty-voice check --engine laptop     # the first start builds the ears and downloads the models; then "ok: STT heard TTS say ..."
molty-voice run --engine laptop
```

| setting | default | |
|---|---|---|
| `laptop_voice` | `alba` | `--laptop-voice`: a Pocket TTS catalog voice (`laptop_voices`: alba, marius, javert, jean, fantine, ...) |
| `laptop_silence_ms` | 300 | `--laptop-silence-ms`: quiet after you spoke that ends your turn (no mid-sentence hold: a longer pause ends it too) |
| `laptop_locale` | `en-US` | the ears' language |

Measured on an M5 Pro through the sim: the turn ends 480 / 618 ms (p50 / p90) after you stop, Molty's first sound
762 / 884 ms with an agent answering at once ([docs/VOICE-TIERS.md](../../docs/VOICE-TIERS.md)).

## Realtime engine (the voice front, no GPU)

A second kind of voice box: instead of Kyutai on a GPU, `molty-voice` talks to a **realtime voice
model** (speech in, speech out) with **your own key**, and becomes Molty's fast conversational voice,
the *voice front* (`docs/AGENT-LINK.md` "Voice front"). It hears you while you speak, decides when
you are done, and answers within a fraction of a second; your agent stays the brain. **One
voice:** the front is Molty's only speaker, and every line it says is composed by the box and
a fast talker that speaks for your agent. Each turn is decided first, on your words: a hum gets
"Mm-hm?", small talk or "who are you?" is answered by the talker at once, and anything else goes
through one tiny text-only request (`SELF` or `AGENT: <your words>`, checked by the box). The
talker answers SELF turns itself, as your agent, in one or two short sentences; on an AGENT turn it
reads a holding line the box built from your words ("Okay, your calendar, let me check.") while the
turn goes to your agent. An opener ("Mm,", rendered once per voice) covers the wait
(`realtime_opener`, on by default). Every turn of yours gets exactly one answer from the front, and
your agent's line is voiced only for a turn the front handed it (at once, with a short "ok, got
it"), or when no conversation is going on (your agent speaking up); any other line of your agent is
background the talker knows but never says. The talker knows whom it speaks for from the start
(the agent's paired name, from the relay), plus everything your agent sent (its last 8 lines, with
what they answered), who it is (`front {context, persona: true}`, 1500 characters) and its fresh
facts (`front {context, facts: true}`, 1500 characters), across sessions. The talker's model is
`realtime_model` (default `gpt-realtime-2.1-mini`). The text on Molty's screen follows the voice word by word: each word's cue is
found in the audio itself before that audio goes on to Molty. With `molty-voice[align]` installed
(`realtime_align: "ctc"`, the default) a small speech model on the CPU places every word of a held
line on its sound (`molty_voice/ctc.py`: forced alignment, wav2vec2-base-960h, 95 MB, Apache-2.0,
English; about 40 ms for a 2 s line, 100 ms for a 6 s one); without it, or on a line it does not
hear, the audio's envelope (`molty_voice/cues.py`: the spans between pauses, words placed by their
syllables on the dips between them). The log says which at start. The first provider is OpenAI's Realtime API.

- **Runs anywhere:** a laptop or a small server. No GPU, no Docker, no Kyutai.
- **Your key never leaves your machine:** put it in this process's environment
  (`MOLTY_REALTIME_KEY`, else `OPENAI_API_KEY`), or as `"realtime_key"` in the config file
  (mode 0600). It is only ever sent in the provider's `Authorization` header. It is never logged,
  printed, or sent to the relay. A key from the environment is never written to the file.
- **The relay holds no key:** it only routes Molty's audio to this box and back, like a Kyutai box.
- **Choose it:** `molty-voice run --engine realtime` (or `"engine": "realtime"` in the config).
- **Switch it on per device:** the owner sets `front: "on"`, see below. With the front off, the
  same box still serves Molty's speech to text and text to speech (verbatim), as a plain voice box.

From a clean state, on the machine that will run it:

```sh
git clone https://github.com/apresmoi/molty.uno && cd molty.uno
uv tool install --force './services/molty-voice[realtime]'   # word sync by forced alignment (~200 MB with its model)
molty-voice pair --relay https://<your relay> --device molty-xxxxxxxxxx --link-code K7M2W9C4
read -rs MOLTY_REALTIME_KEY && export MOLTY_REALTIME_KEY      # paste the key, Enter (not echoed, not in history)
molty-voice check --engine realtime                           # one spoken line: proves the key, the model and the voice
molty-voice run --engine realtime
```

Tap Molty when it shows the code during `pair`. Pairing this box replaces any other voice box
(one per device). Then turn the front on, with the device's current link code from the console's
agent page:

```sh
curl -sS -X POST https://<your relay>/v1/devices/molty-xxxxxxxxxx/voice \
  -H 'content-type: application/json' -H 'X-Molty-Link-Code: K7M2W9C4' -d '{"front":"on"}'
```

The answer's `front` says whether it serves now, and why not. Then shake Molty and talk.

Settings (config file or `run` flags):

| setting | default | |
|---|---|---|
| `realtime_model` | `gpt-realtime-2.1-mini` | `--realtime-model`; `gpt-realtime-2.1` is the larger one |
| `realtime_voice` | `marin` | `--realtime-voice`; the provider's voices: marin, cedar, alloy, ash, ballad, coral, echo, sage, shimmer, verse |
| `realtime_turn` | `semantic` | `--realtime-turn`: `semantic` ends your turn by meaning (`realtime_eagerness`, default `high`), `server` by silence (`realtime_silence_ms`, 500) |
| `realtime_transcribe` | `gpt-4o-mini-transcribe` | the transcript your agent gets and the front decides each turn on (a separate model on the same audio; 0.26 to 0.91 s after the turn live). The provider's guide names `gpt-transcribe` for transcripts inside a realtime session (not tried live yet) |
| `realtime_opener` | `true` | play "Mm," (rendered once per voice, kept next to the config) while the turn's line is made |
| `realtime_idle_s` | 45 | a session with nothing going on closes |
| `realtime_max_session_s` | 600 | a session closes after this long, whatever happens |
| `realtime_daily_minutes` | 30 | `--daily-minutes`: no session opens once today's minutes are used (0 = no cap); the box then stops offering the front and Molty falls back to the relay's voice |

What it costs (developers.openai.com pricing and realtime cost guide, read 2026-11-27): audio
in is 1 token per 100 ms (600 a minute), audio out 1 token per 50 ms (1,200 a minute).

| model | a minute of you talking | a minute of Molty talking | a mixed conversation minute |
|---|---|---|---|
| `gpt-realtime-2.1-mini` ($10 / $20 per 1M audio tokens in / out) | $0.006 | $0.024 | about $0.02 |
| `gpt-realtime-2.1` ($32 / $64) | $0.019 | $0.077 | about $0.06 |

The mixed minute adds a little for the conversation context each answer reads again (cached
audio is $0.30 or $0.40 per 1M). Ten minutes a day is about $0.20 a day (about $6 a month) on
mini, and about $0.60 a day ($18 a month) on the larger model. An hour a day is about $1.20 a day
($36 a month) on mini, and about $3.60 a day ($110 a month) on the larger model. These are
estimates: the provider's usage page is the bill. Every session's tokens and its estimated
price are in the bridge's log when it closes (`realtime: session closed …`), and in the relay's
activity log (`front.session`). The day's minutes are kept in `realtime-usage.json` next to the
config.

**The log file.** Every `run` also appends its log lines to `molty-voice.log` next to the config
(`~/.config/molty-voice/molty-voice.log`, mode 0600), capped at 1 MB plus one older file
(`molty-voice.log.1`). Per turn: the listen's start, who ended the turn (the model, Molty, nobody),
the provider's events that matter (speech started, committed, response created and done, errors),
each reply's first audio, the inner voice received (length, exact or not), whether it was said or
absorbed, and what Molty said. Never a key,
a token, a link code or audio (the token and key are also masked if a line ever carried one).

How it works: one provider WebSocket per conversation, kept across turns (the model remembers
the conversation). Molty's 16 kHz audio is resampled to the 24 kHz PCM the API takes, chunk by
chunk as it arrives, and the model's 24 kHz audio back to 16 kHz the same way (`molty_voice/audio.py`).
The talker's brief, with the reasons for each rule, is `molty_voice/brief.py`. The engine sits
behind a small interface (`molty_voice/front.py`), so a second engine (Kyutai STT, a small fast
model, Kyutai TTS) can plug in without touching the relay.

### Without a key: fake and replay

- **Fake** (`molty-voice run --fake`, or `molty-fast --fake`): the box runs as usual against your relay and your
  real Molty, but its provider is a stand-in on this machine. No key is read, nothing is billed. Each turn you speak
  at Molty is taken as the script's next turn (`--script PATH`, default `molty_voice/talker.yaml`): a quick talker
  answer, a hand-off with a holding line, the agent's answer read aloud, in macOS speech (`--fake-voice say`) so
  you can judge the word sync on the real screen. Past the script, a short default line. The script's agent
  answers only once paired (`--fake-agent-code CODE`, tap Molty; its token in `fake-agent.json`, mode 0600).
  Its minutes, opener and fixed lines are kept apart (`fake/` next to the config). Needs `molty-voice[fake]`.
- **Drive** (`molty-fast --fake --drive`): nobody talks to Molty. The box plays the person too: each turn the relay
  opens gets the script's next line as audio (`--wav DIR` with `t1.wav`..., else macOS speech), Molty's own mic
  ignored; the script's agent opens the talk and answers: an agent paired before (`--fake-agent-dir DIR`, the molty
  skill's `DIR/env` and `DIR/token`, no tap), else `--fake-agent-code` (the box's own token is refused on agent calls). It exits when the talk ends and prints its record folder. Then, with the device's log
  (`curl 'http://<molty>/api/log?max=65536' > device-log.txt`): `molty-voice report DIR device-log.txt`. Its first
  three lines pass or fail the three symptoms (words keeping up with the voice, the agent told what the front said,
  no repeats), then each turn and each late word with the side it came from (box, relay, link, device). The per-word
  times need firmware with the `audio.cues` / `audio.text` log lines. In the sim: `molty-sim front --drive`.
- **Key check** (`molty-voice check-key`, or `molty-fast --check-key` for the Keychain's): opens a session and closes it at
  its first event, no tokens; prints ok or the provider's error (`token_invalidated: ...`), never the key. A refused key
  stops a drive at once (exit 3, the reason printed and first in the report). `molty-fast --save-key` saves a new one.
- **Record** (`run --record DIR`): every realtime session's events go to DIR, one JSONL each, with their times
  (your microphone audio only as chunk sizes, never the key).
- **Replay** (`molty-sim front --replay DIR` in `tools/sim`): a recording played back as the provider, with its
  original timing, and the sim's checks on top. A request it has no recording for fails the run.

## Haru engine (the voice front on your GPU, no key)

A third engine: the same voice front as the realtime engine (`molty_voice/realtime.py`, every rule of it), its
provider on this box instead of a paid model (`molty_voice/haru.py`). Nothing leaves the box, nothing is billed.

```
person audio ──▶ front (realtime.py)
          │ realtime events, in process
          ▼
        haru.py
          ├─ Haru-4B, full duplex (GPU)
          │    ears: when the turn ends
          │    mouth: our words, forced
          ├─ Kyutai STT (GPU): the words
          └─ Ollama model (CPU): decide,
             draft, backchannel words
```

- **Ears:** the person's turn ends by Kyutai STT, the kyutai engine's own rule (`--turn-end` 0.6, at once after a
  word that ends a sentence, else after `--turn-end-hold` 1.2 s). Haru hears them frame by frame (133 ms), held at
  PAD, and may end the turn earlier only when it agrees: the STT's last word ends a sentence, they have been quiet
  0.25 s (`haru_turn_quiet_s`) and Haru's wish to speak (1 - P(PAD)) peaked at 0.15 or more (`haru_turn_p`). A turn
  with no word at all (a hum) ends after 1.2 s of quiet (`haru_turn_hold_s`).
- **First sound:** a one-word filler ("Mm,", "Hm,", "Okay,", "Right,", "Yep,"; `brief.filler` picks it from the
  words so far, never the same twice in a row, "Yep," only before small talk) plays the instant the turn ends, from
  its clip (rendered once by forcing it through Haru), and Haru says it in its own stream too.
- **Words:** the front decides and composes as with the realtime engine. The decision model also decides and drafts
  on the words so far while the person speaks; at the end a gate takes that early result only when the final words
  add at most two words and none that turns the meaning ("but", "not", a question word). Each fired gate is checked
  in the background against the final words and logged (`haru: gate right` / `gate wrong`).
- **Mouth:** every line is forced as a sentence begins (capitalised, 2 PADs of run-in), one piece per frame, 3 PADs
  and an EOP after each sentence end inside it, then PAD until Haru has voiced it and gone quiet; audio guidance 2.0
  (`haru_guidance`). Haru never samples freely: its only choices are when to speak and which of the allowed
  backchannels to say. A person speaking over a forced line stops it within 2 frames (`haru: barge-in`).
- **Backchannels:** while the person speaks Haru may make a listener sound at a moment it picks (the card's
  `backchannel` field), from 3 words the decision model keeps choosing from a menu (`mm`, `right`, `oh no`, ...),
  never a banned one, at most one each 4 s and none in the first 1.5 s. Molty is half duplex, so for now the box sends
  it to the relay as `stt.hint {k: "backchannel", text}` (an older relay ignores it) and logs where it landed.
- **Word cues:** as the realtime engine (forced alignment on the audio, `molty-voice[align]`), every line held whole
  first (`realtime_hold_ms`, its opener's lines too: Haru makes audio at about 4x real time when nobody listens);
  between the opener and its line the stream carries quiet at the pace it plays, so Molty's speaker never runs dry.
  Frame cues were measured and not used: a line's first sound comes 0 to 8 frames after its first piece.

Fits on a 16 GB card beside Kyutai STT (2.9 GB) and nothing else of size: Haru takes 10.5 GB. The decision model then
runs on the CPU (`haru_llm_gpu` 0). From a clean state on the GPU box (Haru installed in its own venv, Kyutai STT up,
Ollama with `qwen3:1.7b`):

```sh
python3.12 -m venv venv && echo 'import site; site.addsitedir("/path/to/haru-venv/lib/python3.12/site-packages")' \
  > venv/lib/python3.12/site-packages/zz_haru.pth      # torch, haru-speech, transformers from Haru's own venv
venv/bin/pip install -e './services/molty-voice[gpu]'
venv/bin/molty-voice pair --relay https://<your relay> --device molty-xxxxxxxxxx --link-code K7M2W9C4
HF_HOME=/path/to/hf venv/bin/molty-voice run --engine haru --haru-voice /path/to/voice.wav --haru-voice-name ryan
```

| setting | default | |
|---|---|---|
| `haru_voice` | | `--haru-voice`: a mono WAV of the voice Haru copies (a few seconds) |
| `haru_voice_name` | `haru` | its name: the rendered fillers and fixed lines are kept under it |
| `haru_llm_model` | `qwen3:1.7b` | `--haru-llm-model`, on Ollama at `haru_llm_url` |
| `haru_llm_gpu` | 0 | the decision model's layers on the GPU |
| `haru_backchannel` | `mid` | the card's field: `low`, `mid`, `high` |
| `haru_turn_p`, `haru_turn_quiet_s`, `haru_turn_hold_s` | 0.15, 0.25, 1.2 | the ears, above |
| `haru_guidance` | 2.0 | Haru's audio guidance (1 to 2) |

Measured numbers: `HARU.md`. In the sim (on the GPU box): `molty-sim front --script scenarios/haru.yaml --drive
--engine haru --drive-wav DIR --box-arg=--haru-voice=voice.wav`.

## Pairing

The console names the request after `--name` (default `voice box`). The token is stored with
mode 0600 and never printed.

Pairing a new box replaces the old one: the relay keeps one voice box per device.

To unpair, use either:

- `molty-voice unpair`, or
- **unpair** on the console's Voice card.

## Run

```sh
molty-voice run                      # reconnects on its own (backoff 1 s … 60 s)
molty-voice run --default-voice expresso/ex03-ex01_calm_001_channel2_1081s.wav \
                --stt-url ws://127.0.0.1:8090/api/asr-streaming --tts-url ws://127.0.0.1:8089/api/tts_streaming
```

Flags override the config file (`--name`, `--voices a.wav,b.wav`, `--no-stt`, `--no-tts`,
`--api-key`, `--reflex`).

**First words** are optional: install [Ollama](https://ollama.com) on the box and run
`ollama pull gemma3:4b`. The compose bridge runs with `--opener`; elsewhere pass it, or set
`"opener": true` in the config (`opener_url`, `opener_model` too). It offers the relay a small model that
starts Molty's reply before the agent can speak. The bridge loads it on connect
and keeps it loaded (about 3.9 GB; about 150 ms a line). No model: a warning, and no first words. The owner
turns it on in the console; the relay's guard decides what may be said.

**Molty's reflex** (docs/AGENT-LINK.md "Reflex"): `--reflex` (or `"reflex": true` in the config)
loads a small emotion classifier — `SamLowe/roberta-base-go_emotions-onnx`, int8 ONNX, ~125 MB,
on the CPU (~35 ms a phrase with 4 threads; nothing on the GPU next to Kyutai) — and offers it
to the relay. The compose bridge has it on; a host install needs the `reflex` extra. The
model downloads from Hugging Face on the first run. Without the extras the box logs a warning
and offers no reflex. The owner picks the engine in the console (box = this classifier). Exit codes:

- `2`: not paired.
- `3`: the relay refused the token (unpaired or replaced). Run `pair` again.

Voices are paths in Kyutai's `kyutai/tts-voices` repository. The default is
`alba-mackenna/casual.wav`, the speaker of the laptop engine's `alba` (until 2026-12:
`expresso/ex03-ex01_happy_001_channel1_334s.wav`, still offered; a config file that names a voice keeps it). An agent's `voice` argument passes
through when it looks like such a path; otherwise the box uses its default (or the
default the owner picked in the console).

## How it maps to Kyutai

- **STT:** One moshi-server connection per listen. Molty's 16 kHz PCM16 chunks are
  resampled to 24 kHz float as they arrive and sent in 80 ms frames.
  - At the end of the listen the box sends a `Marker`, then silence as fast as the
    server takes it. That pushes the marker through the model's delay.
  - The words seen before the marker comes back are the transcript.
  - Every session closes its socket at once: the server has a fixed number of channels.
  - A socket that closes before the marker (e.g. "no free channels") is reported as an
    error. So is a malformed server message. The relay then falls back in `auto` mode;
    it is never an empty transcript.
  - Model: built and measured for `kyutai/stt-1b-en_fr`, which needs no leading silence.
    Kyutai's reference client sends 1 s of silence first for the 2.6B model. That is not
    done here; add it before switching to that model.
- **End of turn:** While you talk, the STT's per-step pause estimate (`Step.prs[2]`) is
  smoothed exactly as Kyutai Unmute does it. Once you said a word and it passes 0.6
  (`--turn-end`, 0 = off), the box sends `stt.turn_end` — at once when the latest word ends a
  sentence (`.` `?` `!`); mid-sentence ("…2 meters from", "it,") only once the pause has lasted
  `--turn-end-hold` seconds (default 1.2, 0 = at once; a word landing meanwhile restarts it). The relay then stops Molty's mic
  (firmware with the `listen_stop` cap) and finishes the transcript at once, with reason
  `turn_end`, instead of waiting for Molty's silence timer or the listen window. Silence
  alone never ends a turn that way. With the box serving the listen, this is THE end: the
  relay turns Molty's own silence VAD off and passes `no_speech_ms` in `stt.start` (8 s unless
  the agent set one), and when nobody spoke for that much captured audio the box sends
  `stt.turn_end` with `reason: "no_speech"` once: the relay ends the listen with an empty
  transcript. "Nobody spoke" is voice activity, not words (words lag the voice by 1–1.6 s):
  the model's `prs[2]` under 0.3 for 3 steps restarts the clock, and a loud frame in the last
  ~0.5 s postpones the verdict. `--turn-end-skip` sets how many 80 ms steps at a listen's start
  the end-of-turn rule ignores (default 12, as Unmute).
- **Turn trace and hints** (`molty_voice/trace.py`): right before each `stt.turn_end` and before
  `stt.final` the box sends `stt.trace` — the model's speech-activity spans, the pause estimate
  (downsampled), every word with its start/stop time, the end-of-turn decision (when, which rule:
  `punct` / `hold` / `unmute`, the word judged, the hold that elapsed) or the no-speech decision,
  and the final's latency; ≤ 3 KB. The relay stores it with the turn (console › activity). While
  you talk it sends `stt.hint` `pause` (a mid-sentence pause begins) and `question` (a word ends
  in `?`), at most one per 1.5 s of audio: the relay passes them to Molty, which nods / glances
  as a listener. Older relays ignore both.
- **Stream head / language anchor** (`molty_voice/kyutai.py` `stream_head`): every STT stream
  opens with Kyutai's 1 s digital-silence prefix, then an English audio prompt (`stt_prompt` in
  the config, default "Okay, so here is what I think.", spoken once by the box's own TTS in the
  default voice and checked once through the STT — a take the STT does not hear as exactly that
  line is dropped and made again later) and 0.8 s of silence, then a marker; every word before
  that marker comes back is the prompt's and is dropped. Without it stt-1b-en_fr sometimes locks
  its transcript into another script on the first words (English heard as Persian or Chinese
  spelling: about a third of the start offsets for the turns affected). `"stt_prompt": ""` turns
  the prompt off (the prefix stays). Cost: ~5 s of head audio, ~0.4 s of model time at the start
  of each listen, caught up within the first second.
- **TTS:** One connection per request (the relay groups sentences up to ~220 characters for the
  box; connecting costs ~1 ms, so there is no pool). The box sends the words, then `Eos`. The
  24 kHz float audio streams back resampled to 16 kHz PCM16, in ≤ 16 KB frames. The quiet lead
  of the first frame (≤ 70 ms before the voice) is dropped (`trim_lead`), and word timings
  (`tts.word`) are Kyutai's `start_s` less one 80 ms step and less that trim.

## Tests

```sh
cd services/molty-voice && uv run --extra test pytest -q
```

The tests cover:

- framing and resampling;
- a bridge test against a fake relay and fake STT/TTS servers;
- the error paths: no free channel, cancel, refused token;
- the realtime engine against a fake provider (`tests/test_realtime.py`): a front turn end to end,
  formats in and out, the inner voice voiced or absorbed, the queue, idle / end / daily limit,
  and the key kept out of logs, reprs and the saved config;
- fake and replay (`tests/test_fake_replay.py`): a recorded session replays to the same conversation and
  holds no key, a request with no recording fails at once, `run --fake` needs no key and keeps its files
  apart, the fake agent answers in reply to the turn, the launcher skips the Keychain for `--fake`;
- the haru engine without a GPU (`tests/test_haru.py`): the pacing layout, the hold at PAD, the ears, the gate, the
  filler choice, the backchannel cap and menu, barge-in within 2 frames, the early decision, on a fake Haru session;
- the laptop engine without a microphone or models (`tests/test_laptop.py`): the silence rule, the sentence split and
  word placement, the ears' protocol against a fake helper (a helper that dies is an error, then restarts), the mouth on
  a fake Pocket (cues once each, in order; cancel), the bridge end to end;
- forced alignment (`tests/test_ctc.py`): the words the model is given, cues in order and once, the
  envelope when it does not hear a line, fails or is too slow, a clip aligned once, and the model never
  imported with the option off. Its accuracy is measured in `tools/sim` (`molty-sim align-bench`).
