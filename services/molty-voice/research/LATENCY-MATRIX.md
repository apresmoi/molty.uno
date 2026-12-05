# Voice box latency matrix (measured 2026-11-29/30, LeDeluge RTX 4090 Laptop)

Rig: `molty-sim front --drive --engine haru` (local relay, sim device, fake agent), the same 8 drive scenarios (47 turns,
macOS `say` WAVs), 2 repeats a cell (94 turns). Every row is the haru engine's front; Kyutai STT is always the ears'
words; the decision model is Ollama `qwen3:1.7b` on the CPU unless marked GPU. Times in ms after the WAV's end (its voice
ends 40 ms before, median). Filler = Molty's first sound; line = the real line's first sound (turn end + the line's first
audio on the box + the link); agent = an agent line's first sound after the box got it. False ends = a turn the drive had
to say again. WER: Whisper large-v3-turbo on every spoken line of 2+ words, normalised as `haru_bench.py`. Reports =
rhythm / thinker / repeats passed of the runs. Raw runs, `metrics.json`, `runs.json`, `wer.json`: LeDeluge
`/media/apresmoi/Storage2/haru-pilot/hdev/matrix/<cell>/`.

| cell | ears | mouth | D | F | filler p50/p90 | line p50/p90 | agent p50/p90 | false ends | WER med / lines >0.3 | reports | VRAM peak MiB |
|---|---|---|---|---|---|---|---|---|---|---|---|
| A1 | E1 0.6, hold 1.2 | M1 | D1 | F0 | 1461 / 3069 | 1461 / 3069 | 2001 / 2565 | 0 | 0.00 / 8 of 188 | 8 / 7 / 13 of 16 | 11761 |
| A2 | E1 | M1 | D2 | F1 | 1069 / 1216 | 1448 / 2397 | 2143 / 3892 | 0 | 0.00 / 14 of 184 | 10 / 14 / 16 | 11761 |
| A3 | E2 0.4 | M1 | D2 | F1 | 1074 / 1314 | 1448 / 2478 | 2115 / 4100 | 0 | 0.00 / 12 of 184 | 11 / 14 / 16 | 11761 |
| A4 | E2 0.3 | M1 | D2 | F1 | 1070 / 1302 | 1451 / 2436 | 2065 / 3450 | 0 | 0.00 / 16 of 184 | 9 / 14 / 16 | 11761 |
| A5 | E3 prs2 > 0.6, no hold | M1 | D2 | F2 | 669 / 796 | 1043 / 2202 | 2254 / 4476 | 1 turn of 47, both repeats (35 replays) | 0.00 / 10 of 148 | 9 / 10 / 12 of 14 | 11761 |
| A6 | E5 (E3 signal + gate) | M1 | D2 | F2 | 1069 / 1304 | 1454 / 2407 | 2159 / 3990 | 0 | 0.00 / 11 of 184 | 10 / 13 / 16 | 11761 |
| A8 | E3 | M1 | D2, GPU | F2 | 650 / 796 | 961 / 1176 | 2152 / 4475 | 1 turn of 47, both repeats (36 replays) | 0.00 / 13 of 148 | 10 / 10 / 12 of 14 | 13686 |
| B0 | E1 + Haru agreeing (today) | M2 | D2 | F1 | 1061 / 1128 | 1817 / 2357 | 1266 / 2270 | 0 | 0.00 / 32 of 184 | 12 / 14 / 16 | 16157 |
| B1 | E1 alone | M2 | D2 | F1 | 1067 / 1193 | 1868 / 2448 | 1400 / 2373 | 0 | 0.03 / 54 of 184 | 11 / 14 / 16 | 16157 |
| B4 | E4 Haru's wish alone (round one) | M2 | D2 | F1 | 1074 / 1129 | 1834 / 2378 | 1249 / 1943 | 3 replays in 2 runs | 0.00 / 49 of 187 | 15 / 13 / 16 | 16157 |
| B5 | E5 (Haru's wish + gate) | M2 | D2 | F2 | 1061 / 1126 | 1849 / 2431 | 1239 / 2821 | 0 | 0.00 / 50 of 184 | 9 / 13 / 16 | 16165 |
| M3 | relay phrase cache, `quick hmm` | | | | 32 ms command to sound (12 of 12), TTS `say` 322 ms | | | | | | |

The ears offline (the 47 turns streamed at real time to Kyutai STT, its Steps replayed under each rule; truth = Whisper
word ends): word delay (Word arrival minus the word's end) p50 756, p90 878 ms; last word after the voice's end p50 817, p90 938.
End of turn after the voice's end: E1 896 / 1056, E2 0.4 and 0.3 895 / 1014, E3 (prs2 or prs0 > 0.6, no hold) 458 / 557,
0 / 0 / 0 / 1 false ends. E6 sherpa-onnx streaming zipformer en (chunk 16, installed in 2 min, offline only, not wired into
the box): word delay p50 586, p90 726 ms; its endpoint is silence only: rule 0.3 s 966 / 1086 with 1 false end, 0.5 s
1266 / 1426. Parakeet streaming (NeMo) not tried: E6 already shows a silence endpoint loses to E3. Haru gives no words
(no word delay). Every row shares the 183 ms (p50; p90 194) from the box's first frame to Molty's sound, 110 ms of it the
chirp cut. D1/D2 and F1/F2 collapse on a half-duplex Molty: the filler can only play once the listen ends, so "filler at
the early signal" is an early turn end (E3/E5) with the filler at once.

Not run: E4 or E5 with M1 (Haru's wish needs Haru loaded); E3 with M2 (the prs signal is wired for the Kyutai mouth only);
M3 inside a drive (the front has no relay quick hook; measured relay side above).

## Assumptions checked

| assumption | verdict | the number |
|---|---|---|
| A lower pause threshold ends turns sooner (E2) | broke | filler p50 1069 at 0.6, 1074 at 0.4, 1070 at 0.3; offline 896 vs 895: the rule waits for the last word, not the pause |
| Kyutai STT writes a word about 0.5 s after it is said | broke | 756 p50 / 878 p90 |
| Turns end 0.8 to 1.0 s after the last word (E1) | held | 896 / 1056 offline, filler 1069 / 1216 |
| The STT's own pause stream can end a turn before the last word is written (E3) | held, with a cost | 458 / 557 offline, filler 669 / 796; cuts "So, for ... non-determinism" at a 0.38 s pause every time (1 of 47 turns) |
| Haru's wish alone ends turns in about 0.5 s (round one) | broke | B4 filler 1074 / 1129: the wish ended 29 turns, the 1.2 s hold 68; 3 false ends |
| The gate makes early ends safe and fast (E5) | safe held, fast broke | 0 false ends, but filler 1061 to 1069: 1 of 92 early signals settled (A6), 5 gate ends (B5); the decision lags the words by about 870 ms on the CPU |
| Deciding early (D2) speeds the line | broke | line p50 1461 (D1) vs 1448 (D2); the filler is what moved first sound, 1461 to 1069 |
| The decision model must sit on the CPU | broke for M1 | Kyutai mouth peak 13686 of 16376 MiB with qwen3:1.7b on the GPU: decide 57 vs 863 ms, talker 85 vs 951, line p90 2202 to 1176. Holds for Haru (16157) |
| Haru forced text speaks lines cleanly | broke | lines over WER 0.3: 32 to 54 of 184 (M2) vs 8 to 16 (M1) |
| Haru's mouth sounds a line sooner than streaming TTS | broke for replies, held for agent lines | reply line p50 1817 to 1868 (M2) vs 1448 (M1); agent lines 1239 to 1400 (M2) vs 2001 to 2254 (M1: the front holds an answer up to 2 s to cue it whole, Kyutai streams at real time) |
| A cached phrase is a faster filler | held, small | relay cache 32 ms vs TTS 322 ms; the box's cached opener already plays 183 ms after its frame, so M3 saves the box to relay hop only |
| A lower-lookahead STT (E6) ends turns sooner | broke | words 170 ms sooner, but its silence endpoint is 966 ms at 0.3 s |

## Pick

**A8: E3 + M1 (Kyutai TTS) + D2 + filler + decision model on the GPU, Haru off.** Filler 650 / 796, line 961 / 1176,
WER 13 of 148 lines over 0.3, VRAM 13686. It is the only row near the 500 / 800 target. Trade-off: one cut turn in 47,
deterministic at a short mid-sentence pause; it needs a guard (for example the STT rule when the words so far end on a
function word or number under 3 words), not yet measured. Agent lines are slow on M1 (2152 p50): lower
`realtime_hold_answer_ms` for the Kyutai mouth next.

**Runner-up: A2 (E1 + M1 + D2 + filler).** No false ends, WER 14 of 184, filler 1069 / 1216, line 1448 / 2397 (the CPU
decision; with the GPU decision of A8 the line should drop by about 800 ms, not measured on E1). Slower by about 400 ms to
first sound, never cuts a turn. Haru (B rows) loses on both: same first sound, slower lines, 2 to 4 times the bad lines,
and it fills the card.

Box code changes (all flags, defaults today's behaviour): `--haru-mouth haru|kyutai`, `--haru-ears stt|haru|prs|gate`,
`--haru-early-th`, `--haru-turn-p`, `--[no-]haru-early-decide`, `--haru-filler end|none`, `--haru-llm-gpu`,
`--realtime-hold-ms` (config.py, cli.py, haru.py `KyutaiSocket`, `_EarlyPrs`, `Ears` modes). M1 rows ran with
`--realtime-hold-ms 0` (streamed, cued as it comes).

## Round 2 (2026-11-30): under 650 ms, no more cuts than A2

Same rig, same 47 turns x 2, same columns. Every row: Kyutai TTS (M1, `--realtime-hold-ms 0`), D2 with qwen3:1.7b on the
GPU, the filler at the turn's end, Haru off, `--stt-flush-pad 0.48` unless marked. VRAM peak 13686 MiB in every row.
"Last word lost" = the STT's final transcript ends before the script's last word (A2: 2 of 90).

| cell | ears | filler p50/p90 | line p50/p90 | agent p50/p90 | false ends | last word lost | flush (stt.end to final) | WER med / lines >0.3 | reports |
|---|---|---|---|---|---|---|---|---|---|
| R7 **E0** release 100 ms after the WAV | explicit end, no pause rule | **348 / 390** | **733 / 821** | 2045 / 3561 | 0 | 6 of 90 | 141 / 169 | 0.00 / 13 of 187 | 11 / 13 / 16 of 16 |
| R8 E0, no flush pad (today's finish) | explicit end | 354 / 396 | 690 / 776 | 2088 / 3737 | 0 | 30 of 45 | 81 / 125 | 0.00 / 6 of 92 | 6 / 5 / 4 of 8 |
| R3 E3 prs2 > 0.3, guard sent3 | prs, else E1 | 518 / 1214 | 903 / 1582 | 2078 / 3608 | 0 | 5 of 90 | 126 / 169 | 0.00 / 12 of 184 | 10 / 14 / 16 |
| R4 = R3, chirp skipped (`--ack thinking`) | prs, else E1 | **451** / 1103 | 811 / 1500 | 2038 / 3983 | 0 | 3 of 90 | 132 / 170 | 0.00 / 16 of 184 | 8 / 14 / 16 |
| R5 = R3, answer hold 0 | prs, else E1 | 492 / 1229 | 892 / 1622 | 480 / 2875 | 0 | | 126 / 170 | 0.00 / 10 of 184 | 7 / 14 / 16 |
| R6 = R3, answer hold 300 | prs, else E1 | 560 / 1322 | 931 / 1706 | 563 / 2744 | 0 | | 126 / 173 | 0.00 / 15 of 186 | 11 / 13 / 16 |
| R1 E5 gate, prs2 > 0.3 | gate, else E1 | 618 / 1008 | 966 / 1403 | 2241 / 4547 | haru t9 in 2 of 2 (36 replays) | | 122 / 148 | 0.00 / 12 of 146 | 5 / 12 / 14 of 14 |
| R2 E5 gate, prs2 > 0.4 | gate, else E1 | 709 / 1010 | 1047 / 1415 | 2184 / 4643 | haru t9 in 2 of 2 (36 replays) | | 122 / 140 | 0.00 / 11 of 148 | 10 / 12 / 14 of 14 |

Offline curve (the 47 turns' Kyutai Steps replayed, end after the voice's end, p50 / p90, false ends against Whisper):

| prs2 threshold, no hold | 0.3 | 0.4 | 0.5 | 0.6 |
|---|---|---|---|---|
| plain E3 | 347 / 498, 1 | 447 / 501, 1 | 457 / 538, 1 | 458 / 557, 1 |
| sent3 guard (ends a sentence, or 3+ words so far) | 420 / 896, 0 | 458 / 896, 0 | 459 / 896, 0 | 498 / 896, 0 |
| function-word guard (sentence end, or 3+ words not ending on a function word or number) | 528 / 959, 0 | 578 / 959, 0 | 657 / 977, 0 | 765 / 1014, 0 |

Only 2 of the 47 turns pause inside a sentence (haru t8, t9): the guards are fitted on one cut. The sent3 p90 is the turns
it holds back to the STT rule (25 of 94 live).

E0 path checked: the release sends stt.end, the front's `listen_end` commits at once (`input_audio_buffer.commit`, haru.py
`_commit(by_box=True)`), the ears are not consulted: the log shows "turn ended by Molty" in the same millisecond as the
release, and the transcript 73 to 116 ms later. The drive emulates the release with `--drive-release-ms`.

### Assumptions checked, round 2

| assumption | verdict | the number |
|---|---|---|
| The STT's flush keeps the last word | broke | cut 100 ms after the voice, 0 of 47 kept with no pad (offline), 30 of 45 lost live (R8); round 1 A8 lost 44 of 124 (its E3 rows are worse than they look). 0.48 s of silence before the marker: 42 of 47 kept, 6 of 90 lost live, for 60 ms more flush (81 to 141 p50) |
| A lower prs threshold ends turns sooner | held, small | offline p50 458 at 0.6, 347 at 0.3; the cut stays (1 of 47 at every threshold) |
| With a 57 ms decision the gate makes a low threshold safe | broke | R1 and R2 cut haru t9 in 2 of 2 repeats; the decision settles on "So, for" before the pause ends |
| A sent3 guard removes the cut | held | 0 false ends offline and live (R3, R4); cost: p90 896 offline, 1214 live (26 of 94 turns fall back to E1) |
| The chirp cut costs about 110 ms of first sound | held | R3 to R4: filler p50 518 to 451, line 903 to 811 |
| A lower answer hold brings agent lines down | held, with rhythm cost | agent p50 2078 to 480 (hold 0), 563 (300); late or stalled words 30 (R3), 41 (hold 0), 36 (300); rhythm passed 10, 7, 11 of 16 |
| The haru front honours an explicit end at once | held | release to commit 0 to 1 ms; stt.end to final 141 / 169 with the pad |
| An explicit end is the floor | held | E0 filler 348 / 390, line 733 / 821; 100 ms of the filler is the release delay, the rest the box to speaker path (the filler waits for no words, so the flush is not on it) |

### Pick, round 2

**Single best cell: R7, E0, the explicit end** (release or tap, 100 ms after the voice): filler 348 / 390, line
733 / 821, 0 false ends, 6 of 90 last words lost (A2: 2), WER 13 of 187. Its cost: the person must press or tap; with no
press, Molty still needs an automatic ear.

**Best automatic: R4** (prs2 > 0.3, sent3 guard, chirp skipped, `--stt-flush-pad 0.48`): filler 451 p50 with 0 cuts, but
p90 1103 (the guard's fallback to E1). Adding the answer hold of 300 (R6) brings agent lines from 2.0 s to 0.56 s p50 at
no rhythm cost against R3; R4 + R6 together not run. Next: E0 and R4 at once (press when it is there, R4 when not), and
a chirp skip the relay asks for (`ack: "silent"`) only when a filler follows.

New flags this round (defaults today's): `--haru-early-guard none|sent3`, `--realtime-hold-answer-ms`,
`--stt-flush-pad` (kyutai.py `SttSession(flush_pad_s)`), `--drive-release-ms` (drive.py), sim `molty-sim front --ack`.
Box and sim tests pass (208, 107). Runs: LeDeluge `hdev/matrix/R*/`; TTS container stopped again, VRAM back to 5086 MiB.

## Round 3 (2026-11-30): real speech and the talker's remit

After a live test (box.log 19:39, the live box on the round 2 pick: prs 0.3 + sent3, Kyutai mouth, qwen3:1.7b on the
GPU): "Do you know why you are faster?" and "Yeah, it seems that you sometimes lose words, like for example, you are
detecting that I stopped speaking..." were both decided AGENT and handed off ("let me look"), the agent answered 10 s
later; the early ear cut the second at a natural pause; the STT heard "wars" for "words". Work and data: LeDeluge
`/media/apresmoi/Storage2/haru-pilot/r3/` (`bin/` the scripts, `remit-*.json`, `ear-ami.jsonl`, `rules-*.json`).

### The talker's remit (goal 1)

`tools/sim/scenarios/front-remit.yaml`: 16 lines the talker must answer (the two live lines, the second as the STT
heard it; feedback, mood, state, who, body, small talk, thanks) and 8 the agent must (weather, a message, memory, a
count, a build, a reminder, the person's laptop, a lookup). None is one of the prompt's examples (tests/test_remit.py).
`research/remit_bench.py` runs each line on its own through the real decision model (Ollama, the box's own call and
`decide_order`), with the live background (name Dude, a persona, fresh facts, the two TALKER.md cards); `classifier` is
brief.CLASSIFY alone (the haru engine's early and final decisions), `front` adds the front's word rules first
(realtime.py `_reply`). Counts are want -> got.

| model | brief | classifier: self->self / self->agent / agent->agent / agent->self | right | front route right |
|---|---|---|---|---|
| qwen3:1.7b, GPU (the live runner) | before | 0 / 16 / 8 / 0 | 8 of 24 | 8 of 24 |
| qwen3:1.7b, GPU | after | 16 / 0 / 7 / 1 | 23 of 24 | 23 of 24 |
| qwen3:4b (installed: the thinking build), CPU | before | 0 / 16 / 8 / 0 | 8 of 24 | 8 of 24 |
| qwen3:4b, CPU | after | 0 / 16 / 8 / 0 | 8 of 24 | 10 of 24 |
| qwen3:4b-instruct-2507 q4_K_M (pulled for this), CPU | before | 12 / 4 / 8 / 0 | 20 of 24 | 19 of 24 |
| qwen3:4b-instruct-2507, CPU | after | 16 / 0 / 8 / 0 | 24 of 24 | 23 of 24 |

The 1.7B's misses after: the classifier says SELF to "What did I tell you about the dentist last week?" (the front's
word rule hands it off first); the front hands off "Do you like living on my desk?" by its "my <noun>?" word rule. The
installed `qwen3:4b` is Qwen3-4B-Thinking-2507: with `think: false` it still writes its reasoning as the answer ("We are
given the context..."), so no line parses: unusable as is. A first draft of the new prompt (a long SELF list, few AGENT
examples) swung the 1.7B the other way (agent -> self 6 of 8): the examples are now balanced, 9 SELF to 9 AGENT.

Decide latency, ms p50 / p90 over the 24 calls (prefix cached): 1.7B GPU 34 to 64 / 54 to 88 (quiet box; 94 / 137
while Whisper ran on the CPU); 1.7B CPU 202 / 310; 4B thinking CPU 882 / 925; 4B instruct CPU 630 to 725 / 792 to 944
(the box at load 14 from other jobs). 4B on the GPU not measured: Ollama sizes it at 3036 MiB with num_ctx 4096
(about 3.3 GB on the card with the runner's overhead, as the 1.7B's 1623 MiB is 1922 there); the live box leaves 2690
MiB of 16376, so it does not fit beside it, and loading it would evict the live box's 1.7B. In place of the 1.7B the
card would hold about 15.1 GB (estimated). VRAM of the 1.7B: 1922 MiB.

The talker's lines for the 16 SELF lines (same runs): the 1.7B owns feedback ("Sorry for the slip.", "I'm sorry for the
slip, I was daydreaming.") but echoes 2 of 16 ("Haha, you're funny.", "Thanks, that really helps.") and names its body unasked ("I'm faster
because I'm tired", "a robot, a cat"); the 4B instruct is better on feedback ("Sorry, I jumped. I'll wait now.") but
breaks the one-sentence rule, talks about Juan in 6 of 16 ("Juan's got your back.") and names a cat twice.

**Pick: keep qwen3:1.7b on the GPU** for the decision and the talker, with the new prompts: 23 of 24 at 34 to 64 ms. The
4B instruct is right once more (24 of 24) but needs the 1.7B's place on the card and a GPU measure with the live box
stopped; its lines are not clearly better.

### The ear on real speech (goal 3)

No owner audio exists on LeDeluge: `thoughts/utterances.json` holds the 52 owner lines as text only (from box logs),
`thoughts/wav`, `hdev/wav`, `hdev/drive-wav` and `audio/` are TTS or `say` renders, the box records no capture
(`realtime_record` off). Real speech instead: 80 turns of the AMI meeting corpus (headset mics, spontaneous English,
many non-native speakers; test split as the open ASR leaderboard parquet), 2.5 to 8 s and 5+ words, a fixed random
sample; median 4.1 s, 9 words; 55 of 80 pause 0.3 s or more inside the voice (the `say` set: 15 of 47). Each streamed
at real time to the box's Kyutai STT (`bin/ear_probe3.py`, as round 1), the Steps and Words replayed under the box's
rules (`bin/ear_rules3.py`: SttSession's PausePredictor 0.6 / hold 1.2 always, plus `_EarlyPrs` with its guard).
Truth: Whisper large-v3-turbo word ends (CPU); a false end is a turn ended more than 0.15 s before the last word's end.
Times: the end after the last word's end, ms, the turns not cut.

| rule (all with E1 behind it) | p50 | p90 | false ends | ended early | never ended |
|---|---|---|---|---|---|
| today's rule: E1 0.6, hold 1.2 | 994 | 2638 | 0 of 80 | | 1 |
| prs 0.3 + sent3 (the live box now) | 397 | 635 | **18 of 80** | 78 | 1 |
| prs 0.5 + sent3 | 497 | 915 | 11 of 80 | 77 | 1 |
| prs 0.3 + sent (early only when the words so far end a sentence) | 916 | 2576 | 3 of 80 | 23 | 1 |
| prs 0.5 + sent | 956 | 2638 | 1 of 80 | 16 | 1 |
| prs 0.3, no guard (reference) | 358 | 676 | 22 of 80 | 79 | 1 |

The same script on round 2's `say` set: E1 857 / 1016, prs 0.3 + sent3 379 / 876 with 0 false ends: the `say` voices
never pause inside a sentence, real speakers do. The cuts are mid-thought, at a hesitation: "You will receive | will be
sent to you by your coaches.", "I mean, how | we actually need to do?", "In our timeline, we're within | the Friday, I
think." The sent3 guard holds nothing on real speech (three words come in the first second). "sent" holds most turns
(Kyutai's punctuated last word comes about 0.8 s after it is said, by which time E1 fires too), so it is barely faster
than E1 and still cuts at a "?" the STT put mid-thought ("Do we want separate results pains? | For each of those").

**Pick: none beats today's rule.** E1 is the only rule with 0 false ends on real speech; its p90 (2.6 s) is the 1.2 s
mid-sentence hold on hesitant speakers. The early prs signal is not safe on real speech at any threshold tried, and
the live box's prs 0.3 + sent3 cut about one turn in five. Back the live box to the STT's rule (`--haru-ears stt`, or
drop the three `--haru-ears prs --haru-early-th 0.3 --haru-early-guard sent3` flags); the explicit end (E0, round 2)
stays the only way under 650 ms without cuts.

### STT word errors (goal 4)

- No English anchor on the live box: `stt_prompt` ("Okay, so here is what I think.", kyutai.py `stream_head`) is
  spoken into the STT by the kyutai engine only; bridge.py skips it for the realtime and haru engines ("no STT anchor")
  and haru.py's `SttSession` gets no `prompt`. On the AMI set 1 of 80 turns came out Swedish ("Absolut. Och sen blir
  det hussar oss väl i often." for "Absolutely, f for somebody who very often"), the lock the anchor was made for.
- No vocabulary hint: moshi-server's `BatchedAsr` takes Audio and Marker only (stt.toml: no hot words, no text
  prompt); it samples at `temperature = 0.25`.
- Cheap ways to bias "words" over "wars", none built: give the haru engine's SttSession the same audio anchor (its
  head is already paid by the kyutai engine), with an anchor line in the owner's own words ("...so you lose words when
  I pause"), Kyutai's prompting recipe steering the context; or `temperature = 0` in stt.toml (greedy; one line, needs a
  WER check). The decision model already reads "lose wars" right (SELF).

### Grounding (round 3, later the same night)

Live 20:22: "What's up, Molty? Can you speak correctly or are you going to call your agent immediately?" was SELF, and
the talker said "I'm doing fine. I'm looking up open positions." (its drafts: "Got a new job?", the persona recited).
Fix: the talker gets the agent's fresh facts only on a turn that asks what it is doing (`brief.asks_doings`, realtime.py
`_instructions(facts=...)`), and its brief says: never claim an activity or fact not written there or in their words;
"what's up" is its own state; the persona is tone only; facts are the agent's, maybe days old, never its own doing.
The box logs the context text it receives at DEBUG (`-v`), lengths at INFO as before. `remit_bench.py --talk` now
flags, per talker line, content words in neither the person's words nor the background, and lines that take a word
only the facts hold (bench facts written as the live ones: "What you are doing: looking up open positions...").
26 lines (the live turn and its start added), 18 SELF.

| model | brief | ungrounded words (lines) | facts told as its own | decision right |
|---|---|---|---|---|
| qwen3:1.7b GPU | round 3 | 11 (9 of 18) | 0 | 24 of 26 |
| qwen3:1.7b GPU | prompt rules only | 18 (12 of 18) | 1 ("I'm also looking up open positions...") | 24 of 26 |
| qwen3:1.7b GPU | rules + facts only on doings turns | 16 (11 of 18) | 0 | 24 of 26 |
| qwen3:4b-instruct-2507 CPU | round 3 | 29 (16 of 18) | 0 | 26 of 26 |
| qwen3:4b-instruct-2507 CPU | rules + facts only on doings turns | 25 (15 of 18) | 0 | 26 of 26 |

The bench did not reproduce the live leak with the round 3 brief (the live facts' text is not logged; now it is, at
DEBUG); the prompt rules alone made the 1.7B leak once, so the facts are kept out structurally. The word check is
noisy (most flags are plain words: "clearly", "learning", "ready", "full"); read the lines in `r3/ground-*.json`.

4B on the live box (the owner swaps it at a restart): in live/run.sh `--haru-llm-model qwen3:1.7b` becomes
`--haru-llm-model qwen3:4b-instruct-2507-q4_K_M` (keep `--haru-llm-gpu 99`); before the restart unload the 1.7B
(`curl -s localhost:11434/api/generate -d '{"model":"qwen3:1.7b","keep_alive":0}'`). Expected VRAM: 13686 - 1922 + about
3340 = about 15.1 GB of 16.4 (1.3 GB free).

## Round 4 (2026-12-01): prefill brain

`--haru-brain prefill` (config `haru_brain`, default `prompt`: today's behaviour) makes the haru engine send the
fine-tuned prefill model's own format (`molty_voice/prefill.py`, the format of research/prefill/README.md; `fmt.py`
now imports it from there, SYSTEM byte-identical to the registered models'). It replaces only the decision and talker
calls; early decide, filler, gate and hold are unchanged.

- Turn: one call gives the decision (line 1, read by `brief.decision` as before) and the line (line 2, kept for the
  talker: no second call). A broken decision is AGENT. A turn the front's word rules give the talker but the model routes
  elsewhere gets the model's own line after "SELF" (an assistant prefix, the cached prompt continued); no line at all
  falls back to today's talker prompt.
- Line: cues not in Molty's 12 dropped, one a sentence (a cue after a full stop stays with its sentence), cut at a
  sentence to 2 sentences and 25 words (a longer first sentence at the word).
- Pause: at the backchannel refresh (as BC_PROMPT today), "-" or "BC: <sound>"; a sound longer than 2 words, not
  plain letters, or banned by a standing rule is silence. It only sets the word Haru may say; the moment, the cap and the
  half-duplex path (`stt.hint` only, nothing plays over the person) are unchanged.
- The agent's fresh facts go in FACTS only on a turn that asks what it is doing (round 3's rule; training always had
  them).
- Cues reach no device yet: the relay passes say marks for agent says only (room.ts, `!ready.front`); the box logs a
  line's cues with their word index and strips them before the TTS.

### Routing bench (front-remit.yaml, each line alone, the live background and r3/cards.txt, CPU num_gpu 0)

`research/remit_bench.py --brain prefill` calls `prefill.ask` / `prefill.head`, the box's own path. 24 = round 3's
lines (`--skip 2`), 26 = with the live turn and its start.

| brain, model | classifier right 24 / 26 | front route right 24 / 26 | a call p50 / p90 | SELF turn, decision + line p50 / max | lines with a cue | ungrounded words (lines of 18) |
|---|---|---|---|---|---|---|
| prompt, qwen3:4b-instruct-2507 (the live model) | 24 / 26 | 23 / 25 | 706 / 844 ms | 1522 / 9186 ms | 0 | 25 (15) |
| prefill, molty-prefill:4b | 24 / 26 | 23 / 25 | 896 / 1164 ms | 790 / 1255 ms | 7 (all [happy]) | 13 (11) |

The one front miss in both is the word rule ("Do you like living on my desk?", `my <noun>?`), not the model. Prefill
lines are short and in character ("Sorry, I jumped in too early there.", "Not tired, just listening."); they say "Juan"
often (the persona names him) and never the facts as their own.

### Sim drive (haru.yaml, 10 turns, the live box's flags, the decision model on the CPU)

| run | brain, model | turns done | rhythm / thinker / repeats | routes right of 8 | line first audio after the turn end p50 / p90 | early calls p50 / p90 (n) | final decision p50 | pauses: sound / silence |
|---|---|---|---|---|---|---|---|---|
| pr17 | prompt, qwen3:1.7b | 10 of 10 | 99% FAIL / PASS / PASS | 6 | 892 / 3864 ms | 836 / 3356 (17) | 414 ms | (BC_PROMPT, not logged) |
| pf17 | prefill, molty-prefill:1.7b, fallback today's talker | 10 of 10 | PASS / PASS / PASS | 7 | 550 / 4279 ms | 473 / 811 (31) | 380 ms | 1 / 8 |
| pf17b | prefill, molty-prefill:1.7b, "SELF" continuation | 10 of 10 | 99% FAIL / PASS / PASS | 7 | 557 / 1193 ms | 465 / 793 (31) | 431 ms | 1 / 9 |

- Routes: today's 1.7B answered two agent turns itself with made-up facts ("Black Forest is a company, Prime Intelx is
  a tech firm"); the prefill 1.7B handed every agent turn off and its answer was voiced, and missed "Okay, let's see if
  now you're working better" (AGENT).
- The p90 was the talker fallback: in pf17 today's talker prompt on the prefill model, cold, took 3532 ms and echoed the
  question ("What skills do I have access to?"); the "SELF" continuation took 720 ms (pf17b). Turn 6's first sound at
  3183 ms is the front's skills rule (a skills reply is held whole and checked against the cards), the same in any brain.
- Rhythm misses are 1 word in 119 and 136 (worst +150 / +83 ms), in both brains.
- The gate never fired (0 of 4 decisions exactly the early words): the prs ear ends turns before the last words come.
- The sound at a pause: "mhm" after a list of names, silence at "So," and "Okay,". With the Kyutai mouth Haru is off,
  so no sound plays at all.
- GPU untouched: 11761 MiB before, during and after (the 1.7B, 4B and the bench copy all with num_gpu 0, unloaded after).

Runs: LeDeluge `/media/apresmoi/Storage2/haru-pilot/prefill/r4/` (`remit-*.json|log`, `runs-pf17*/`, `runs-pr17/`,
`drive.sh`). Commands:

```
cd voicebox-dev/services/molty-voice
../../venv/bin/python research/remit_bench.py ../../tools/sim/scenarios/front-remit.yaml --model molty-prefill:4b --gpu 0 \
  --url http://127.0.0.1:11434 --brain prefill --cards $B/r3/cards.txt --talk --json $B/prefill/r4/remit-after-pf4b.json
$B/prefill/r4/drive.sh haru prefill molty-prefill:1.7b pf17b      # the live flags + --haru-brain --haru-llm-model --haru-llm-gpu 0
```

### The live box (the owner restarts it)

In live/run.sh replace `--haru-llm-model qwen3:4b-instruct-2507-q4_K_M` with
`--haru-brain prefill --haru-llm-model molty-prefill:4b` (keep `--haru-llm-gpu 99` and every other flag). Before the
restart unload the old model (`curl -s localhost:11434/api/generate -d '{"model":"qwen3:4b-instruct-2507-q4_K_M","keep_alive":0}'`).
Same architecture and quantisation (Q4_K_M, 2.5 GB), so about the same VRAM as today. Not yet measured: the prefill 4B
on the GPU and in a drive (the 1.7B was the drive's model); rolling back is the old two flags.


## Round 5: staged wait and gestures (2026-12-01)

Staged wait (`--stall staged`, `molty_voice/stall.py`, off by default) fills long agent waits on a time-aware schedule
from the end of the person's turn: holding line at once, move 1 at 4.0 s, move 2 at 8.5 s (drawn from the prefill brain
with `molty.stall` and rotated across `reflect`, `ask`, `remark`, `aside`, never repeating a kind or inventing facts),
one honest line at 13.0 s (`Still waiting on the agent.` or `The agent's still on it.` after a progress ack), then quiet
until the agent answers. Pending moves cancel immediately when the agent's answer lands; an answer to a stall `ask`
rides to the agent as context (`front.adds_to`), never a second independent turn.

Talker gestures (`tts.marks`): `haru.py` emits `molty.marks` on generated talker lines and `realtime.py` forwards
validated `[word, name]` cues (at most one per sentence, unknown tokens dropped, spoken text free of brackets) on the
front's own lines (`front.reply` and `front.say`). The relay (`voice/remote.ts`, `core/front.ts`, `core/room.ts`)
forwards them on `cmd say` when the device has `say_marks` and `say_cues`, filtering `working` actions when the device
lacks the `working` cap.

### Sim drives: fake agent delayed 2, 6, 12 and 20 s (`molty-sim front --agent-ms ...`, `--stall off` vs `--stall staged --no-stall-ask`)

| agent delay | today (`off`) max silence | today stall lines | staged max silence | staged stall lines | moves spoken (staged) | answer whole and once |
|---|---|---|---|---|---|---|
| 2 s | 1.04 s | 0 | 1.02 s | 0 | hold only | yes / yes |
| 6 s | 3.79 s | 0 | 1.69 s | 1 | hold, reflect (6.0 s) | yes / yes |
| 12 s | 8.39 s | 1 | 1.69 s | 2 | hold, reflect (6.0 s), remark (9.4 s) | yes / yes |
| 20 s | 8.39 s | 1 | 5.80 s | 3 | hold, reflect (6.0 s), remark (9.4 s), honest (14.6 s), then quiet | yes / yes |

### Verification

- Box tests (`services/molty-voice`): 233 passed (including 5 new in `tests/test_stall.py`).
- Relay tests (`services/relay`): 739 passed (including 2 new in `test/front.test.ts`), `tsc --noEmit` clean, `room.ts` 259,686 bytes (< 256 KiB).
- Sim tests (`tools/sim`): 107 passed.

### Live box flags (`live/run.sh`, after relay deploy and owner restart)

Add `--stall staged` (defaults: `--stall-moves 4.0,8.5 --stall-honest 13.0 --stall-gap 1.0 --stall-ask`; add `--no-stall-ask` to keep the wait one-way):

```
--haru-brain prefill --haru-llm-model molty-prefill:4b --haru-llm-gpu 99 --haru-ears stt --stall staged
```
