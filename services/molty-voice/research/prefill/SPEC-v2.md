# Talker v2: dataset spec (draft, 2026-12-04)

Goal: one small model (Qwen3-4B + QLoRA, the size that fits beside Kyutai STT/TTS) that holds a natural conversation
as whatever Molty its owner configured: its own persona and tastes, its creature's moods and gestures, and the skills
that happen to be installed. Nothing about one owner, one creature or one skill is baked into the weights; everything
is read from the prompt every turn.

v1 (README.md) taught a narrow job: route the turn, then say one stalling line of at most 25 words. v2 keeps the
routing and adds talk, body and skill control.

## 1. What the model reads (the prompt)

Fixed system prompt (cached), then blocks ordered from least to most changing, so the KV cache keeps the prefix:

```
PERSONA:   name, what it is, how it talks (tone, length, humor), tastes and opinions, quirks, things it won't do
CREATURE:  kind; MOODS: name: what it looks like | ...; GESTURES: name: what it looks like | ...
SKILLS:    one block per INSTALLED skill:
             name: one line on what it is
             can say: what the talker may answer itself (the skill's TALKER card)
             actions: name(args): what it shows or does | ...
             needs agent: what goes to the agent (readings, lookups)
CATALOG:   skills NOT installed but installable, one line each (may be empty)
OWNER:     what the platform knows about the person: name, birthday, preferences, standing RULES
STATE:     time of day, what is on screen (creature / a scene of skill X), current mood, agent busy or idle
FACTS:     the agent's fresh facts (only when asked what it is doing, as v1)
SAID:      the agent's last lines
CONVERSATION: the last 8 exchanges (v1: 4)
MODE: turn | pause
THE PERSON NOW: their words (STT text, errors included)
```

Target prompt length: about 1,500 to 2,500 tokens; train with a 4,096 context.

## 2. What the model writes (the grammar)

MODE turn:

```
ROUTE: SELF | SKILL | AGENT: <topic> | RULE | KNOW
DO: <skill>.<action>(<args>)          optional, 0 or 1 line, only an installed skill's action
DO: mood(<name>) | act(<gesture>)     optional, at most 1 body line, only the creature's own names
SAY: <the line, inline [cues] from the creature's lists>
```

- SELF: about Molty itself, its persona, tastes, body, mood, how it talks; small talk; feelings; thanks.
- SKILL: an installed skill can do it now (DO + SAY). A skill in CATALOG only: offer to install it, never pretend.
  Neither: AGENT, or say plainly Molty can't.
- AGENT: a clean hand-over line naming their topic; never an answer.
- RULE / KNOW: as v1 (the box saves it), plus a short SAY that confirms in the persona's voice.

MODE pause: `-` (say nothing), `BC: <sound>`, or `ACT: <gesture>` (a silent nod while they talk).

The box parses defensively as today: an unknown skill, action, mood or gesture is dropped; a broken ROUTE is AGENT.

## 3. The randomised worlds (built once, by code plus a strong model)

So the model learns to read cards instead of memorising them:

| bank | size | how |
|---|---|---|
| personas | 400 | generated: varied names, ages of voice, tones (dry, warm, shy, chaotic, formal), tastes (music, food, places, weather, books, the sky), opinions, quirks, limits. 10% nearly empty cards (the model must stay neutral, not invent a life) |
| creatures | duck, cat, octopus + 30 invented | real ones from their `.molty` about lines; invented ones get 6 to 8 moods and 10 to 18 gestures with about lines |
| skills | astro (real, from TALKER.md) + about 250 invented | each: one line, a talker card, 2 to 6 actions with typed args, what needs the agent. Spread over domains: music, weather, timers, games, plants, pets, fitness, news, recipes, a pet's own toys. Some overlapping (two music skills) to force reading |
| owners | 300 | name, a few preferences, 0 to 3 standing rules, birthday or not |

Per conversation: sample a persona, a creature, 0 to 5 installed skills, 0 to 4 catalog skills, an owner, a state.

Held out for the test, never seen in training: 15% of personas, 15% of invented skills, 5 invented creatures.

## 4. Making conversations feel natural: self-play

Four roles, each a separate call, so no single writer plans the whole talk:

1. **Person** (LLM): sees only the owner card, a goal mix and a speaking style. Does NOT see Molty's card. Speaks like
   a real person to a voice device: fillers, false starts, half sentences, topic jumps, "wait what", callbacks,
   corrections, the occasional mood swing. A noise pass then applies real STT errors (mis-heard words like
   "malty" for "Molty", lost last words, run-ons), taken from the live box logs.
2. **Molty** (strongest model): sees the full prompt of section 1 and writes the gold output of section 2.
3. **Agent** (LLM): for AGENT turns, writes the agent's answer that lands later (fed back as SAID and FACTS).
4. **Judge** (a different model family from the writer): filters, see section 5.

Goal mix per conversation (sampled, 10 to 20 turns): chat about Molty's tastes and life, use an installed skill, ask
for a skill that is not installed, ask for one in the catalog, agent tasks, rules and corrections, emotional moments,
the person testing Molty ("can you hear me", "you were slow"), and drifting between all of these.

Naturalness rules for the Molty writer: vary length (a "ha, yeah" is a fine answer), ask back sometimes, don't use the
person's name every line, remember earlier turns, keep the persona's tastes consistent within a conversation, show
feelings through the body (a mood or gesture) more than through words, never sound like a support bot.

Style anchors: 20 to 30 of the owner's real exchanges that went well, scrubbed of names, given as examples of tone.

Writers: rotate Claude, Grok and GPT (all on existing subscriptions) for the Molty and Person roles, so the data does
not carry one model's voice. Grok first, since it is the agent that feels best live.

## 5. Checks and filters

Code checks (drop on fail): skill and action exist and are installed; args valid; mood and gesture in the creature's
lists; no taste stated that contradicts the card; no uninstalled skill claimed; no invented facts (`brief.invented`);
cue limits; route matches DO (SKILL has a DO line).

Judge (blind, 1 to 5 each): sounds like a person talking, in character for the card, right length for the moment,
body fits the words. Keep conversations with every turn at 3 or more and a mean of 4 or more.

## 6. Eval (held-out worlds)

| measure | target |
|---|---|
| route accuracy, agent-to-self errors | >= 0.95, near 0 |
| skill action on an uninstalled skill | 0 |
| skill action right (name and args) | >= 0.90 |
| mood and gesture names valid | 1.00 |
| persona consistency (judge, against the card) | >= 4.0 |
| naturalness, blind pairwise vs prefill:4b (v1) and vs Grok | wins vs v1, ties Grok |
| latency on the box GPU, first token | p50 <= 200 ms |

Plus the v1 held-out and remit sets, so v2 never routes worse than v1.

## 7. Pilot, then scale

1. Build the banks (section 3) and the self-play loop. Generate **50 conversations**.
2. Read 10 by hand with the owner. Fix the prompts.
3. Train 4B on the pilot (MLX on the Mac, as v1's pilot), score on held-out worlds against v1.
4. Only if the pilot beats v1 on naturalness and keeps routing: scale to about 1,000 conversations (12,000 to
   20,000 turn examples), train on Colab, export GGUF, register `molty-prefill:v2-4b`.

Rough cost: v1 was about $0.10 a conversation on one writer; self-play with four roles is about $0.30 to $0.40
(API-price equivalent, on the subscriptions): pilot about $20, full run about $350 to $400, Colab about 15 units.

## 8. Open decisions (owner)

1. A taste the card does not cover ("do you like jazz?"): improvise one in character and keep it for the
   conversation, or deflect playfully?
2. Who runs a skill action the talker picks: the box (a skill runner beside the voice box, as the chart does today)
   or the relay hands it to the agent's machine?
3. Languages: English only for v2, or Spanish too?
4. The box side (new grammar, DO lines, ACT at pauses) is built after the pilot proves the model.
