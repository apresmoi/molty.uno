"""Manners memory (MIND.md 2): the standing rules the person gives in conversation, kept and kept to.

A rule is one plain sentence in their words ("stop saying you are a cat unless I ask", "shorter", "call me Juan"),
at most RULE_MAX characters, at most RULES of them (a new one past that drops the oldest). Where the box can tell,
a rule has a checkable part: the words never to say ("cat") and its exception ("unless I ask": a turn that asks
about it). The relay keeps the list per device (front:manners); the talker has it in every session's instructions;
the box scans every line before it sounds and cuts one that says a banned word outside the exception.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

RULES, RULE_MAX = 12, 100

# a standing rule, by its words alone: how to talk, or how to treat the person, from now on
_RULE = re.compile(r"\b(?:from now on|stop (?:saying|calling|talking about|mentioning)|don'?t (?:ever )?(?:say|call|mention|talk about)|"
                   r"never (?:say|call|mention|talk about)|no more \w+|call me \w+|you can (?:swear|curse))\b", re.I)
_FORGET = re.compile(r"\bforget (?:that|the|this|my) rule\b|\bforget (?:the rule about|what i said about)\b|\bdrop (?:that|the) rule\b", re.I)
# the checkable part: what is never to be said, up to its exception
_BAN = re.compile(r"\b(?:stop (?:saying|talking about|mentioning)|don'?t (?:ever )?(?:say|mention|talk about)|never (?:say|mention|talk about)|"
                  r"no more)\s+(?P<what>.+?)(?:\s+(?P<unless>unless|except|until)\b.*)?[.!?]*$", re.I)
_SKIP = set("you your you're youre are is am be a an the that this it its i i'm me my that's about of to so any more always ever "
            "again talk talking say saying stuff things thing".split())


@dataclass
class Rule:
    text: str
    banned: list[str] = field(default_factory=list)  # words never said, the checkable part ("cat")
    unless: bool = False  # ...but said when the person asks about them


def parse(text: str) -> Rule:
    t = text.strip()[:RULE_MAX]
    m = _BAN.search(t.lower().replace("’", "'"))
    banned = [w for w in re.findall(r"[a-z']+", m.group("what")) if w not in _SKIP and len(w) > 2] if m else []
    return Rule(t, banned, bool(m and m.group("unless")))


def is_rule(heard: str) -> bool:
    return bool(_RULE.search(heard)) and len(heard.split()) <= 20


# what a rule says, once its trigger and the fillers around it are gone ("Ok, from now on..." says nothing)
_FILLER = set("ok okay so um uh well and then now please just yeah right alright".split())
ASK_BODY = "From now on what?"


def has_body(heard: str) -> bool:
    """A rule needs a body, a verb phrase past its trigger: "from now on, be shorter" has one; "Ok, from now on..."
    (live 2026-11-29: the audio cut) has none, and is asked about instead (ASK_BODY), never saved."""
    rest = re.sub(r"\bfrom now on\b", " ", heard.lower().replace("\u2019", "'"))
    return any(w not in _FILLER for w in re.findall(r"[a-z']+", rest))


_CUT = set("to the a an and or of that this my your if but so with for".split())


def is_clean(heard: str) -> bool:
    """A rule worth keeping: an explicit standing instruction (is_rule's triggers) with a body, at most 12 words past
    its trigger, and not cut off ("... maybe try to"). A complaint or an opinion ("that is the worst sentence you
    could have said") is never one (live 2026-11-29: saved verbatim and read back for 7 s): the talker answers it."""
    t = heard.lower().replace("\u2019", "'").strip()
    words = re.findall(r"[a-z']+", t)
    return (is_rule(heard) and has_body(heard) and len(words) <= 16 and not t.endswith(("...", "\u2026"))
            and (words[-1] if words else "") not in _CUT)


def is_forget(heard: str) -> bool:
    return bool(_FORGET.search(heard))


_SWAP = {"i": "you", "me": "you", "my": "your", "mine": "yours", "you": "I", "your": "my", "yours": "mine", "you're": "I'm",
         "i'm": "you're", "myself": "yourself", "yourself": "myself", "you are": "I'm", "i am": "you're"}
_PRONOUN = re.compile(r"\b(?:you are|i am|i'm|you're|myself|yourself|mine|yours|me|my|your|you|i)\b", re.I)
# the rule as Molty takes it on: "stop saying X" -> "I won't say X", "call me X" -> "I'll call you X"
_TAKE = ((r"^(?:please\s+)?(?:from now on,?\s*)?", ""), (r"^stop (saying|calling|talking about|mentioning)\b",
         lambda m: "I won't " + {"saying": "say", "calling": "call", "talking about": "talk about", "mentioning": "mention"}[m.group(1)]),
         (r"^don'?t (?:ever )?(say|call|mention|talk about)\b", r"I won't \1"), (r"^never (say|call|mention|talk about)\b", r"I'll never \1"),
         (r"^call me\b", "I'll call you"), (r"^be (\w+)", r"I'll be \1"), (r"^you can\b", "I can"))


def mirror(text: str) -> str:
    """The rule as Molty says it back, in its own voice: "stop saying you are a cat unless I ask" -> "I won't say I'm a cat
    unless you ask"; the person's "I" is "you", their "you" is "I"."""
    t = text.strip().rstrip(".!?")
    head = ""
    for rx, to in _TAKE:
        m = re.match(rx, t, re.I)
        if m:
            head, t = (head + m.expand(to) if isinstance(to, str) else head + to(m)), t[m.end():]
    rest = _PRONOUN.sub(lambda m: _SWAP[m.group(0).lower()], t)
    out = (head + rest).strip()
    return out[:1].lower() + out[1:] if not out.startswith("I") else out


def gist(rule: str) -> str:
    """The rule in at most 8 words, never the sentence echoed: "no cat talk unless you ask", "I'll call you Juan"."""
    r = parse(rule)
    if r.banned:
        return f"no {' '.join(r.banned[:2])} talk" + (" unless you ask" if r.unless else "")
    said = mirror(rule).split()
    return " ".join(said) if len(said) <= 8 else "your rule, noted"


def confirm(rule: str, dropped: str | None = None) -> str:
    """The composed confirm line: the rule's gist, and the oldest one it pushed out, if any."""
    return f"Okay, from now on: {gist(rule)}." + (f" I let go of: {gist(dropped)}." if dropped else "")


def forgot(rule: str | None) -> str:
    return f"Okay, forgotten: {gist(rule)}." if rule else "There's no rule to forget."


def add(rules: list[str], text: str) -> tuple[list[str], str | None]:
    """The list with the new rule last (a repeat replaces itself), and the oldest one dropped past RULES."""
    t = text.strip()[:RULE_MAX]
    out = [r for r in rules if r.lower() != t.lower()] + [t]
    return out[-RULES:], (out[0] if len(out) > RULES else None)


def remove(rules: list[str], heard: str) -> tuple[list[str], str | None]:
    """The rule "forget the rule about X" names (its words), else the newest one."""
    words = set(re.findall(r"[a-z']{3,}", heard.lower())) - _SKIP - {"forget", "rule", "drop", "said", "what"}
    best = max(rules, key=lambda r: len(words & set(re.findall(r"[a-z']+", r.lower()))), default=None)
    gone = best if best and words & set(re.findall(r"[a-z']+", best.lower())) else (rules[-1] if rules else None)
    return [r for r in rules if r != gone], gone


def cut(rules: list[str], line: str, heard: str, asked_body: bool = False) -> str | None:
    """The first banned word `line` says (None: it may sound): a rule with an exception lets it through on a turn that
    asks about it (its words, or the body when asked what or where Molty is)."""
    said = set(re.findall(r"[a-z']+", line.lower()))
    asked = set(re.findall(r"[a-z']+", heard.lower()))
    for r in map(parse, rules):
        for w in r.banned:
            if w in said and not (r.unless and (w in asked or asked_body)):
                return w
    return None


def instructions(rules: list[str]) -> str:
    return ("\nThe person's standing rules, every one kept, always:\n" + "\n".join(f"- {r}" for r in rules)) if rules else ""
