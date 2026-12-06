# Codex: attach a session to Molty

Install once per machine:

```sh
codex plugin marketplace add apresmoi/molty.uno
codex plugin add molty@molty
```

Like a Claude Code session, a Codex session reaches Molty only while it runs, and between turns
it is not running at all. Use the helpers in `<skill-dir>/scripts/` (bash, `curl`, `python3`;
the sandbox must allow network access to the relay).

## Connect

1. **Paired?** `~/.config/molty/token` exists → yes. If not: `npx -y molty-uno pair <DEVICE> <CODE> "Codex"`,
   tell the human which code Molty shows, they tap.
2. **Say hello once:** `npx -y molty-uno talk "Codex here, connected." --no-listen`.

## Hearing Molty

Codex has no persistent monitor, so pick one:

- **At the start of each turn** run `npx -y molty-uno watch --once` and act on
  what it prints (an `utterance` → answer it with `talk "<reply>" --reply <turn_id>`).
- **While you wait for the human anyway,** `watch --once 25` long-polls up to 25 s.
- **To react while Codex is idle,** run the `molty` CLI as a long-lived process outside the
  session (`molty events --exec '<your wake hook>'`, e.g. a `launchd` / `systemd --user` service)
  — that is the long-lived pattern in [openclaw.md](openclaw.md).

Be honest about the limit: between turns nothing wakes this session, so don't promise to react
live; say you'll see Molty the next time you run.

## Converse

Same helpers and rules as [claude-code.md](claude-code.md#converse): one `talk` per turn,
`ask` for decisions, `mood` for feelings, `--no-listen` to finish.
