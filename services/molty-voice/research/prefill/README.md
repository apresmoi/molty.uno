# The prefiller: a small local model that holds the conversation

Molty's quick voice, trained: it routes a finished turn (the box's classes, kept exactly), says a short grounded line
that holds the floor, makes a listener sound (or nothing) at a pause while the person still talks, and puts inline
cues on the right words. One model, one prompt format, the background the box already gives.

Files (all new; `molty_voice/` and `tools/sim` are read only from here):

| file | what |
|---|---|
| `fmt.py` | the one prompt format (`SYSTEM`, `user()`), the output grammar (`target()`, `parse()`), the cue names and checks; stdlib only |
| `build.py` | the dataset: seeds, generation with the strong model, explode into examples, checks, dedupe, split |
| `baseline.py` | today's prompts (or the new one, untrained) through the GPU box's Ollama, on the held-out set |
| `score.py` | the eval table: class, grounding, length, judge, backchannels, cues, with 95% bootstrap intervals |
| `train_mlx.py` | the same QLoRA run on Apple silicon (MLX); the pilot ran here |
| `train.py` | the QLoRA run on Colab (colab-harness `script --supervise`, resumable from the hub): data ladder, val curve, best-val adapter, predictions, checkpoints and adapters to a private HF repo |
| `export.py` | an adapter from the hub to GGUF Q4_K_M and its Modelfile (merge on the CPU, llama.cpp convert and quantize) |
| `hub.py` | the dataset to its private HF dataset repo; the Ollama Modelfile with `SYSTEM` filled in |
| `Modelfile` | the Ollama template the model was trained on |
| `data/` | generated, git-ignored (the durable copy is the private HF dataset `apresmoi/molty-prefill-data`) |

## Format

System: `fmt.SYSTEM` (fixed, so the KV cache holds it). User: the background, in the box's cache order, then the mode
and the words:

```
WHO: Dude
BODY: cat: an orange tabby
CARDS: (the TALKER.md cards, or (none))
PERSONA: (the agent's own words)
RULES: be shorter | call me Lena
FACTS: (the agent's fresh facts, as its own)
KNOWN: Birthday: 1995-11-02.
SAID: (the agent's last lines) | ...
CONVERSATION:
Person: ...
Molty: ...
MODE: turn            (or: pause)
THE PERSON NOW: what they said (MODE pause: their words so far)
```

Output, MODE turn: line 1 is `brief.CLASSIFY`'s grammar (`SELF`, `RULE`, `KNOW`, `AGENT: <topic>`), read by
`brief.decision` as today; line 2, for SELF and AGENT only, the line to say now. MODE pause: `-` or `BC: <sound>`.

Two places where the targets follow this task's spec over `brief.talker` (decide before the full run):
- `brief.talker` says ONE sentence of at most 12 words and never a question back; the targets allow one or two
  sentences under 25 words and one focused question about what they said.
- AGENT turns get a generated hand-over line ("Let me look at your calendar. [working]"); the box today composes
  it (`brief.holding_line`). The box can keep composing and use line 1 alone.
- `[tilt]` is not a Molty cue (api.md "Gestures"); the allowed set is `fmt.EMOTES`.

## Dataset

Each example: `bg` (name, body, cards, persona, rules, facts, known, said), `convo` (the last turns), `mode`,
`heard` (full, or the partial at a pause), the target, and labels: `cls`, `topic`, `stall` (answer, ack, reflect,
question, handover, none), `emote` (the cues in the line), `bc` (the sound, or empty: say nothing), `src`
(owner-seed, sim-seed, generated), `conv` (the split group).

How it is made (`build.py`):
1. `seeds`: every person line of `tools/sim/scenarios/*.yaml` (`heard`, `text`, `user`; `{pause}` marks dropped)
   except `front-remit.yaml` (kept out: the remit bench's independent test), and the owner's live box-log lines
   (LeDeluge `haru-pilot/thoughts/utterances.json`, text only). Scrubbed: the owner's name and the companies of his
   job search become fictional names (`SCRUB`); a line `known.looks_secret` flags is dropped.
2. `gen`: one conversation of 7 person turns per call to `claude-opus-5-5` through the `claude` CLI on the owner's
   subscription (no API key; no tools, no MCP, nothing kept). Each call gets a sampled background (name, body,
   0 to 2 standing rules, a known birthday or name, none/one/both cards, a theme), 2 to 3 seed lines to use word for
   word, 14 owner lines as the style to imitate, and `brief.CLASSIFY` verbatim as the routing spec. It returns the
   persona, facts, said lines and every turn with its label, line, the agent's later answer (fed back as background
   for the next turns) and 0 to 2 pause points with their sound or nothing.
3. `explode`: one turn example per person turn (its conversation so far, the agent's answers added to SAID), one
   pause example per pause point. Checks, each drop counted in `stats.json`: the topic passes `brief.decision` (else
   AGENT with no topic, as the box would), a line under 25 words and 2 sentences, cues valid and one a sentence, no
   "I don't know" (`brief.doesnt_know`), no echo of their sentence, no name or number nothing holds
   (`brief.invented`), a pause is an exact word prefix, a sound is from the list or one of their words. Dedupe on
   mode + words + name + last turn.
4. Split by conversation: 15% of conversations held out; a check that no held-out utterance is also in train.

Pilot: 56 conversations. Numbers: `data/stats.json` and below.

## Eval

`score.py`, on the held-out set, every system in one table:
- class: 4-way accuracy, and self/agent (RULE, KNOW as SELF), with the two error counts (agent->self is the costly one)
- ungrounded: SELF lines with a content word in neither the person's words, the background nor the conversation
  (`research/remit_bench.py`'s grounding rule)
- words p50, long (25+ words or 3+ sentences)
- judge: `claude-opus-5-5` scores every system's line for an example in one blind call, 1 to 5, "would a good
  listener say this, here"; the reference targets are a row too (the ceiling)
- bc precision / recall / rate at pauses; emote ok and with cue

Baselines: `baseline.py --prompt box` is today's pipeline (CLASSIFY, then the talker or the composed holding line;
at a pause BC_PROMPT's first pick, said at every pause since the moment is Haru's today). Ollama on LeDeluge, read only:
`qwen3:1.7b` with `--gpu 99` (the live box's runner), `qwen3:4b-instruct-2507-q4_K_M` with `--gpu 0`.

## Train

```
cd services/molty-voice
uv run python research/prefill/build.py seeds --owner <utterances.json>
uv run python research/prefill/build.py gen --n 56 --jobs 8
uv run python research/prefill/build.py explode
uv run python research/prefill/hub.py data
cd ~/.claude/skills/colab-harness/scripts && node colab.mjs start && node colab.mjs connect
node colab.mjs script <repo>/services/molty-voice/research/prefill/train.py \
  --args "--model Qwen/Qwen3-1.7B --push-repo apresmoi/molty-prefill-pilot --fractions 0.25,0.5,1.0 --gguf"
node colab.mjs release
uv run python research/prefill/score.py data/pred-*.jsonl --judge
```

QLoRA: nf4 base, rank 16 on every linear layer, lr 2e-4 cosine, batch 8, 3 epochs, loss on the target only,
Qwen3's chat template with `enable_thinking=False` (the Modelfile's template is the same text).

## Serve

```
hf download apresmoi/molty-prefill-pilot --include "qwen3-1.7b/gguf/*" --local-dir .
cd qwen3-1.7b/gguf && ollama create molty-prefill:pilot -f Modelfile   # (Modelfile: hub.py modelfile, FROM the q4_K_M file)
```

The pilot GGUF was made on the Mac: `mlx_lm fuse --dequantize` (the adapter into the dequantised 4-bit base, as
trained), the base's own tokenizer files copied in (mlx's newer tokenizer_config breaks llama.cpp's converter),
llama.cpp `convert_hf_to_gguf.py --outtype f16`, `llama-quantize Q4_K_M` (1.1 GB, as Ollama's qwen3:1.7b). Checked
end to end: `ollama create` on the Mac and `baseline.py --url http://localhost:11434 --model molty-prefill:pilot
--prompt new` on the held-out and remit sets (rows `gguf-q4km` below).

```
```

## Results (full run, 2026-12-01)

Data (`build.py gen --n 200`, `explode --max 0 --bc-share 0.4`): 200 conversations of 8 turns ($20.97 at API prices,
on the subscription); the generator now names send / remind / memory turns AGENT, keeps cues to one line in three
(a cap strips the rest: 10), and writes 2 to 3 pauses a long turn; "say nothing" pauses thinned to 60% (sounds 40%).
Held-out = 30 conversations written from 18 held-out seed lines only (`seed_split`). Train 2561 (2292 after 10% val
conversations), held-out 545 (225 turns, 320 pauses); no held-out utterance in train. Private HF dataset
`apresmoi/molty-prefill-data/full`.

Training (Colab T4, fp16, `train.py`, 2 epochs, QLoRA r16): Qwen3-1.7B ladder 25/50/100% (142, 286, 574 steps,
10 to 15 s a step), Qwen3-4B-Instruct-2507 at 100% (574 steps, 20 s a step; the 1.7B ladder is the data trend).
Adapters in the private `apresmoi/molty-prefill`. GGUF Q4_K_M (1.1 and 2.5 GB) and Modelfiles on LeDeluge
`/media/apresmoi/Storage2/haru-pilot/prefill/`, registered as `molty-prefill:1.7b` and `molty-prefill:4b` (not loaded).

Held-out, 95% bootstrap intervals; judge = grok (a different model from the writer), blind, 1 to 5; pauses with a
sound when P(BC) >= 0.55 (set on the val conversations for a 40% rate); ms = Mac M5 Pro Metal, not the box:

| system | route (4-way) | agent->self | judge | bc precision / recall / rate | lines with a cue | ms p50 |
|---|---|---|---|---|---|---|
| reference targets | 1.00 | 0 | 4.62 [4.52-4.71] | 1 / 1 / 0.40 | 0.29 | |
| trivial (always AGENT / always silent) | 0.46 | 0 | | - / 0 / 0 | | |
| today: qwen3:1.7b, box prompts | 0.57 [0.51-0.63] | 71 of 103 | 2.37 [2.23-2.51] | 0.40 / 1 / 1.00 | 0 | |
| live box: qwen3:4b-instruct-2507, box prompts | 0.79 [0.74-0.84] | 30 | 2.91 [2.76-3.07] | 0.40 / 1 / 1.00 | 0 | |
| **molty-prefill:1.7b**, its prompt | **0.95 [0.92-0.98]** | 4 | **4.06 [3.90-4.21]** | 0.77 / 0.66 / 0.34 | 0.09 | 125 |
| **molty-prefill:4b**, its prompt | **0.97 [0.95-0.99]** | 1 | **4.33 [4.20-4.45]** | 0.79 / 0.70 / 0.35 | 0.26 | 162 |
| molty-prefill:1.7b, box prompts (flag swap only) | 0.92 [0.88-0.96] | 13 | 3.44 [3.29-3.59] | (box: no text decision) | 0 | 108 |
| molty-prefill:4b, box prompts (flag swap only) | 0.92 [0.88-0.96] | 2 | 3.80 [3.65-3.94] | (box: no text decision) | 0 | 188 |

- Remit lines (front-remit.yaml, never a seed): 26 of 26 for both, the 3 pilot misses fixed (today: 1.7B 24, 4B 26).
- Ladder (1.7B, greedy, HF): route 0.86 / 0.93 / 0.95, best val loss 0.960 / 0.813 / 0.686 at 25 / 50 / 100%:
  flattening; backchannel recall 0.03 / 0.66 / 0.59 (the sound needs the 50% rung's data). 4B best val 0.549.
- Ungrounded words stay near the targets' own rate (0.57 to 0.59 vs 0.69): the word rule is too blunt to rank.
- Weak: the 1.7B puts a cue on 9% of lines (targets 29%); backchannel recall 0.66 to 0.70.

Cost: Colab T4 about 9 h (01:11 to about 10:24 CET: both runs, the 4B prediction step ran out of memory after the
adapter was saved, so its held-out numbers come from the GGUF; the VM then lapsed before `release`), about 13 units
at 1.44 an hour (the harness ledger shows 5.7 units, still open). HF private storage filled at about 8.6 GB of
checkpoint history: pushes failed with BadRequest until `super_squash_history` (`train.py --squash` now does it).

## Results (pilot)

2026-12-01. Colab was not used: its Google sign-in had expired for the headless starter (`colab-start status`:
"cookies expired"; the cookie export is the owner's), and the Chrome starter would drive a visible browser. The same
QLoRA ran on the Mac with MLX (`train_mlx.py`, Apple M5 Pro): 4-bit base, the same rank, lr, batch, epochs and
ladder. `train.py` (Colab) is written but not yet run.

Data: 56 conversations generated ($5.21 at API prices, on the subscription), 750 examples after checks; the pilot
keeps 494: train 385 (33 conversations; 40 of them the val set), held-out 109 (8 conversations: 53 turns, 56 pauses,
23 with a sound). 93 train examples dropped because their turn is also a held-out turn (seed lines repeat across
conversations); 163 over the cap stay in `raw/` for the full run. No held-out utterance in train.

Held-out, 95% bootstrap intervals (`data/scores.json`; judge = claude-opus-5-5, blind, 1 to 5):

| system | class (4-way) | agent->self errors | judge | bc precision / recall / rate | cues valid / lines with a cue | ms p50 |
|---|---|---|---|---|---|---|
| reference targets | 1.00 | 0 | 4.67 [4.52-4.83] | 1 / 1 / 0.41 | 1.00 / 0.89 | |
| today: qwen3:1.7b, box prompts | 0.62 [0.49-0.75] | 13 of 18 | 2.19 [1.92-2.45] | 0.41 / 1 / 1.00 | 1.00 / 0 | 119 (GPU, 2 calls) |
| qwen3:4b-instruct-2507, box prompts | 0.74 [0.60-0.85] | 5 | 2.45 [2.19-2.77] | 0.41 / 1 / 1.00 | 1.00 / 0 | 1246 (CPU) |
| qwen3:1.7b, new prompt, untrained | 0.36 | 4 (30 self->agent) | 1.00 | 0.41 / 1 / 1.00 | | 79 |
| pilot f0.25 (85 examples) | 0.60 | 3 | | 0.50 / 0.04 / 0.04 | 0.98 / 1.00 | |
| pilot f0.5 (164) | 0.87 | 3 | | - / 0 / 0 | 0.98 / 1.00 | |
| **pilot f1.0 (345), MLX adapter** | **0.92 [0.85-0.98]** | 3 | **3.07 [2.70-3.48]** | 0.86 / 0.26 / 0.12 | 1.00 / 0.98 | |
| pilot f1.0, GGUF q4_K_M in Ollama | 0.87 [0.77-0.94] | 2 | 3.00 [2.68-3.36] | 0.63 / 0.74 / 0.48 | 1.00 / 0.91 | 147 (Mac, Metal) |

(Today's pause row says a sound at every pause: the moment is Haru's today, so its precision is the base rate.)

- Route: 0.62 to 0.92, and the costly error (an agent turn answered by the quick voice) 13 to 3. On the remit lines
  (front-remit.yaml, never a seed) the GGUF gets 23 of 26 vs today's 24 of 26: it keeps 3 plain requests ("send
  Ana a message", "remind me to call my mom", "what did I tell you about the dentist") as SELF. The box's word
  rules (`needs_agent`) would still catch two of them.
- Ladder: class 0.60, 0.87, 0.92 and best val loss 0.785, 0.718, 0.587 at 25, 50, 100%: still climbing; more data helps.
  Val loss bottoms at step 88 of 132 (0.587, 0.598 at the end): 2 epochs is enough.
- Lines: judge 3.07 vs 2.19 today, far under the targets' 4.67 (the judge also wrote the targets: it favours them).
- Backchannels: the decision is on a knife edge. The MLX adapter says a sound at 12% of pauses (recall 0.26), the
  q4_K_M GGUF at 48% (recall 0.74, precision 0.63): quantisation alone moved it. Needs more and balanced pause data,
  and a threshold on the "-" token's probability instead of greedy text.
- Cues: valid, but on nearly every line (0.98), copied from targets that carry one 89% of the time (the generator
  over-used them: asked for about half).
- Grounding: the word rule flags 54% of the targets themselves (it counts any new content word, "caught",
  "amazing"): too blunt to rank systems; the judge's "invents" rule is the check that matters.

Cost: generation $5.21 and judging about $1 at API prices, both on the subscription; Colab 0 units; Mac wall time
45 min for the ladder (train 2373 s, predictions 109 s), 3 min for the GGUF.
