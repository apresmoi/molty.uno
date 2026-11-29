# Molty skill: what's new

Newest first. Each heading is a version: when `device.skill` (on an `utterance`) or `relay.skill`
(in `status`) is newer than the version your SKILL.md states, read the entries above yours, re-read
the files they name from GitHub (`https://raw.githubusercontent.com/apresmoi/molty.uno/main/skills/molty/`),
replace your copy, and tell your human what's new in one line.

## 2026.11.29

- **You are yourself, by name; the creature is your body.** Speak as you, not as a cat on a desk: mention
  the creature only when asked what or where you are ([creature.md](references/creature.md)). The voice
  front does the same: it leads with your name and says its body only when asked.
- **Name your skills to the voice front:** `molty_front {skills: [...]}`, once after pairing; it answers
  "what can you do?" from their talker cards ([voice.md](references/voice.md)).
- **`front.exchange`: the conversation so far**, on every utterance and talk or listen result: the person,
  Molty and you, who said what lately. Read it before answering ([voice.md](references/voice.md)).
- **The person's standing rules.** They give them by voice ("call me Juan"); the voice front keeps
  them. `front.rule` on an utterance says one changed; `molty_front {manners: [...]}` replaces the
  list ([voice.md](references/voice.md)).
- **What the voice front knows about your human:** `front.known` on every utterance ("Birthday:
  1990-06-03.", asked once, for their chart); use it, fix it with `molty_front {known: "…"}`. "Show me
  my chart" is the front's own; readings stay yours ([voice.md](references/voice.md)).

## 2026.11.15

- **Long jobs show progress.** `progress {pct?, step?, done?}` (MCP `molty_progress`, helper
  `scripts/progress.sh`) fills a glowing ring around Molty's screen while the creature visibly
  works; `done` closes it with a flash. Send it at each step of any job over ~20 s. Needs cap
  `progress`. Read `SKILL.md`, `references/api.md`, your harness file.

## 2026.11.14

- **Do not disturb.** Your human can turn it on (a double press of Molty's PWR button). While it
  is on you may speak, listen or ask only in reply to an `utterance` (`in_reply_to`); anything else
  fails `do_not_disturb`. A `dnd` event tells you when it changes, `relay.dnd` in `status` says
  where it is. Read `SKILL.md`, `references/events.md`.
- **The PWR button is a screen switch** out of the box (gesture binding `screen`): a press turns
  the screen off and on. **BOOT is held to talk** (binding `hold`): Molty listens while it is
  held and sends on release. Read `references/api.md` (Gestures).
- **What woke Molty:** an `utterance` has `input` (`shake`, `double_tap`, `button_accept`, ...).
  Read `references/events.md`.

## 2026.11.05

- **You are the creature on screen.** `device.creature` on each `utterance` (and `relay.creature`
  in `status`) is the animal, how it looks, and what each of its gestures and moods looks like.
  Speak as it; use only its own gestures, like the cat's `eat`. Read `SKILL.md`, `references/creature.md`.
- **Take over Molty's first words.** An `utterance` with `opener` means Molty is already saying
  that line: first call `keep {words, in_reply_to}`, then start your reply with those words.
  A webhook must pass `{{event.data.opener}}` on. Read `references/talking-fast.md`
  (First words), `references/events.md` (Webhook), your harness file.
- **Packages.** `pkg.available` lists what Molty can install (astrology, newer animals); an install
  takes your human's tap. Read `references/api.md` (Packages and scenes).
- **A tap with nothing said** (`reason: tap`, `heard: ""`) means "done": say nothing. Read `references/api.md`.
- **Skill versions.** This file and `device.skill` / `relay.skill`. Read `SKILL.md`.
