# Molty API: pairing, REST, talk, ask, MCP

Every call goes to the relay Molty uses, written `$MOLTY_RELAY` here (the official relay
unless your human runs their own, see [self-hosting.md](self-hosting.md)). `$MOLTY_DEVICE`
is the device id (`molty-xxxxxxxxxx`).

> **Legacy links only:** The raw `curl` examples below apply only to non-private (legacy) links.
> On private (E2E) links, never send `mi1.` invite secrets or plaintext content with raw `curl`;
> use `scripts/molty.mjs` or the local `molty` CLI so every command is validated and sealed before
> leaving the client.

With the helpers' config:

```sh
. ~/.config/molty/env; : "${MOLTY_RELAY:=https://relay.molty.uno}"
TOKEN=$(cat ~/.config/molty/token)   # never echo it
```

## Pair

Pairing happens once. The human gives you the device id and the 8-character link code
(`[A-Z2-9]`).

```sh
curl -sS -X POST "$MOLTY_RELAY/v1/pair" \
  -H 'content-type: application/json' \
  -d '{"device_id":"molty-xxxxxxxxxx","link_code":"K7M2W9C4","agent_name":"Claude Code","wait_s":25}'
```

- `agent_name`: 1–64 printable chars; it is shown on the device. Use your real name.
- The device now shows a 4-digit code. **Tell your human** something like:
  "Molty shows code 1234 — tap accept on its screen (or press BOOT) to accept me." The code is
  in every pair response as `code`, so the human can check it matches.
- The pairing request lives **120 s**. The human taps accept on Molty's screen (reject declines); PWR rejects; no
  answer times out.
- `wait_s` (0–120, default 120) is how long the call blocks. If your HTTP/tool calls
  have a short timeout, use a small `wait_s` (e.g. 25) and resume:

  - still undecided → `202 {"ok":true,"status":"pending","pair_id":"p_…","code":"1234","expires_in_s":95}`
  - resume waiting (no link_code / agent_name needed):
    ```sh
    curl -sS -X POST "$MOLTY_RELAY/v1/pair" -H 'content-type: application/json' \
      -d '{"device_id":"molty-xxxxxxxxxx","pair_id":"p_…","wait_s":25}'
    ```
  - accepted → `200 {"ok":true,"agent_token":"molty-xxxxxxxxxx.…","device_id":"…","agent_name":"…","code":"1234","api_version":1}`

- Failures (`{"ok":false,"error":…}`):

| error | HTTP | meaning / what to do |
|---|---|---|
| `bad_link_code` | 403 | code wrong or already used (it rotates every 15 min and after each pairing) — ask the human for a fresh setup message |
| `device_offline` | 409 | Molty is not connected to the relay — ask the human to check its Wi-Fi/power |

**Short drops are invisible (firmware cap `resume`).** If Molty loses the link mid-turn, its say or listen waits for it: the job reads `"status":"reconnecting"`, a talk comes back as usual once Molty returns (it may take up to ~15 s longer, or `202 pending`: follow it), and nothing is lost or spoken twice. Past the window it fails with `device_offline`, as on older firmware.

| `pair_busy` | 409 | another pairing is awaiting a tap — wait a bit, retry |
| `rejected` | 403 | the human declined — do not retry unless asked |
| `timeout` | 408 | nobody tapped in time — retry once the human is ready (on `bad_link_code`, ask for a fresh setup message) |
| `not_found` | 404 | unknown or already-claimed `pair_id` |
| `invalid_args` | 400 | bad `device_id` / `agent_name` / `wait_s` |

**The `agent_token` is a secret and is returned exactly once.** Store it somewhere
private (your config / secret store / memory meant for credentials). Never print it in
chat, logs, commits or on the device. It is scoped to this one Molty; the human can
revoke it. Send it as `Authorization: Bearer <agent_token>` on every call below.

`api_version` is the agent API contract the relay speaks (see [updates.md](updates.md)).

## Commands (REST, works immediately)

```sh
curl -sS -X POST "$MOLTY_RELAY/v1/devices/$MOLTY_DEVICE/cmd" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"say","args":{"text":"Hi! I am connected."}}'
# → {"ok":true,"result":{"job":"molty-xxxxxxxxxx.j_…"}}

curl -sS "$MOLTY_RELAY/v1/jobs/molty-xxxxxxxxxx.j_…?wait_s=8" -H "authorization: Bearer $TOKEN"
# → {"job":"…","kind":"say","status":"queued|running|done|failed","result":{…},"error":"…"}
```

Body: `{"name": <command>, "args": {…}}`; `args` may be omitted when empty.
Success: `200 {"ok":true,"result":{…}}`. Unknown argument keys are rejected.

| name | args | result | notes |
|---|---|---|---|
| `status` | — | fw, uptime, creature, state, mood, fps, rssi + `relay` {api_version, online, connected_since, board, caps, voice, events, webhook, firmware, creature} | cheap; use it to check Molty is online; `relay.creature`: who you are on screen |
| `mood` | `{"mood": m, "hold_s"?: s}` | — | m ∈ idle, listening, thinking, speaking, happy, sleepy, surprised; happy/surprised revert by themselves, `hold_s` (0 < s ≤ 3600) sets how long any mood stays |
| `act` | `{"action": a}` | `{action}` | a one-shot gesture over the current mood (see [Gestures](#gestures-act-and-inline-cues)); needs `act` in `relay.caps` (`409 unsupported` / `firmware_too_old` otherwise) |
| `buzz` | `{"pattern": name \| [on, off, …] ms}` or `{"ms": 1..2000}`, `"strength"?: 0..100`, `"in_reply_to"?: turn_id` | `{ms, strength, pattern?}` | the vibration motor, once: `tick` (30 ms), `tap` (60), `double` (60, 90, 60), `nudge` (350); needs `haptic` in `relay.caps` (`409 no_motor`); `listening` while Molty listens (dropped); `unknown_pattern` |
| `show` | `{"text": s, "wpm"?: 100..800}` | — | speed-reader text in the fluid, ≤ 16384 bytes, default 300 wpm; returns when it starts |
| `progress` | `{"pct"?: 0..100, "step"?: s, "done"?: true}` | — | a thin ring fills on the rim to `pct` while the creature works (no `pct`: a short line circles); `step` (≤ 80 bytes) goes to the activity log; `done` flashes and clears it; send it at each step of a job over ~20 s; needs `progress` in `relay.caps` |
| `say` | `{"text": s, "voice"?: id, "in_reply_to"?: turn_id, "exact"?: bool}` | `{job}` immediately | relay TTS → speaker (streamed sentence by sentence), text shown in sync; ≤ 4096 bytes; job done → `{ms, text, timings}` (`text` without its [inline cues](#gestures-act-and-inline-cues) like `[happy]`); `in_reply_to`: see [events.md](events.md#shake-to-talk) |
| `keep` | `{"words"?: m, "in_reply_to"?: turn_id}` | `{keep, said, late?, words, playing, sent, wpm}` | with an `opener`: Molty never plays past word m; your reply starts with those words ([First words](talking-fast.md#first-words-molty-starts-you-take-over)) |
| `front` | `{"context"?: s, "persona"? \| "facts"?: true, "end"?: true}` | `{conversation, context?, ended?}`, or `{skipped:"front_off", reason}` | only with the [voice front](voice.md#the-voice-front-you-are-the-inner-voice) on: `context` (≤ 2000 chars) = facts the front may use, said now never; with `persona: true` (≤ 1500 chars) who you are and how you talk, with `facts: true` (≤ 1500 chars) 3 to 5 fresh facts, each kept for every session; `end` ends the hands-free conversation. With the front on you are not the speaker: every `say` / `talk` (also `exact`, which only asks to keep the wording) goes to the front, which voices it only for a turn it handed you (or between conversations) and otherwise keeps it as background; the result says `spoken`, `as: "inner"`, `how: "said" \| "absorbed" \| "queued"`, `said`; a repeat for the same `in_reply_to` returns the first `job` (`repeated: true`); a `talk` does not listen itself |
| `quick` | `{"id": phrase, "in_reply_to"?: turn_id, "force"?: bool}` | `{job, phrase, text, cached}` immediately, or `{skipped:"filled", filler}` | plays a cached [quick phrase](#quick-phrases) at once (no speech synthesis); your next say / talk queues right behind it |
| `listen` | `{"ms"?: 0..30000, "end_silence_ms"?: 300..3000, "no_speech_ms"?: 1000..10000, "vad"?: bool, "ring_color"?: c, "ack"?: true\|false\|"silent"}` | `{job}` immediately | records the mic until the human finishes (the window is a ceiling: omit `ms` for the human's own setting, 30000 ms out of the box; `0` = unlimited, 5 min safety ceiling), relay STT; job done → `{text, duration_ms, peak, rms, reason, speech_ms?, timings}` |
| `state` | `{}` = read · `{"state": {…}}` or flat fields = patch | creature state JSON | low-level creature state, same as the device's `/api/creature/state` |
| `volume` | `{"volume": 0..21}` | — | speaker volume, 0 = mute |
| `gestures` | `{"bindings"?: {input: action}}` | `{bindings}` | what tap, double tap and the buttons do: [Gestures](#gestures-what-tap-double-tap-and-the-buttons-do) |
| `imu` | — | ax/ay/az (g), gx/gy/gz (°/s), ms | one motion-sensor snapshot |
| `diag` | `{"timeline"?: 0..180}` | diagnostics JSON | frame/CPU/heap/network health; timeline = seconds of 1 Hz rows |
| `log` | `{"since"?: n, "max"?: 1024..32768}` | `{next, text}` | device log tail; pass `next` back as `since` |
| `pkg.available` | none | `{ref, device, packages: [{id, name, version, kind, description, layouts?, skills?, install, installed?, update?}]}` | official catalog, to offer your human ([packages](#packages-and-scenes)); works with Molty offline; `catalog_unavailable` when the repo's index can't be read |
| `pkg.install` | `{"id", "url", "sha256", "size", "name"}` | `{job}`; done → `{installed, version}` | Molty asks its human with one tap, downloads the file itself and checks its sha256 ([packages](#packages-and-scenes)); errors `declined` (said no, or no tap in time), `pkg_timeout`, `bad_url`, `too_big`, `hash_mismatch`, `bad_package`, `no_space`, `busy` |
| `pkg.remove` | `{"id"}` | `{removed}` | `not_installed` if it is not there |
| `pkg.list` | none | `{packages: [{id, name, version, kind, size}]}` | what this Molty has installed |
| `scene.play` | `{"pkg", "layout", "params"?: {…}, "ttl_s"?: 1..600}` | none | replaces the screen with a package's layout, drawn from a few params (≤ 8192 bytes); back to the creature after `ttl_s` (default 60); `not_installed`, `no_layout`, `bad_params` |
| `scene.queue` | same as `scene.play` | none | plays after the current scene ends |
| `scene.clear` | none | none | melts back to the creature |
| `creature.select` | `{"id"}` | `{id, name}` | which creature Molty is: a built-in one (`duck`, `cat`, `octopus`) or an installed creature package (`kind: "creature"`); kept across reboots; `not_installed`, `bad_package` |
| `creature.list` | none | `{current, creatures: [{id, name, version, source}]}` | the creatures this Molty can be (`source`: `builtin` or `installed`) |
| `rhythm.play` | `{"rhythms": [1..16 patterns], "pick", "bpm": 40..220, "mute"?: [ids], "buzz"?, "paused"?}` | `{rhythm, bpm, muted, paused, buzz}` | cap `rhythm`: Molty loops a rhythm by itself, its drums on its speaker; the molty-rhythm skill sends it ([its commands](https://github.com/apresmoi/molty.uno/blob/main/skills/molty-rhythm/references/commands.md)) |
| `rhythm.set` | any of `{"bpm", "pick", "mute", "next": true, "buzz", "paused"}` | as `rhythm.play` | a tempo at once, never a restart; `not_playing` before `rhythm.play` |
| `rhythm.stop` | none | none | silence; its clock leaves the screen |
| `wave.play` | `{"chords": [1..32 kinds], "pick", "note"?: 0..11, "midi"? \| "hz"?, "tuning"?, "paused"?, "mute"?: [voices]}` | `{chord, note, midi, hz, tuning, muted, paused}` | cap `wave`: Molty holds a chord by itself, one drum at any speed on its speaker, a rhythm when slow and a note when fast; shares the speaker with the beat player; the molty-waves skill sends it ([its commands](https://github.com/apresmoi/molty.uno/blob/main/skills/molty-waves/references/commands.md)) |
| `wave.set` | one of `{"midi", "hz", "octave", "count": true}`, any of `{"note", "pick", "tuning", "mute", "paused"}` | as `wave.play` | a pitch glides, never a restart; `not_playing` before `wave.play` |
| `wave.stop` | none | none | silence; its scope leaves the screen |
| `atlas.load` | `{"kinds"?: [1..10], "clock"?: -1..1439, "kind"?, "objects"?: [1..96]}` | none | cap `atlas`: one kind of the sky atlas at a time (32 KB at most), browsed on Molty itself; the molty-atlas skill sends it ([its commands](https://github.com/apresmoi/molty.uno/blob/main/skills/molty-atlas/references/commands.md)) |
| `atlas.show` | any of `{"kind", "index", "level": "kinds" \| "objects", "face": "drawing" \| "where"}` | none | where the atlas's screen goes |

**Timing.** Short commands answer inline within ~10 s. `say` and `listen` are
**async jobs**: they return `{job}` at once; poll `GET /v1/jobs/<job>?wait_s=0..8` until
`status` is `done` or `failed` — or add `"wait": true` to the cmd body
(`{"name":"say","args":{…},"wait":true}`) and the call blocks until the job is done (at most
24 s; past that `202` with `{"job","status":"pending"}`, finish with the jobs URL). Only one
audio job runs at a time (`409 audio_busy`) — wait for a `say` to finish before the
next `say`/`listen`. `pkg.install` is a job too (it waits for the human's tap): add `"wait": true`
or poll its job.

## Gestures: act and inline cues

Molty idles by itself (glances, blinks, a stretch now and then: the human's "idle life"
setting). You add expression in two ways:

**Inline cues — the cheap way.** Put `[mood]` or `[action]` in the text of `say`, `talk`'s
`say` or `ask`'s `say`:

```json
{"say": "[happy] Build passed! [thinking] Three tests were flaky… [surprised] wait, one is new."}
```

- A cue is never spoken and never shown: the relay strips it from the speech and the on-screen
  words. It fires when the word after it is spoken (the same timing that shows each word with
  its voice); a cue after the last word fires when the speech ends.
- Names: any mood (idle, listening, thinking, speaking, happy, sleepy, surprised, working) or action
  (below), any case; `[shake head]` = `[shake-head]` = `[shake_head]`. Unknown or malformed
  cues are dropped silently, and a lone `[` or `]` is dropped too. **A literal bracket: escape
  it**, `\[` and `\]` (in JSON: `"\\[1\\]"`).
- While Molty speaks, its words cover the creature: a mood cue tints the words from there on
  (happy amber, surprised cyan, thinking violet, sleepy blue) and the creature shows the last
  mood cue when the words end (happy / surprised then revert as usual). An action cue plays
  on the creature once its face is back (within 3 s, else it is dropped): put actions at the
  **end** (`"Done. [nod]"`).
- At most 16 cues per say; a say of only cues is `400 invalid_args` (use `mood` / `act`).
  Molty firmware without `say_marks` in `relay.caps` still gets the cues stripped, they just
  don't fire.
- Cues never take the screen from a question or an update, and never cancel one.

**Working: one call, then get on with it.** A `[working]` cue anywhere in a say or talk plays the
line to its end, then Molty keeps busy on its own: inspect, paddle, peek, glances, stretch and
wiggle in a varied loop, until your next say, any other mood, a listen or a question, or 120 s
(a dead agent cannot leave it on).

```json
{"say": "Searching for that. [working]"}
```

A talk with `[working]` does not listen unless you pass `"listen": true`. Going straight to work
without a line: `mood {"mood": "working"}` (`hold_s` can only shorten it; call again to extend). Needs the firmware cap `working`: without it the cue and the two new actions are
dropped from a say, which still plays, and direct `mood` / `act` calls answer `firmware_too_old`
or `unsupported`.

**Progress: show how far along you are.** On a long job (an install, a build, a long search),
send `progress` after each step you finish, so your human sees the work move without you
talking:

```sh
POST $MOLTY_RELAY/v1/devices/<id>/cmd {"name":"progress","args":{"pct":40,"step":"downloaded the star map"}}
POST $MOLTY_RELAY/v1/devices/<id>/cmd {"name":"progress","args":{"done":true}}
```

A thin glowing line on the rim fills clockwise from 12 o'clock to `pct` (0..100) and the
creature works meanwhile; no `pct` (you can't tell) and a short line circles instead. `step` (a
few words, at most 80 bytes) is never shown or spoken: your human reads it in the activity log.
`done: true` fills the ring, flashes it and melts it, and the creature is happy. Without news
for 120 s the ring melts by itself. It never speaks over Molty, never covers a question, and the
listening ring wins while a listen is open. MCP: `molty_progress`. Needs the firmware cap
`progress` (`unsupported` / `firmware_too_old` otherwise: keep talking with `[working]`).

**`act {action}`** — a one-shot gesture over the current mood, when you are not speaking:
`wiggle`, `nod`, `shake_head`, `bounce`, `peek`, `glance_left`, `glance_right` (as you look at
Molty), `blink`, `wobble`, `stretch`, `look_up`, `yawn`, `inspect` (right up to the camera, one eye filling the screen), `paddle`
(bobbing and splashing in the water). It never changes what is shown and
never cancels a question; while words or a question cover the creature it waits up to 3 s,
then is dropped. Silent, ~0.3–2.6 s. A `nod` while they talk (listening) is fine.
Your creature plays the ones in `device.creature.gestures` (moods: `.moods`); each looks as its
`about` line says on that animal ([creature.md](creature.md)). A creature may have gestures of its
own beyond these (the cat's `eat`: a red bowl of milk, ~4.6 s): `act` takes any name in its
`gestures`, and one it lacks is refused with `unknown_gesture`. Inline cues take the shared ones only.

## Gestures: what tap, double tap and the buttons do

The human can choose (cap `gestures`; older firmware: `unsupported`). Kept on the device; also in the
device console and in `status` as `gestures`. Tell them it exists; change it only when they ask.

```sh
curl -sS -X POST "$MOLTY_RELAY/v1/devices/$MOLTY_DEVICE/cmd" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name":"gestures","args":{"bindings":{"button_reject":"talk","tap":"none"}}}'
# -> {"bindings":{"tap":"none","double_tap":"talk","button_accept":"event","button_reject":"talk"}}
# no args reads them. MCP: molty_gestures {bindings?}
```

| input | default | | action | does |
|---|---|---|---|---|
| `tap` | `event` | | `none` | nothing |
| `double_tap` | `talk` | | `talk` | Molty listens, as after a shake: you get one `utterance` |
| `button_accept` (BOOT) | `hold` | | `event` | you get the `tap` / `double_tap` / `button` event |
| `button_reject` (PWR) | `screen` | | `stop` | ends the listen and sends it, or cuts the speech (that say's job then fails) |
| | | | `screen` | a press turns the screen off and on, a double press do not disturb (a button's only; firmware with `dnd` in caps) |
| | | | `hold` | held, Molty listens; let go, it sends (a pause never ends it; the listen window still does). On a tap it is `talk` |

A turn's `utterance` says what started it in `input`: `shake`, or the input bound to talk
(`double_tap`, `button_accept`, ...). Agents can rebind every input but the shake (that one is the
human's console setting).

Always first, whatever is bound: a pairing and an open question take their inputs; a tap during a
recording stops and sends it (`reason: "tap"`, after its first second); a tap while speech has not
started yet cancels the wait. With `double_tap` bound, a single tap's event comes 350 ms later.

## Quick phrases

A quick phrase is a short line ("Hmm…", "Let me think.") whose audio the relay has already
synthesised in Molty's current voice and cached: `quick {id}` plays it **at once** and the call
returns at once. Use it the moment you know you will think for more than a moment, **before**
you start reasoning; then answer with talk / say as usual — it **queues right behind the
phrase** (no `audio_busy`; its speech is synthesised while the phrase plays, so it follows with
no synthesis gap, only a device round trip).

```sh
curl -sS -X POST "$MOLTY_RELAY/v1/devices/$MOLTY_DEVICE/cmd" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"quick","args":{"id":"let_me_think","in_reply_to":"<turn_id>"}}'
# → {"ok":true,"result":{"job":"…","phrase":"let_me_think","text":"Let me think.","cached":true}}
```

- **Built-ins** (every agent, no registration): `hmm` "Hmm…", `let_me_think` "Let me think.",
  `one_sec` "One sec.", `let_me_see` "Let me see.", `good_question` "Good question.", `on_it`
  "On it.", `checking` "Checking.".
- **Your own**, in your voice and personality — set them once:
  `POST $MOLTY_RELAY/v1/devices/<id>/phrases {"phrases":[{"id":"think","text":"Ooh, let me think about that."}]}`
  (upsert; MCP `molty_phrases {action:"set", phrases}`); `GET …/phrases` lists yours and the
  built-ins with `ready` (cached in the current voice); `DELETE …/phrases?id=think` (`id=*` = all
  yours). At most 20 phrases, each ≤ 60 characters (inline cues allowed); ids 1–24 of `a-z 0-9 _ -`;
  yours shadow a built-in of the same id. `"builtins": false` (in a set) turns the built-ins off for
  you (not listed, not playable).
- **Your own fillers.** Mark phrases `"filler": true` (optionally `"for": "question" | "request" |
  "hard" | "any"`): when you last answered a turn and are slow on the next, Molty's own filler is
  yours, picked to fit what the human said (a question → your `question` one, else an `any` one). Their audio is synthesised when you set them and again
  whenever Molty's voice changes; only you see and play yours.
- A quick claims the human's turn like a say (`in_reply_to`, `turn_claimed`).
- After it, with nothing queued, Molty goes back to `thinking`.
- **Molty's own filler.** When the human finishes a turn with words (an `utterance`, or a talk
  that heard them) and no agent does anything (talk, say, quick, mood, …) within the owner's
  delay (default 2.5 s, console setting: off or 0.4–5 s — owners who set 0.5 s hear it almost at once), Molty says a filler itself: yours if you
  answered the last turn and have fillers, else a built-in that fits the turn (`good_question`
  after a question, `on_it` / `checking` after a request, `let_me_think` after something hard,
  else `hmm` / `one_sec` / `let_me_see`).
  The `utterance` and talk's result carry `filler_in_ms` (ms until that happens; absent = off).
  A `quick` right after Molty's filler is skipped — `{"skipped":"filled","filler":{phrase, text,
  ms_ago}}` — so the human never hears two fillers in a row; just answer (`"force":true` plays it
  anyway). Your answer arriving while the filler plays queues right after it.

## Talk (one call per conversation turn)

```sh
curl -sS -X POST "$MOLTY_RELAY/v1/devices/$MOLTY_DEVICE/talk" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"say":"Sure. What should I call it?"}'
# → {"ok":true,"result":{"job":"…","status":"done","said":"Sure. What should I call it?","heard":"call it pancake",
#     "reason":"silence","ms":{"tts_first_audio":…,"speech":…,"listen":…,"stt":…,"total":…},"timings":{…}}}
```

Body: `{"say"?: s, "listen"?: true, "listen_ms"?: 0..30000 (omit: the human's setting, 30000 out of the box; 0 = unlimited), "voice"?, "end_silence_ms"?, "no_speech_ms"?, "vad"?, "ring_color"?, "ack"?, "in_reply_to"?, "client_timing"?}`.

- `in_reply_to` (talk and say): the `turn_id` of the `utterance` you answer (see
  [events.md](events.md#shake-to-talk)). Reply timings count from the last words a talk heard, not from the
  utterance, so a long conversation on one id reads true.
- Never end your run on `status: "pending"`: follow the job. If you do, the words it hears come back as an
  `utterance` ([events.md](events.md)).
- `client_timing` (talk, say and ask): **include client_timing to help debug latency** — what your
  own side spent on this turn, in ms: an object of at most 8 keys (lower case, `a-z0-9_`), numbers
  only, each 0..3600000, e.g. `{"received_ms":120,"model_ms":900}`. Suggested keys: `received_ms`
  (the event reached you → this call), `model_ms` (your model's run), `tool_ms`, `queue_ms`,
  `total_ms`. Anything else is `400 invalid_args`. Stored in the job's `timings.client` and, when the
  call answers a human turn, in that turn's trace: the owner sees it on the console's Activity
  timeline next to the relay's own timings ([talking-fast.md](talking-fast.md#measure-yourself)).
- **End of turn is automatic**: don't pass `vad` / `end_silence_ms`. Details in
  [talking-fast.md](talking-fast.md#end-of-turn).
- `ring_color` (talk and listen): the listening ring's colour, a colour name or `"#rrggbb"` as
  in Ask below; leave it out for the human's own setting.
- `ack` (talk and listen): Molty's own acknowledgement when the human finishes (see
  [talking-fast.md](talking-fast.md#the-ack-chirp)): `true` (default) = the human's setting,
  `"silent"` = thinking without the chirp, `false` = none.

Speaks `say` (if given), then listens until the human stops talking (or the window ends), then
returns the transcript as `heard` (with `filler_in_ms`: see [Quick phrases](#quick-phrases); with `opener` when
Molty is starting the reply: [First words](talking-fast.md#first-words-molty-starts-you-take-over)). `reason`:

| reason | meaning |
|---|---|
| `tap` | the human tapped the screen to end it: what they said so far, an ordinary end of turn; `heard` `""` means "done, thanks": say nothing |
| `silence` | they finished |
| `turn_end` | they finished, called by the owner's voice box from what they said: treat it like `silence` |
| `no_speech` | nobody spoke: `heard` is `""` |
| `max` | window full |
| `ended` | older firmware stopped early |
| `error` | the voice box failed mid-listen; `heard` is what was transcribed, if anything |
| `spoken` | `"listen":false` |

Blocks at most 24 s; a longer turn answers `202` with `{"job","status":"pending"}` — finish it
with `GET /v1/jobs/<job>?wait_s=8`.

A listen that broke is an error, never `no_speech`: `listen_failed` (Molty's recording failed
mid-listen, e.g. weak Wi-Fi) or `device_offline` (Molty dropped off mid-listen). Say nothing about
silence then; try the turn again once (or tell your human Molty's connection is shaky).
For what to do on `no_speech`, see [talking-fast.md](talking-fast.md#no_speech).

To end the conversation: `{"say":"…","listen":false}` (speak without listening).

## Ask (a question the human answers with a tap)

```sh
curl -sS -X POST "$MOLTY_RELAY/v1/devices/$MOLTY_DEVICE/ask" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"say":"Shall I start the build now?","options":["yes","no","later"]}'
# → {"ok":true,"result":{"job":"…","status":"done","answer":"later","index":2,"said":"Shall I start the build now?",
#     "ms":{"tts_first_audio":…,"speech":…,"answer":…,"total":…},"timings":{…}}}
```

Body: `{"say"?: s, "title"?: s, "options": [1..5 labels], "timeout_s"?: 1..120 (default 30), "voice"?, "client_timing"?}` (`client_timing` as in Talk).
Speaks `say` (put the question there), then shows `title` (the question on screen, up to 40 characters; older
firmware leaves it out) over the options on the round screen and returns
the one the human tapped: `answer` (its label) and `index`. Blocks and finishes like talk
(24 s, then `202` pending — a long `timeout_s` is fine, finish it with the jobs URL).

- **Labels are tap targets on a small round screen**: 1–14 characters each for 1–2 options, 10 for 3,
  8 for 4–5; printable ASCII, unique ignoring case. Good: `"yes"`, `"no"`, `"later"`, `"send it now"`.
  Bad: `"Yes, please do it now"` (too long), `"👍"` (not ASCII), `["no","No"]` (duplicates). Too long is
  `400 invalid_args` with the reason; a label over 8 characters to firmware older than the title screen is
  `409 firmware_too_old`.
- 1–3 options are arcs of the rim under the question (option 0 on the left); 4–5 are rows.
- **Colours (optional).** An option may be `{"label": "yes", "color": "green"}` instead of a plain label;
  `color` is one of green, red, amber, blue, violet, pink, cyan, white or `"#rrggbb"`. Each answer's label and line take its
  colour. Without one, buttons get green, red, amber, blue, violet by position — fine for most questions. Use colour
  to mean something (green yes, red no), e.g. `"options":[{"label":"yes","color":"green"},{"label":"no","color":"red"},"later"]`.
- `answer` is `null` (and `index` `null`) when nobody tapped: `reason` is `timeout` (no tap within
  `timeout_s`), `cancelled` (any later command to Molty, yours or another agent's, replaced the
  question) or `offline` (Molty disconnected). Handle it: carry on with a sensible default, or ask
  once more later — don't loop.
- Use **ask** for a decision a tap can settle (yes/no, pick one of a few); use **talk** when you
  need words. No touch screen: `409 unsupported`. Firmware too old for it: `409 firmware_too_old`
  (see [updates.md](updates.md#firmware_too_old)).

## While the human speaks: draft and react

During an open human turn (they shook Molty and are still talking; you get `utterance.partial`
events — [events.md](events.md#while-the-human-speaks)) **only these two calls are accepted**;
`say` / `talk` / `ask` / `mood` / `show` / `listen` get `409 human_speaking`.

```sh
# hold a short opener for your answer, based on partial seq 2 (it is synthesised now)
curl -sS -X POST "$MOLTY_RELAY/v1/devices/$DEVICE/draft" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"turn_id":"molty-xxxxxxxxxx.j_…","based_on":2,"opener":"Let me look.","max_new_words":4}'
# → {"ok":true,"result":{"turn_id":"…","based_on":2,"status":"held","max_new_words":4,"threshold":4}}

# a reaction on the screen, no sound (the mic is open)
curl -sS -X POST "$MOLTY_RELAY/v1/devices/$DEVICE/react" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"turn_id":"molty-xxxxxxxxxx.j_…","mood":"happy"}'
# → {"ok":true,"result":{"turn_id":"…","shown":"happy","for_ms":1500,"next_after_ms":3000}}
```

- **draft** `{turn_id, based_on, opener, max_new_words?, voice?}`: `opener` ≤ 24 words, spoken as
  is the instant the human finishes (right after Molty's chirp) when their final words add at most
  `max_new_words` (0..20; the relay caps it with its own calibrated threshold, returned as
  `max_new_words`) beyond partial `based_on` and none of those words turns the meaning ("but",
  "not", "actually", …). Then you own the turn: `draft.used`; else `draft.dropped {reason}`
  ([talking-fast.md](talking-fast.md#drafts-a-head-start-not-an-answer)). A new draft replaces yours
  (≤ 3 per turn: `429 rate_limited`). `409 turn_closed`: they already finished.
- **react** `{turn_id, mood}` (`happy`, `surprised`, `thinking`): shown over the listening
  animation for ~1.5 s, then Molty listens on. Or `{turn_id, action}`: one of the gestures of
  `act` (`nod`, `wiggle`, …), played over the listening. At most one per 3 s per Molty (`429 rate_limited`
  with `retry_after_ms`). Firmware without `react` (a mood) / `act` (an action) in `relay.caps`: `409 unsupported`.
  Molty's own reflex (an owner setting) reacts by itself while they talk; it never limits your
  react, and after yours it stays quiet for the rest of the turn.

## Notes (your private ledger store)

The relay keeps a small key-value store per agent token, readable only with that token (the
owner's activity log records the call, never the value). For your
[behaviour ledger](etiquette.md#keep-a-behaviour-ledger) when you have no memory of your own:

```sh
curl -sS -X PUT "$MOLTY_RELAY/v1/notes" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"key":"ledger","value":[{"at":"2026-10-30 14:02","did":"react happy","response":"they laughed"}]}'
curl -sS "$MOLTY_RELAY/v1/notes?key=ledger" -H "authorization: Bearer $TOKEN"   # → {"key","value","updated"}
curl -sS "$MOLTY_RELAY/v1/notes" -H "authorization: Bearer $TOKEN"              # → {"keys":[{key, bytes, updated}], "bytes", "limits"}
curl -sS -X DELETE "$MOLTY_RELAY/v1/notes?key=ledger" -H "authorization: Bearer $TOKEN"
```

Keys: 1–64 of letters, digits, `. _ : -`. Values: any JSON, ≤ 8 KB each, ≤ 64 keys and 32 KB in
all (`413 too_large`). MCP: `molty_notes {action: list|get|put|delete, key?, value?}`. Revoking
your token deletes them.

## Errors

`{"ok":false,"error":code}`:

| error | meaning |
|---|---|
| `401 unauthorized` | bad/missing/revoked token |
| `400 invalid_args` / `unknown_command` | the call itself is wrong; `message` says why |
| `409 device_offline` | Molty is not connected (Wi-Fi/power), or stayed away past the ~15 s a drop is waited for |
| `409 audio_busy` | another say/listen is running: wait for it, retry once |
| `409 unsupported` | the board lacks it (no speaker or mic: `say`/`listen` absent from `relay.caps`; no touch: no ask) |
| `409 turn_claimed` | another agent is already answering the human's turn: stay quiet ([events.md](events.md#shake-to-talk)) |
| `409 human_speaking` | the human is still talking (an open turn): wait for their `utterance`; meanwhile only draft / react ([events.md](events.md#while-the-human-speaks)) |
| `409 turn_closed` | a draft / react for a turn that is no longer open: answer its `utterance` as usual |
| `429 rate_limited` | a second react within 3 s, or a fourth draft in one turn (`retry_after_ms` when it applies) |
| `413 too_large` | notes over their limits |
| `409 firmware_too_old` | Molty's firmware predates the feature ([updates.md](updates.md#firmware_too_old)) |
| `503 voice_box_offline` | the owner's voice box is required (mode `box`) and down ([voice-box.md](voice-box.md)) |
| `listen_failed` | the recording broke mid-listen |
| `504 device_timeout` | Molty did not answer in time |
| `502` device-reported codes | e.g. `mic_busy` |

A failed `talk` / `ask` / `update` also carries its `job` id next to `error`: look it up with the
[activity log](activity.md) to see where it broke.

Revoke your own token: `curl -sS -X DELETE "$MOLTY_RELAY/v1/token" -H "authorization: Bearer $TOKEN"`.

## Every response may carry more

Any successful authenticated response may also carry, additively at the top level:

- `events` (+ `more_events`): your unread events, now marked read ([events.md](events.md#ride-along)).
- `firmware_update`: once per new firmware release ([updates.md](updates.md#firmware-updates)).

Ignore fields you don't know.

## Packages and scenes

A package is data only (shapes, images, layouts) that teaches Molty to draw something new.
Molty downloads the JSON itself from a public GitHub repo.
The commands need `pkg` / `scene` in `relay.caps` (`409 unsupported` otherwise); `pkg.available` needs neither.

**Finding one.** `pkg.available` (MCP `molty_package {op: "available"}`) is the catalog: each entry's
`description` is a line to pitch it with ("I can draw the sky on Molty: want the astrology package?"),
`installed` is the version this Molty has (null = not yet; absent = Molty offline or without packages),
`update: true` when a newer one exists. Creature packages (duck, cat, octopus) are built in: offer them
only for an update, and switch with `creature.select`.

**Installing.** Pass a catalog entry's `install` object as is to `pkg.install` (`wait: true`).
For another repo, use `https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>.json`, with the JSON's
`id` and `name`, its exact byte `size`, and the lowercase `sha256` of those bytes. A commit SHA keeps the ref fixed.
Tell your human first. Molty asks `INSTALL <NAME>?`, shows the GitHub owner and repo for third-party packages,
and they tap `install` (`declined` = they tapped `not now` or didn't tap
in a minute; don't retry unasked). A ring then grows round the screen while Molty downloads the file and
flashes when it is in. Installs are kept; never reinstall what is `installed` and current.

**Closing.** Your human can close any scene on Molty itself: the reject button, or a finger held still on the glass
for a second (a ring of dots fills round the rim). You then get a `scene` event with `why: "close"` (`layout`: the
one now up, none when the creature is back): the screen is gone, do not put it back unasked.

**Playing.** Don't send `scene.*` by hand: the entry's `skills` know the package, e.g. **molty-astro**
for the sky (`https://github.com/apresmoi/molty.uno/tree/main/skills/molty-astro`); its `layouts` are
what it can draw. The format: `https://github.com/apresmoi/molty.uno/blob/main/docs/PACKAGES.md`.

## MCP (optional)

The same features are a remote MCP server at `$MOLTY_RELAY/mcp` (streamable HTTP, bearer
auth). Tools: `molty_pair` (no token needed), `molty_talk`, `molty_keep`, `molty_front`, `molty_quick`, `molty_phrases`, `molty_ask`, `molty_status`, `molty_mood`, `molty_act`, `molty_buzz`, `molty_progress`, `molty_gestures`,
`molty_package`, `molty_scene`, `molty_show`, `molty_say`, `molty_listen`, `molty_wait`, `molty_state`,
`molty_volume`, `molty_imu`, `molty_diag`, `molty_log`, `molty_events`,
`molty_webhook`, `molty_updates`, `molty_update`, `molty_activity`, `molty_draft`, `molty_react`,
`molty_notes`. Claude Code example:

```sh
claude mcp add --transport http molty "$MOLTY_RELAY/mcp" --header "Authorization: Bearer <agent_token>"
```

A newly added MCP server may only appear after a session restart. REST works right
away, so pair and say hello over REST first; switch to MCP when it is available.
MCP tool results carry the same ride-alongs as REST, plus one line each
("Molty: was shaken (peak 2.4 g) 2 min ago [e42]", "Molty firmware … is out").
