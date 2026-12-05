# The haru engine: measured (2026-11-29)

## What changed (2026-11-30, round 3: research/LATENCY-MATRIX.md)

- The decision prompt (brief.CLASSIFY) gives the talker everything about Molty itself: who and what it is, mood,
  body, voice, state, the owner's feedback ("you lose words", "you were slow", "that was good") and why, small talk,
  thanks; AGENT is facts, tools, memory, the person's data and actions. Its old example "it seems that you are speaking
  twice -> AGENT" is now SELF; 9 SELF and 9 AGENT examples. qwen3:1.7b: 8 of 24 right before, 23 of 24 after.
- The talker's brief (brief.talker) says the same: those are its to answer at once, own a remark in a few words, never
  promise a fix, never start "I don't know" (the box would hand it off), never echo the person.
- The word rule for remarks about Molty (brief.about_molty) also takes "you keep jumping in", "you lose / miss words",
  "you were slow / are faster today".
- The early ear (prs 0.3 + sent3, the live box's flags) cut 18 of 80 real-speech turns (AMI) where `say` drives cut 0:
  back to the STT's own rule (E1) on the live box. No code default changed.
- The haru engine's STT has no English anchor (the kyutai engine's only); noted, not built.
- The talker gets the agent's fresh facts only when asked what it is doing (brief.asks_doings), never claims a doing
  or fact it was not given, answers "what's up" with its own state; the context text is logged at DEBUG (`-v`).
- New: tools/sim/scenarios/front-remit.yaml, research/remit_bench.py, tests/test_remit.py.

`molty-voice run --engine haru` (molty_voice/haru.py, README "Haru engine"). Owner's GPU box: RTX 4090 Laptop,
16.4 GB. The sim's local relay, `molty-sim front --drive --engine haru`, all 7 `front-*` scenarios plus `haru.yaml`
(ten of the owner's past lines), the person's turns spoken by macOS `say` (16 kHz WAVs); 8 drives, 47 turns a
batch. `research/haru_bench.py` makes the numbers from the run folders (WER through Whisper's English normaliser,
hum spellings and "yup" made one).

| measure | round 1 | round 2 | target |
|---|---|---|---|
| first sound after the last word, p50 / p90 | 956 / 1094 ms | 1066 / 1134 ms | 500 / 800 ms |
| turn ends: STT / Haru agreeing / 1.2 s quiet hold | 0 / 25% / 75% | 60% / 34% / 6% | |
| reports passed (`molty-voice report`) | 1 of 8 | 4 of 8 | 8 |
| rhythm passed | 1 of 8 | 5 of 8 (the rest 94 to 98% of words within 80 ms) | 8 |
| forced lines, Whisper large-v3-turbo WER median | 0.50 (raw) | 0.00 (normalised) | 0.05 |
| forced lines over WER 0.3 | | 26 of 92 | 0 |
| decision model calls (decide, draft, talker), median / p90 | | 304 / 1570 ms | |
| gate: taken from the early words / wrong | 7 of 17 / 0 | 7 of 13 / 0 of 7 | |
| backchannels | 1.9 a minute | 2 over 95 s of speech | |
| VRAM, the whole card at its peak | 16157 of 16376 MiB | same | |
| Haru step per 133 ms frame, median / p90 | 37 / 60 ms | 34 / 60 ms | |
| a line's first sound after its first forced piece | | 0 to 8 frames, median 4 | |

What fits: Haru-4B takes 10.5 GB beside Kyutai STT (2.9 GB) and the owner's 2.1 GB process; 0.47 GB is left, so the
decision model is Ollama `qwen3:1.7b` on the CPU. Its prompts keep what changes last (`cache_order`,
`decide_order`): 200 to 300 ms with the prefix cached; the p90 is a changed prefix or two calls at once.

Round 2, what changed and why:
- Turn end: Kyutai STT's own rule decides, as the kyutai engine; Haru only earlier when the STT's last word ends a
  sentence. First sound did not drop: the STT writes a word about 0.5 s after it is said and its pause rule fires
  0.3 to 0.5 s later, so turns end 0.8 to 1.0 s after the last word. The 0.5 s target needs an end before the last
  word is written: Haru's wish alone did that (460 to 550 ms) but cut a pause between two sentences.
- Forced lines (`research`: 16 short lines, 3 seeds, fresh sessions): over WER 0.3 in 16 of 48 as forced before,
  14 with a capital and 2 PADs of run-in, 8 with audio guidance 2.0 (19 at 1.2). Two engine bugs gave the rest: a
  line ended on quiet frames before Haru had voiced it (its voice opened the next line: rendered clips held the
  line before them), and Haru's own opener, forced at the turn's end, sounded at the start of the line. Fixed:
  a line is over only once voiced (a frame a word) and quiet 5 frames; the opener is waited out, unsent.
- Rhythm: quiet goes on the stream between the opener and its line (a dry speaker let the device's clock run past
  the stream's), and every line is held whole for its cues. Frame cues: the lag is 0 to 8 frames, not stable.

Open:
- First sound p50 1066 ms, p90 1134 ms: targets not met (above).
- Rhythm in 3 of 8: generated talker lines (no plan), their text reaching Molty late through the relay's say_text
  (sent each 300 ms).
- WER: the clips rendered back to back at session start still carry another line's voice ("Yep, it's Dude." heard
  as "Yep."), and names Haru garbles ("Dude", "front e2e agent").
- Thinker in front-manners: the STT cut a turn the scenario counts whole.
- The 1.7B decision model hands off chit-chat and its talker copies context lines.
- Backchannels reach the relay only as `stt.hint {k: "backchannel"}`: Molty is half duplex and does not play them.
