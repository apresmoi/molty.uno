# Design: the talker's mind (proposed, not built)

The owner, 2026-11-28: be the agent ("I'm Dude"), not a cat on a desk; keep how it is treated in an always-loaded
list; know what skills do, without the thinker. Builds on BRIEFING.md; assumes no one agent, creature or skill.

## 1. Persona: the agent, by name
- Today brief.talker() opens "You are Dude ... through Molty, a small device on the person's desk": it leads with
  the body. New default: "You are Dude, talking with the person." The body (device.creature) is background only.
- New in brief.py: asks_body, next to asks_identity. "Where are you?", "what are you?", "are you a cat?" get the body
  in one line ("A cat, on your screen."). "Who are you?" stays the composed identity line ("Yep, it's Dude."), with
  no creature in it. Every other turn: no creature, no desk, no screen, no "little device".
- The default holds its name, the agent's persona, the briefing and the manners below; never assistant, AI, model
  or voice (as today), the body unless asked, or a feature tour. The molty skill's "speak as that animal" becomes
  "this is your body; mention it when asked".

## 2. Manners memory: how to treat and not be treated
- What: standing rules the person gives in conversation ("stop saying you are a cat unless I ask", "shorter",
  "you can swear", "call me Juan"). Each rule is one plain sentence in their words, plus, when the box can tell, a
  checkable part: words never to say, and the exception ("unless asked about the body").
- Where: new key front:manners in the relay's per-device store, beside front:persona and front:facts, sent to every
  box that connects. Cap 12 rules of 100 characters; a 13th drops the oldest, and the confirm line says which.
- Who writes it: the box. The decision (brief.CLASSIFY) gets a third answer, RULE: the rule, its words the person's.
  The box saves it and confirms in one composed line: "Okay, from now on: no cat talk unless you ask." The agent
  reads and replaces the list (new front arg manners: true; each new rule rides its next utterance): tone learned
  over time is the thinker's to judge. "Forget that rule" removes the match, confirmed alike; the console lists them.
- Checked: the rules are in the talker's instructions every session, and the box, which holds a line whole before
  it sounds, scans every line (talker, composed, agent) for each rule's banned words unless the turn matched its
  exception. A hit is cut unheard, replaced by a composed line or handed to the agent, logged as manners: cut.

## 3. Two faces of a skill
- The thinker part is SKILL.md as today. New, the talker card: TALKER.md in the skill folder, at most 10 lines and
  800 characters: what it does, how to start it in the person's words, what the talker may start itself (a reel,
  section 4), what goes to the agent. The molty skill ships one too (buttons, moods, how to talk to Molty).
- Loading: the relay gathers the cards of the packages installed on the device (pkg.list matched to the catalog's
  skills field, read where pkg.available reads it) and of the skills the agent names (new front arg skills, sent
  once after pairing), and sends them in front.context. Budget 6 cards, 4000 characters, the molty card first.
- Use: the cards go into the talker's instructions and the decision's input, so "what can you do?" and "how do I use
  the sky?" are SELF, at once; faithful as for the briefing, every name and number from a card.

## 4. The astro example, end to end (built 2026-11-29, amended)
Amendment by the owner, 2026-11-29: no reel store on the relay. The box runs the astro skill's own chart command
itself once the birthday is known (`astro.mjs chart --date <birthday> --dry-run`, its scene commands sent through
the relay as `front.show`, run as an agent's), and says one short line from the astro TALKER.md card. Built that way:
front:known (relay, 600 characters, never a secret), molty_voice/known.py and chart.py, `front.show` / `front.shown`,
KNOW in CLASSIFY, sim scenario front-mind.yaml. The original design, kept for the record:
- Onboarding, once: asked for "my chart" with no birthday known, the talker asks; "June 3rd, 1990" is confirmed in a
  composed line ("June 3rd, 1990: saved.") and kept in a new front:known slot (what the talker learns about the
  person, same store, 600 characters, agent can edit). A date only: no place or time, so no houses or ascendant.
- The thinker prepares the reel: told of the new fact, the agent runs the existing astro.mjs chart with --date set
  to the birthday and --dry-run, and stores those commands plus its FACTS as a named reel on the relay (new: a reel
  store per device; the scenes are still computed by the skill, never on the relay or Molty). The movie: the chart,
  then one existing sign-closeup per occupied sign, each planet lit in turn; queueing them as one reel is new.
- The talker plays it: "show me my chart" is SELF; the box asks the relay to play the reel (existing scene.play
  then scene.queue) and narrates from the card and the reel's FACTS, one short line, not over a scene's text.
- Depth stays the thinker's: "what does Mars in Leo mean this month?", "how does it fit my calendar?" are AGENT.

## What is new
| Where | New |
|---|---|
| relay | front:manners, front:known, front.show (amended: no reel store); front args manners, known, skills; cards in front.context; console list |
| box | asks_body; default persona without the body; RULE and KNOW in CLASSIFY with composed confirms; the manners scan; card loading; SELF that shows the chart |
| skills | TALKER.md for molty and molty-astro (its chart line); astro and molty: front.known; molty: "mention the body when asked" |
| docs | AGENT-LINK.md "Voice front": manners, known, cards, the chart; voice.md: manners and known |

## Proof, sim scenario front-mind.yaml
| # | The person | Expected |
|---|---|---|
| 1 | hey, who are you? | composed "Yep, it's Dude."; no cat, no desk |
| 2 | stop saying you're a cat unless I ask | RULE saved; composed confirm; front:manners holds it |
| 3 | how's it going? | SELF; the fake talker is scripted to say "cat": the scan cuts it unheard, manners: cut |
| 4 | what can you do with the sky? | SELF from the astro card, names only from the card |
| 5 | show me my chart; June 3rd 1990 | asked, then confirmed, front:known; the box shows the chart (front.show), one line from the card (amended) |
| 6 | wait, are you a cat? | asks_body; "A cat, on your screen." passes the scan by the exception |
Checks: never_twice, agent_voiced, a new manners check (no banned word sounds, but in 6), faithful on 4 and 5.
Built: tools/sim/scenarios/front-mind.yaml, rows 5 as three turns (asked, answered and shown, shown again) and a
reading handed to the agent; checks manners, known, shows and from_cards (brief.invented against the cards).
