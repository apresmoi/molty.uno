# Design: the thinker briefs the talker (proposed, not built)

The owner, 2026-11-28: the talker only fills; it should know enough to answer in context and to bridge with
substance until the thinker replies. Today it knows the agent's last 8 lines, `persona` and `facts`
(`front {context, persona | facts}`, docs/AGENT-LINK.md "Voice front"); agents rarely send the last two.

**(a) The thinker keeps a briefing.** A third context slot, `front {context, brief: true}` (1500 chars, replaced
each time, kept per device like `facts`): what the agent is doing, the facts it holds for the current topic, and
the person's topic, in plain sentences. The agent sends it after each answer and whenever it learns something
("Topic: Juan's day. Calendar: standup 10:00, dentist 15:00 (checked 21:40). Working on: nothing."). The molty
skill (skills/molty/SKILL.md, references/voice.md) and the harness references say so, with two examples: after an
answer, and on learning a fact mid-task. No new transport: `brief` rides the existing `front` command; until the
relay knows the flag, the same text as `facts: true` works (only one of them is kept).

**(b) The talker uses it.** brief.talker() gets a "What you know right now" block (the briefing, then the last
turns). The decision (brief.CLASSIFY) gets the briefing too: a question the briefing answers is SELF, answered from
it in one sentence ("Standup at ten, dentist at three."); one it does not cover is AGENT as today. On a handoff the
holding line may carry one fact from the briefing on that topic ("Your calendar: last I knew, standup at ten; let
me check for changes."), composed by the box from the briefing's matching sentence, not by the model, so it never
invents.

**(c) Unchanged guarantees.** One voice (the front speaks; the agent's line is voiced only for the turn handed to
it). Repeats: a briefing fact the front already said is not said again by the answer's bridge. Faithfulness: a
SELF answer from the briefing must hold every number and name it uses verbatim from the briefing
(brief.faithful(briefing sentence, said)); an unfaithful one is cut and the turn handed off.

**Proof, sim scenario `front-briefed.yaml`** (the fake classifier reads the briefing like the real prompt):

| # | The person | Briefing covers it | Expected |
|---|---|---|---|
| 1 | what's on my calendar today? | no briefing yet | handoff, bare holding line; the agent answers and sends a briefing |
| 2 | and when is the dentist? | yes (dentist 15:00) | SELF: "At three." with "three" from the briefing |
| 3 | is the standup still at ten? | yes, as of 21:40 | handoff with substance: "Last I knew, ten; let me check." |
| 4 | what's the weather tomorrow? | no | handoff, bare holding line |
| 5 | thanks, bye | | small talk, ends |

Checks: `self` (2), `holding` plus a new `bridged` (3: the bridge holds the briefing's fact and nothing else),
`handoff` (1, 4), `faithful` on every SELF answer against the briefing, `never_twice`, `agent_voiced` per turn.
