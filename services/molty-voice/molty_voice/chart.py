"""The person's chart, started by the talker (MIND.md 4, with the owner's amendment: no reel store on the relay).

"Show me my chart" with the birthday known: the box runs the astro skill's own script for that date, exactly the
command the agent runs (`astro.mjs chart --date <birthday>`), with `--dry-run` so it prints its scene commands
instead of sending them; the box hands those to the relay (front.show), which runs them as the agent's would. The
scenes are the skill's, computed by its code on this machine, never on the relay or Molty. The line Molty says is
the astro talker card's (skills/molty-astro/TALKER.md): the talker starts the chart only when that card offers it.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import shutil
from pathlib import Path

SKILL = "molty-astro"
RUN_S = 10.0  # the script computes the sky in well under a second; past this it is the agent's
SCENES = ("scene.play", "scene.queue")

# a plain request to see it, never a question about it ("what does my chart say about love?" is the agent's)
_ASKS = re.compile(r"\b(?:show|draw|see|display|pull up|put up|bring up|open)\b(?:\s+[a-z']+){0,3}?\s+my\s+(?:birth\s+|natal\s+|star\s+|zodiac\s+)?chart\b")
_DEEP = re.compile(r"\b(?:mean|means|say|says|tell|about|why|how|when|if|should|reading|read)\b")
# the card's line for it: - Your chart ... ("show me my chart"): <what Molty says>
_CARD = re.compile(r"\(\s*\"show me my chart\"\s*\)\s*:\s*(?P<line>[^\n]+?)\s*$", re.I | re.M)


def asks(heard: str) -> bool:
    t = heard.lower().replace("’", "'")
    return bool(_ASKS.search(t)) and not _DEEP.search(t) and len(t.split()) <= 10


def card_line(cards: str) -> str | None:
    """What the astro card says Molty says with the chart ("your planets the day you were born."), or None: the card
    does not offer it (not installed, not named by the agent), and the request is the agent's."""
    m = _CARD.search(cards)
    return m.group("line").rstrip(".") + "." if m else None


def skills_dir(configured: str) -> Path | None:
    """Molty's skills folder: the config's (`skills`), else the checkout this package runs from (repo/skills)."""
    for p in ([Path(configured).expanduser()] if configured else []) + [Path(__file__).resolve().parents[3] / "skills"]:
        if (p / SKILL / "scripts" / "astro.mjs").is_file():
            return p
    return None


async def scenes(skills: Path, iso: str) -> tuple[list[dict] | None, str]:
    """The chart's scene commands for `iso` (scene.play, then any scene.queue), as the skill's script prints them:
    (commands, "") or (None, why not)."""
    node = shutil.which("node")
    if not node:
        return None, "no node on this machine"
    index = skills.parent / "packages" / "index.json"  # the catalog next to the skills, as the skill's own tests read it
    env = {**os.environ, **({"MOLTY_PKG_INDEX": str(index)} if index.is_file() else {})}
    try:
        p = await asyncio.create_subprocess_exec(node, str(skills / SKILL / "scripts" / "astro.mjs"), "chart", "--date", iso, "--dry-run",
                                                 stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=env)
        out, err = await asyncio.wait_for(p.communicate(), RUN_S)
    except (OSError, asyncio.TimeoutError) as e:
        return None, f"astro.mjs did not run: {type(e).__name__}"
    if p.returncode != 0:
        last = err.decode(errors="replace").strip().splitlines()
        return None, f"astro.mjs: {last[-1][:120] if last else f'exit {p.returncode}'}"
    cmds = []
    for line in out.decode(errors="replace").splitlines():
        if line.startswith("{"):
            with contextlib.suppress(ValueError):
                c = json.loads(line)
                if c.get("name") in SCENES and isinstance(c.get("args"), dict):
                    cmds.append({"name": c["name"], "args": c["args"]})
    return (cmds, "") if cmds and cmds[0]["name"] == "scene.play" else (None, "astro.mjs printed no scene")


def line(date: str, card: str, saved: bool = False) -> str:
    """Molty's one line with the chart, from the card: "June 3rd, 1990: your planets the day you were born.", or after
    saving the birthday "June 3rd, 1990: saved. Your planets the day you were born."."""
    return f"{date}: saved. {card[:1].upper()}{card[1:]}" if saved else f"{date}: {card}"
