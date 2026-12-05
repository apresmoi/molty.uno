"""The prefill brain (config haru_brain "prefill"; research/prefill/README.md): one small fine-tuned model in place of the
haru engine's decision and talker calls. Its prompt format exactly as it was trained (research/prefill/fmt.py imports
it from here): a fixed SYSTEM (cached), then the background the box already gives, then MODE and the person's words.

- MODE: turn  (the turn ended, or the words so far for the early decision)  ->  line 1 the decision in brief.CLASSIFY's
  grammar (SELF, RULE, KNOW, or "AGENT: <topic>"); line 2, for SELF and AGENT, the line to say (inline [cues] allowed).
- MODE: pause (a pause inside their turn, the words so far)  ->  "-" (say nothing) or "BC: <sound>".

Its output is read defensively (`parse`, `line`, `sound`): a broken decision is the agent's turn, a cue that is not one
of Molty's is dropped, a long line is cut at a sentence, a pause with no clean sound is silence.
"""

from __future__ import annotations

import re

from . import brief

SYSTEM = (
    "You are Molty's quick voice: you hold the conversation while the slow agent behind you thinks. Read the background, "
    "then the person's words.\n"
    "MODE: turn (they finished). Line 1, the route, one of: SELF (about you or this talk: who or what you are, your mood, "
    "body, voice, how you talk or listen, a remark on you, small talk, a greeting, thanks, a goodbye, what you or your "
    "skills can do, or what the background answers outright), AGENT: <1 to 4 of their words naming the topic> (anything "
    "else: a request, facts about the world, memory or the past, their data, anything you would have to say \"I don't "
    "know\" to; when unsure, AGENT), RULE (a standing rule for how to talk to them from now on), KNOW (they tell their "
    "birthday with its year). Line 2, only after SELF or AGENT: what you say now, one or two short sentences, under 25 "
    "words. SELF: answer from the background or their words only, or acknowledge, reflect a word they used, or ask one "
    "focused question about what they said. AGENT: hand over cleanly (\"let me look\", naming their topic), never an "
    "answer. Never invent a fact, a doing, a number or a name; never start with \"I don't know\"; never repeat their "
    "sentence back; never break a standing rule. At most one [cue] a sentence, from: "
    "[happy] [sleepy] [surprised] [thinking] [working] [nod] [shake_head] [bounce] [wiggle] [peek] [look_up] [yawn].\n"
    "MODE: pause (they are still talking; these are their words so far). Output - (say nothing: the usual answer) or "
    "BC: <one short listener sound> (mhm, mm, right, yeah, okay, oh, ah, wow, oh no, makes sense, or one key word of "
    "theirs) only where a good listener would make one: a clause ended, they told something with feeling, or they "
    "check you follow. Never mid-phrase, never at a question to you, never two close together."
)

# The talk protocol's names (skills/molty/references/api.md "Gestures: act and inline cues"), the subset that fits a
# spoken line. ("tilt" is not one of Molty's cues.)
MOODS = ("happy", "sleepy", "surprised", "thinking", "working")
ACTIONS = ("nod", "shake_head", "bounce", "wiggle", "peek", "look_up", "yawn")
EMOTES = MOODS + ACTIONS
BC_SOUNDS = ("mhm", "mm", "mm-hm", "right", "yeah", "okay", "oh", "ah", "wow", "oh no", "makes sense", "uh-huh", "yep")
CLASSES = ("SELF", "AGENT", "RULE", "KNOW")
MAX_WORDS, MAX_SENTENCES = 25, 2  # a line as trained: one or two sentences under 25 words
TOKENS = {"turn": 64, "pause": 8}  # (the Modelfile's num_predict is 64)


def context(name: str, persona: str, facts: str, lines: list[str], turns: list, body: str = "", cards: str = "",
            known: str = "", rules: list[str] | None = None) -> dict:
    """The background as the front keeps it (realtime.py), in the trained format's fields."""
    return {"name": name or "(unknown)", "persona": persona, "facts": facts, "said": list(lines), "convo": [list(t) for t in turns],
            "body": body, "cards": cards, "known": known, "rules": list(rules or [])}


def background(bg: dict, convo: list) -> str:
    """The background block, in the box's cache order (what rarely changes first)."""
    rules = bg.get("rules") or []
    conv = "\n".join(f"Person: {h}\nMolty: {s}" for h, s in convo[-4:]) or "(none)"
    return (f"WHO: {bg['name']}\nBODY: {bg.get('body') or '(none)'}\nCARDS: {bg.get('cards') or '(none)'}\n"
            f"PERSONA: {bg.get('persona') or '(none)'}\n"
            f"RULES: {' | '.join(rules) if rules else '(none)'}\nFACTS: {bg.get('facts') or '(none)'}\n"
            f"KNOWN: {bg.get('known') or '(none)'}\nSAID: {' | '.join((bg.get('said') or [])[-6:]) or '(none)'}\n"
            f"CONVERSATION:\n{conv}")


def user(bg: dict, convo: list, mode: str, heard: str) -> str:
    return f"{background(bg, convo)}\nMODE: {mode}\nTHE PERSON NOW: {heard}"


def prompt(bg: dict, mode: str, heard: str) -> str:
    """The box's user message: the agent's fresh facts only on a turn that asks what it is doing (brief.asks_doings, as the
    talker's: live 2026-11-30, "what's up?" got the agent's days-old doing as Molty's own)."""
    bg = {**context("", "", "", [], []), **(bg or {})}
    if not brief.asks_doings(heard):
        bg["facts"] = ""
    return user(bg, bg.get("convo") or [], mode, heard)


_HEAD = re.compile(r"^\s*(SELF|RULE|KNOW|AGENT)\s*(?::\s*(.{1,80}?))?\s*\.?\s*$")


def parse(mode: str, out: str) -> dict:
    """A model's output, read leniently (a thinking block or blank lines dropped): {cls, topic, line} or {bc}; `ok` False
    when the grammar is broken."""
    out = re.sub(r"<think>.*?</think>", "", out or "", flags=re.S).strip()
    lines = [x.strip() for x in out.splitlines() if x.strip()]
    if mode == "pause":
        first = lines[0] if lines else ""
        if first in ("-", "", "(nothing)"):
            return {"ok": first == "-", "bc": ""}
        m = re.match(r"^BC:\s*(.{1,30})$", first)
        return {"ok": bool(m), "bc": (m.group(1).strip().strip(".!").lower() if m else first[:30].lower())}
    m = _HEAD.match(lines[0]) if lines else None
    if not m:
        return {"ok": False, "cls": "AGENT", "topic": "", "line": ""}
    return {"ok": True, "cls": m.group(1), "topic": (m.group(2) or "").strip(), "line": lines[1] if len(lines) > 1 else ""}


CUE = re.compile(r"\[([^\]\n]{0,40})\]")


def cues(line: str) -> list[str]:
    return [c.strip().lower().replace(" ", "_").replace("-", "_") for c in CUE.findall(line)]


def spoken(line: str) -> str:
    return re.sub(r"\s{2,}", " ", CUE.sub("", line)).strip()


def sentences(line: str) -> list[str]:
    return [s for s in re.split(r"(?<=[.!?])\s+", line.strip()) if s.strip()]


def head(p: dict) -> str:
    """The decision's line for the front (brief.decision reads it): a broken one is the agent's turn."""
    if not p.get("ok"):
        return "AGENT"
    return p["cls"] + (f": {p['topic']}" if p["cls"] == "AGENT" and p.get("topic") else "")


def line(text: str) -> str:
    """The line as Molty may say it: a cue that is not one of Molty's dropped (and a second one in a sentence), cut after
    MAX_SENTENCES sentences or at the last sentence end within MAX_WORDS words (a first sentence longer than that: at the
    word, with a full stop)."""
    out, words, segs = [], 0, []
    for s in sentences(text or ""):  # a cue after a sentence's end is that sentence's ("Let me look. [working]")
        if segs and not spoken(s):
            segs[-1] += " " + s
        else:
            segs.append(s)
    for s in segs:
        seen = False

        def keep(m: re.Match) -> str:
            nonlocal seen
            name = m.group(1).strip().lower().replace(" ", "_").replace("-", "_")
            if name not in EMOTES or seen:
                return ""
            seen = True
            return f"[{name}]"

        s = re.sub(r"\s+([.,!?;:])", r"\1", re.sub(r"\s{2,}", " ", CUE.sub(keep, s))).strip()  # (no gap where a cue went)
        n = len(spoken(s).split())
        if not n:
            continue
        if out and (len(out) >= MAX_SENTENCES or words + n > MAX_WORDS):
            break
        if words + n > MAX_WORDS:  # the first sentence alone is too long: cut at the word
            ws, k, cut = s.split(), 0, []
            for w in ws:
                k += bool(spoken(w))
                if k > MAX_WORDS:
                    break
                cut.append(w)
            s = " ".join(cut).rstrip(",;:-") + "."
        out.append(s)
        words += n
    return " ".join(out)


def marks(text: str) -> list[list]:
    """The line's cues as [word index in its spoken words, name] (the relay's say marks), for the log."""
    out, k = [], 0
    for tok in re.split(r"(\[[^\]\n]{0,40}\])", text or ""):
        if CUE.fullmatch(tok):
            out.append([k, tok[1:-1]])
        else:
            k += len(tok.split())
    return out


def sound(p: dict, banned: set[str] = frozenset()) -> str:
    """A pause's sound, or "" (silence): one or two plain words, never one of the person's banned words."""
    s = (p.get("bc") or "").strip().strip(".!?,\"'").lower()
    ws = re.findall(r"[a-z']+", s)
    if not p.get("ok") or not s or not ws or len(ws) > 2 or not re.fullmatch(r"[a-z' -]{1,20}", s) or set(ws) & set(banned):
        return ""
    return s


def ask(llm, bg: dict, mode: str, heard: str, prefix: str = "") -> tuple[dict, int]:
    """One call of the prefill model on the person's words (the haru engine's Ollama): the parsed answer (its raw text as
    `out`) and the call's ms. `prefix`: the answer's start, continued ("SELF\n": its line for a turn the front gave the
    talker; Ollama returns the answer with or without the prefix, read either way)."""
    out, ms = llm.chat(SYSTEM, prompt(bg, mode, heard), TOKENS[mode], prefix)
    p = parse(mode, out)
    if prefix and not p["ok"]:  # (the continuation alone)
        out = prefix + out
        p = parse(mode, out)
    return p | {"out": out}, ms
