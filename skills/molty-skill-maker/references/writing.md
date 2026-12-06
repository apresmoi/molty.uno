# Writing the rest of a Molty skill

## The scripts

**scripts/show.mjs.** Copy the template and set `PKG_URL` to where the built package will be published:
`https://raw.githubusercontent.com/<owner>/<repo>/<branch>/<folder>/build/<id>.json` (a skill inside the molty.uno repo:
`https://raw.githubusercontent.com/apresmoi/molty.uno/main/packages/<id>/<id>.json`). Change nothing else: it installs
the package on first use (one tap on Molty), sends screens, and keeps the skill's data.

**scripts/<name>.mjs.** One command per thing the human asks for, named as they would say it (`start`, `today`,
`status`, `check`), never per screen or per input. Import the runner, never copy its code:

```js
import { show, clear, store, dryRun } from './show.mjs';
if (process.argv.includes('--dry-run')) dryRun();
const s = store();                       // the skill's own data, kept by Molty's convention, by package id
const tickers = s.get('tickers', []);
await show('watchlist', { items, avg: '+0.4%' }, { ttl: 300 });
await show('done', { round: 2 }, { queue: true });   // after the one showing
```

Everything the skill remembers goes through `store()`: never write files of your own, never pick a path. Every
command prints `SAY: <one line>` (what the agent may say as the screen goes up) and `FACTS: <json>` (the numbers, for
follow-up questions). Errors: print `<name>: <code>: <message>` and exit 1; pass the runner's codes through.

## Watching and alerts

Give it a `check` command that reads the thing once, compares with what it stored, and shows a screen only when there
is news: an alert once, a reminder every few hours while it lasts, nothing otherwise. One-time settings (an address, a
threshold, a header with a secret) come from a `setup` command and go in the store. In SKILL.md tell the agent to run
`check` on a schedule: its harness's scheduled routine, or a cron line (`0 * * * * node "<skill-dir>/scripts/<name>.mjs" check`).

## The new skill's SKILL.md

Frontmatter: `name: molty-<name>` and a `description` that says what it shows and when an agent should use it, with
two or three example requests in quotes. Then, short:

- One paragraph: what Molty shows and why it helps. "Resolve `<skill-dir>` to this file's folder. Needs the molty
  skill paired first."
- **Commands**: each with the exact line, `node "<skill-dir>/scripts/<name>.mjs" start --focus 30`, and which screen it
  puts up, linked to the screen in `display.yaml` with a markdown link (`display.yaml#<screen>`).
- **Without a shell**: "send `scene.play` with the molty skill; every screen's inputs and a call that works are in
  build/display.md".
- **Say**: speak the `SAY` line once as the screen goes up; the screen carries no explanation; answer follow-ups from
  `FACTS`, only when asked.
- **Errors**, as the runner prints them: `not_paired` (pair with the molty skill first), `declined` (your human did not
  tap install: say it in words, do not retry unasked), `pending` (the install question is still up), `unsupported` (an
  older Molty without screens: say it in words), and the skill's own.

