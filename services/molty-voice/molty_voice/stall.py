"""The staged wait (config realtime_stall "staged"): what Molty says while the agent works on a turn the front handed off.

The front's holding line is the first move (brief.holding_line). Then, timed from the end of the person's turn
(config realtime_stall_moves_s, realtime_stall_honest_s), at most:
  - one or two moves, each a different kind, never the kind said last (across turns too):
      reflect  a word of theirs back ("Saturday afternoon picnic with your sister, got it.")
      ask      one focused question about what they said ("Just to be sure, do you mean the work calendar?"): the
               person may answer; the answer goes to the agent with the turn (relay: utterance front.adds_to)
      remark   it is still thinking ("Still thinking about the weekend weather.")
      aside    a short word on the matter itself ("Your calendar, worth getting right.")
    drawn from the prefill brain (the haru engine's model, an answer prefix per kind: `PREFIX`) when it gives a clean
    line, else a template on their own words (`template`); a kind with neither is skipped;
  - one honest line ("Still waiting on the agent."), then quiet until the answer.
Every line is checked (`clean`): no name or number nobody said, no "I don't know", no hand-over talk, none said before.
Nothing here is timed or sent: realtime.py (`RealtimeFront._stall_loop`) does that.
"""

from __future__ import annotations

import re

from . import brief, prefill

KINDS = ("reflect", "ask", "remark", "aside")
# the prefill model's answer, begun (prefill.ask `prefix`): it goes on in its own trained voice, grounded on their words
PREFIX = {"reflect": "SELF\n", "ask": "SELF\nJust to be sure, do you", "remark": "SELF\nStill thinking"}
MAX_WORDS = 16
_ASK_BAD = re.compile(r"\b(?:want me to|should i|shall i|do you want me|look (?:it|that) up|check)\b", re.I)
_HANDOVER = re.compile(r"\b(?:let me|i'll|i will|i'm (?:looking|checking|planning)|looking|checking|one moment|hang on|hold on)\b", re.I)
_REMARKS = ("Still thinking about it, just to be sure.", "Hm, still working it through.", "Still on it, I want to get this right.")
_HONEST = ("Still waiting on the agent.", "Still waiting on the agent, sorry it's slow.")
_HONEST_ACK = ("The agent's still on it.", "The agent's still working on it, hang on.")
_GOT_IT = ("Got it, thanks.", "Okay, noted.", "Thanks, that helps.")


def _cap(s: str) -> str:
    return s[:1].upper() + s[1:]


def template(kind: str, heard: str, n: int = 0) -> str:
    """A line made from their own words only (grounded by construction), or "" when this kind has none."""
    o = brief._object(heard)
    if kind == "reflect" and o:
        return (f"{_cap(o)}, got it.", f"Mm, {o}.")[n % 2]
    if kind == "remark":
        return f"Still thinking about {o}, just to be sure." if o and n % 2 else _REMARKS[n % len(_REMARKS)]
    if kind == "aside" and o:
        return (f"{_cap(o)}, worth getting right.", f"Mm, {o}. Good one to check.")[n % 2]
    return ""


def honest(acked: bool, n: int = 0) -> str:
    """The one honest line past the moves: the agent acknowledged the turn (a progress line came), or nothing yet."""
    return (_HONEST_ACK if acked else _HONEST)[n % 2]


def got_it(n: int = 0) -> str:
    """Molty's line when the person answered its question while it waits (the turn stays the agent's)."""
    return _GOT_IT[n % len(_GOT_IT)]


def _content(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z']{4,}", text.lower()) if w not in brief._STOP}


def clean(kind: str, line: str, heard: str, known: str = "", said: list[str] | tuple[str, ...] = ()) -> str:
    """A model's line for this kind as Molty may say it (its cues kept: one a sentence, Molty's own), or "" when it is
    not one: too long, a "don't know", a name or number nobody said, a hand-over or progress line (the holding line's
    job), a question that is no question or asks leave to do the work, a reflection with none of their words, or a line
    said before (`said`)."""
    line = prefill.line(line or "")
    text = prefill.spoken(line)
    if not text or len(text.split()) > MAX_WORDS or brief.doesnt_know(text) or brief.invented(text, f"{known} {heard}"):
        return ""
    if any(brief.same_line(text, x) for x in said if x):
        return ""
    if kind == "ask" and (not text.endswith("?") or _ASK_BAD.search(text)):
        return ""
    if kind != "ask" and text.endswith("?"):
        return ""
    if kind in ("reflect", "aside") and (_HANDOVER.search(text) or not _content(text) & _content(heard)):
        return ""
    if kind == "remark" and _HANDOVER.search(text):
        return ""
    return line


def order(n: int, last: str, moves: int, ask: bool = True) -> list[str]:
    """The kinds to try for this turn's moves, in order: KINDS rotated by the turn's number `n`, never the kind said
    last first, "ask" only as the first move (its answer needs the time), or not at all (`ask` False)."""
    ks = [k for k in KINDS[n % len(KINDS):] + KINDS[:n % len(KINDS)] if ask or k != "ask"]
    if ks and ks[0] == last:
        ks = ks[1:] + ks[:1]
    return ks if moves else []


def pick(kinds: list[str], last: str, lines: dict[str, str], first: bool) -> tuple[str, str]:
    """This move's (kind, line): the first kind in `kinds` with a line, not `last`, "ask" only as the first move."""
    for k in kinds:
        if k != last and (first or k != "ask") and lines.get(k):
            return k, lines[k]
    return "", ""
