"""The prefiller's one prompt format, its output grammar and the checks every tool here shares (the trainer reads
SYSTEM from the dataset's system.txt).

One model, one prompt: a fixed SYSTEM (cached), then the background the box already gives (name, body, persona,
standing rules, fresh facts as the agent's, known, cards, recent agent lines, the conversation), then MODE and the
person's words. Two modes:

- MODE: turn  (the turn ended)  ->  line 1 the decision, exactly brief.CLASSIFY's grammar (SELF, RULE, KNOW, or
  "AGENT: <topic>"); line 2, for SELF and AGENT only, the line Molty says now (inline [cues] allowed).
- MODE: pause (a pause inside their turn, the words so far)  ->  "-" (say nothing) or "BC: <sound>".
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
# The format itself lives with the box that sends it (molty_voice/prefill.py, config haru_brain "prefill")
from molty_voice.prefill import (ACTIONS, BC_SOUNDS, CLASSES, CUE, EMOTES, MOODS, SYSTEM, background, cues, parse,  # noqa: E402,F401
                                 sentences, spoken, user)

# Every name the device accepts (moods + actions), for the validity check
DEVICE_CUES = set(EMOTES) | {"idle", "listening", "speaking", "glance_left", "glance_right", "blink", "wobble", "stretch",
                             "inspect", "paddle"}
STALLS = ("answer", "ack", "reflect", "question", "handover")


def target(ex: dict) -> str:
    if ex["mode"] == "pause":
        return f"BC: {ex['bc']}" if ex.get("bc") else "-"
    head = ex["cls"] + (f": {ex['topic']}" if ex["cls"] == "AGENT" and ex.get("topic") else "")
    return head + (f"\n{ex['line']}" if ex["cls"] in ("SELF", "AGENT") and ex.get("line") else "")


def emote_ok(line: str) -> bool:
    """Every cue a device name from EMOTES, at most one a sentence."""
    if not cues(line):
        return True
    if any(c not in EMOTES for c in cues(line)):
        return False
    return all(len(CUE.findall(s)) <= 1 for s in sentences(line))
