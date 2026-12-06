---
name: molty-skill-maker
description: Make a new Molty skill from one request, complete and working, in one go - the screens Molty draws (display.yaml), the words that tell an agent when to show them (SKILL.md), the script that works out the numbers and sends them, and pictures of every screen to check the design. Use when your human asks to make, craft, build or design a skill, an app, a screen, a widget or a display for Molty ("make a pomodoro skill for Molty", "show my stocks on Molty", "a Molty skill for my plant's soil sensor").
---

# Molty skill maker

A Molty skill is a folder an agent reads: words for the agent (`SKILL.md`), the screens Molty draws (`display.yaml`,
built into a small package Molty downloads), and scripts that put a screen on Molty. You make all of it from one
request, build it, look at every screen, fix what is weak, and hand over a skill that works the first time.

Work in a clone of the molty.uno repo (the build tools live in `packages/tools/`). `<maker>` below is this skill's
folder. Read [docs/DISPLAY.md](https://github.com/apresmoi/molty.uno/blob/main/docs/DISPLAY.md) (the whole drawing format) and
[references/design.md](references/design.md) (how a good screen looks, and the limits that shape it) before you draw.

## 1. Pin down the idea (no more than one question)

From the request, write down in a few lines:

- **The moments**: when would someone glance at Molty and want this? Each moment becomes one screen. Two or three
  screens is a strong first skill; more than four is a sign you are making a website.
- **The data**: what the agent knows or can fetch for each moment (a time left, a price, a reading), and what must be
  worked out before sending (angles, fractions, formatted text).
- **The life of each screen**: shown for a few seconds when something happens, or held while the person uses it
  (600 s at most a scene; longer means pieces queued back to back, see design.md).
- **What it remembers** (a setting, a list the human follows, a history): it goes in the skill's store (step 3).
- **Whether it watches something** (a sensor, a price, a deadline): then it needs a `check` command run on a schedule
  (step 5).

Fill gaps with sensible defaults; ask only if the request could mean two very different skills.

## 2. Design on paper first

Look at the bar: `node <maker>/scripts/shots.mjs skills/molty-astro --no-build --out <a temp folder>` and open a few
pictures (the shipped skills are never rebuilt this way). For each screen write one line: the one thing it shows, what
is big, what is quiet, what moves, what a tap does.

## 3. Write the skill

```
molty-<name>/
  SKILL.md            when to show which screen, the commands, what to say
  display.yaml        the screens
  scripts/show.mjs    the runner: <maker>/templates/show.mjs copied as is, only PKG_URL set
  scripts/<name>.mjs  the skill's own commands: fetch, work out the numbers, remember, then show()
  assets/             only if a screen needs a symbol or a picture
```

**display.yaml.** First line `# yaml-language-server: $schema=https://raw.githubusercontent.com/apresmoi/molty.uno/main/schema/display-2.json`
(inside the molty.uno repo: `$schema=../../schema/display-2.json`). Then `molty: display/2`, a `package` (`id` lower
case, the same as the file name in `PKG_URL`; `version` 1.0.0; `about` one sentence; `fallback: speech`), and the
screens. **Inputs mean something**: name them for what they are (`percent`, `left_min`, `ticker`), not for how they are
drawn (`gf`, `a2`), and when one must be worked out, its `about` says how in one line ("degrees: 90 - 3.6 * percent").
An agent with no shell reads `build/display.md` and must be able to send every screen by hand from that. Give every
input a real `example`, lists filled to a typical length.

**scripts.** The runner is `templates/show.mjs` copied with only `PKG_URL` set; `<name>.mjs` has one command per thing the human
asks (`start`, `today`, `check`), imports the runner's `show` and `store`, and prints `SAY` and `FACTS`. Everything the
skill remembers goes through `store()`, never files of its own. How, with an example:
[references/writing.md](references/writing.md#the-scripts).

## 4. Build and look

```sh
node <maker>/scripts/shots.mjs <folder>
```

It builds (stopping on a mistake with the file, the line and the fix) and draws every screen with its full example,
at a few moments, into `<folder>/build/shots/`. **Open every picture and look at it.** Go through the checklist at
the end of design.md. Then shoot each screen at its edges, one case each:

```sh
node <maker>/scripts/shots.mjs <folder> --screen watchlist --case fullest --params '<lists at max, longest labels>'
node <maker>/scripts/shots.mjs <folder> --screen watchlist --case empty --params '<the smallest real input>'
node <maker>/scripts/shots.mjs <folder> --screen timer --t 0.4,30,59.5     # your own moments
```

Fix and shoot again until every screen passes. This step makes the skill good: never skip or skim it.

## 5. Alerts, and the new SKILL.md

If the skill watches something, give it `check` and `setup` commands as
[references/writing.md](references/writing.md#watching-and-alerts) says. Then write the new skill's own SKILL.md from
[references/writing.md](references/writing.md#the-new-skills-skillmd): its commands, what to say, its errors.

## 6. Test it end to end

1. `shots.mjs <folder>` is clean, and every case you shot passes the checklist.
2. Every command with `--dry-run` prints the `scene.play` / `scene.queue` calls you expect;
   `node <folder>/scripts/show.mjs install --dry-run` prints the install.
3. If your human has a Molty paired (the molty skill's `~/.config/molty/env`) and the package is published at
   `PKG_URL`: run each command for real. Molty asks once to install; your human taps it.

## 7. Hand it over

Tell your human what the skill shows, show the shots, and how to publish it: commit the folder with its `build/`
(inside the molty.uno repo the build writes `packages/<id>/`; run `node tools/scripts/check-packages.mjs --write-index`).
An agent installs the skill by copying the folder into its skills.

## Quality bar (all must hold)

- Every screen passes the design checklist, at its example and at its edges.
- `molty-display build` is clean; every input is used, means something, and has a real example.
- Every command is named for what the human asks, prints `SAY` and `FACTS`, and works with `--dry-run`.
- The skill's data goes through `store()` only.
- Nothing is a placeholder: no `OWNER/REPO`, no TODO, no made-up data presented as real.

## References

- [references/design.md](references/design.md): how a good screen looks, the limits that shape it, the checklist.
- [references/writing.md](references/writing.md): watching and alerts, and the new skill's own SKILL.md.
