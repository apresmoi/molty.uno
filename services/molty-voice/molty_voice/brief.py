"""The front's lines: the box composes every one of them; the realtime model only reads them aloud.

One place, on purpose (docs/AGENT-LINK.md "Voice front"). What was learned live, and why it is so:

- Dependable on the real provider: turn detection, the input transcript (when it is waited for),
  and READING ALOUD a given text out of band (`conversation: "none"`): word for word, every time.
- Not dependable: free generation with rules attached. Holding lines that must not answer, lengths,
  hand-off decisions, one output item, staying on script: each broke live, in a new way each time.
- So the box decides every turn from the person's words (small talk, a hum, or the agent's), and
  composes the line itself: a holding line from a template on the person's own words, small talk
  from a short table, "Mm-hm?" for a hum. It can never answer, claim or ramble: there is no
  generation. The agent's answers are read aloud as given, the "still on it" line too.
- An opener ("Mm,") rendered once per voice can play while the line is being made, so the first
  sound comes sooner; the line then follows without its first word.
- Inline [cues] are the device's: never spoken.
"""

from __future__ import annotations

import re

# The session's own instructions: the model never answers anything (every response is a read-aloud).
VOICE = "You are Molty's voice. You only read aloud, word for word, the text you are given. You never answer, add or comment."

READ_ALOUD = ("Read the user's message aloud, exactly as written, word for word, in a warm and natural spoken voice. "
              "Say nothing before it and nothing after it. Never change, add or drop a word, never comment on it, "
              "never answer it.")

_CUE = re.compile(r"\s*\[[^\]\n]{0,40}\]")


def spoken(text: str) -> str:
    """The words to say: inline [cues] (the device's moods and gestures) are never spoken."""
    return re.sub(r"\s{2,}", " ", _CUE.sub("", text)).strip()


def _phrases(heard: str) -> list[str]:
    return [p.strip() for p in re.split(r"[,.!?;:\u2014-]+", heard.lower().replace("\u2019", "'")) if p.strip()]


# ---------------- what the turn is: small talk, a hum, or the agent's ----------------

_KINDS = {
    "greeting": r"(?:hey|hi|hello|hiya|yo|good\s(?:morning|afternoon|evening))(?:\s(?:there|molty|malty|dude))?",
    "how": r"how(?:'s|\sis|\sare)?\s(?:it\sgoing|you(?:\sdoing)?|things|life)(?:\stoday)?|what'?s\sup|sup|you\sthere",
    "thanks": r"thanks?(?:\syou)?(?:\sso\smuch|\sa\slot)?|cheers",
    "bye": r"(?:ok(?:ay)?\s)?(?:bye(?:\sbye)?|goodbye|see\syou(?:\slater)?|good\snight|that'?s\sall|i'?m\sdone|never\s?mind)",
    "ack": r"ok(?:ay)?|alright|all\sright|cool|nice|great|good|perfect|sure|yes|yeah|yep|no|nope|right|got\sit|wow",
}
_KIND = [(k, re.compile(rf"(?:{p})(?:\s(?:molty|malty|dude))?")) for k, p in _KINDS.items()]
_HUM = re.compile(r"h+m+|hu+m+|u+m+|u+h+|m+(?:-?h+m+)?|mhm|uh-?huh|huh|oh|ah|ok(?:ay)?|hm+")
_IDENTITY = re.compile(r"\b(?:who are you|who is this|who's this|is this \w+|are you \w+|what are you|what's your name|what is your name)\b")


def is_hum(heard: str) -> bool:
    """A turn with no real words (a hum, a bare "okay"): not one that needs a sentence."""
    phrases = [p.strip() for p in re.split(r"[\s,.!?;:\u2014]+", heard.lower()) if p.strip()]
    return bool(phrases) and all(_HUM.fullmatch(p) for p in phrases)


def kinds(heard: str) -> list[str] | None:
    """The small talk kinds of a turn, in order ("hey, how are you?" -> greeting, how); None if any phrase is
    not small talk (then the turn is the agent's)."""
    out: list[str] = []
    for p in _phrases(heard):
        k = next((k for k, rx in _KIND if rx.fullmatch(p)), None)
        if k is None:
            return None
        if k not in out:
            out.append(k)
    return out


def answers_alone(heard: str) -> bool:
    """May the front answer this turn itself? Only when every phrase of it is small talk (empty: yes)."""
    return kinds(heard) is not None


def asks_identity(heard: str) -> bool:
    """"Is this Dude?", "who are you": the front answers it itself, from the agent's persona (only when it has one)."""
    t = heard.lower().replace("\u2019", "'")
    return bool(_IDENTITY.search(t)) and len(t.split()) <= 10


def is_goodbye(heard: str) -> bool:
    return kinds(heard) is not None and "bye" in (kinds(heard) or [])


# ---------------- composed lines ----------------

ACK = "Mm-hm?"
AGAIN = "Sorry, say that again?"
OPENER = "Mm,"  # played while the line is made: neutral for any turn (the line then follows without its first word)
BRIDGES = ("Ok, got it:", "Okay:", "Right:", "Got it:")
_SMALL_LINES = {
    "greeting": ("Hey!", "Hi there!", "Hey, good to hear you."),
    "how": ("All good here.", "Doing well, thanks.", "Good, thanks."),
    "thanks": ("Anytime.", "Sure thing.", "You're welcome."),
    "bye": ("Bye!", "See you.", "Bye for now."),
    "ack": ("Okay.", "Mm-hm.", "Sure."),
}
_HOLD = ("Okay, {o}, let me check.", "Checking {o}.", "One moment, {o}.")
_HOLD_NEUTRAL = ("Okay, let me check that.", "One moment, let me look.", "Let me check on that.")
_SWAP = {"my": "your", "me": "you", "i": "you", "i'm": "you're", "mine": "yours", "our": "your", "us": "you", "myself": "yourself"}
_TRIM = {"today", "now", "please", "again", "right", "the", "a", "an", "to", "for", "of", "is", "are", "and", "it", "that", "this"}
_NAME = re.compile(r"Your agent's name: ([^.\n]{1,40})\.")


def agent_name(persona: str) -> str:
    """The agent's paired name, as the relay puts it in front of the persona ("Your agent's name: Dude.")."""
    m = _NAME.search(persona or "")
    return m.group(1).strip() if m else ""


def _object(heard: str) -> str:
    """What the person asks about, in their words with the pronouns turned ("my calendar" -> "your calendar"), or ""."""
    t = heard.replace("\u2019", "'")
    for rx in (r"\b(?:my|our) ([a-z']+(?: [a-z']+)?)", r"\bthe ([a-z']+(?: [a-z']+)?)",
               r"\b(?:can|could|would|will) you (?:please )?([a-z']+(?: [a-z']+){0,2})", r"\bplease ([a-z']+(?: [a-z']+){0,2})"):
        m = re.search(rx, t, re.I)
        if not m:
            continue
        words = m.group(1).split()
        while words and words[-1].lower() in _TRIM:
            words.pop()
        if not words:
            continue
        head = m.group(0).split()[0].lower()
        phrase = " ".join(_SWAP.get(w.lower(), w) for w in words)
        return f"your {phrase}" if head in ("my", "our") else f"the {phrase}" if head == "the" else phrase
    return ""


def holding_line(heard: str, n: int = 0) -> str:
    """The front's line on the agent's turn: a template on the person's own words, never an answer by construction."""
    o = _object(heard)
    return _HOLD[n % len(_HOLD)].format(o=o) if o else _HOLD_NEUTRAL[n % len(_HOLD_NEUTRAL)]


def small_talk(heard: str, n: int = 0, persona: str = "") -> str:
    """The front's own line on small talk, from the table (at most two kinds), with the agent's name when it has one."""
    ks = kinds(heard) or ["ack"]
    name = agent_name(persona)
    if name and asks_identity(heard):
        return f"Yep, it's {name}."
    parts = [_SMALL_LINES[k][n % len(_SMALL_LINES[k])] for k in ks[:2]]
    if name and ks[0] == "greeting" and n % 2 == 0:
        parts[0] = f"Hey, {name} here."
    return " ".join(parts)


def after_opener(line: str) -> str:
    """The line as it follows the opener ("Mm,"): without a leading "Okay," / "One moment," that would double it."""
    rest = re.sub(r"^(?:okay|ok|one moment|hey|so),\s*", "", line, flags=re.I)
    return rest[:1].lower() + rest[1:] if rest else line


def still_line(heard: str, n: int = 0) -> str:
    """The "still on it" line, naming the task in the person's words when that is easy ("my calendar" -> "your calendar")."""
    o = _object(heard)
    if o:
        return (f"Still checking {o}.", f"Still on {o}, one moment.")[n % 2]
    return ("Still on it, one moment.", "Still checking, one moment.")[n % 2]


def read_aloud(text: str, bridge: str = "") -> str:
    """The text the front reads aloud: the bridge (a waiting answer), then the agent's words, cues stripped."""
    return f"{bridge} {spoken(text)}".strip()


# ---------------- checks (the box's own, and the rig's) ----------------

_CLAIM = re.compile(r"\b(?:i am|i'm|this is|it is|it's|i did|i have|i've|i can|i can't|yes|yep|no,|nope|that is|that's because|"
                    r"hand(?:ing)?\s+(?:that|it|this)?\s*(?:over|off)|pass(?:ing)?\s+(?:that|it|this)\s+on|over to)\b")
_CHECK = re.compile(r"\b(?:check|checking|look|looking|see|moment|sec|second|find|finding|on it|let me)\b")


def is_holding(said: str, heard: str = "") -> bool:
    """Is the front's line on a handed-off turn only a holding line? A let-me-check form or an echo of the request,
    and no answer-like claim ("I am", "this is", "yes") nor talk about handing it over, nor the same line twice."""
    t = said.lower().replace("\u2019", "'")
    parts = [p.strip() for p in re.split(r"[.!?]+", t) if p.strip()]
    if len(parts) != len(set(parts)):
        return False
    echo = {w for w in re.findall(r"[a-z']{4,}", heard.lower())} & set(re.findall(r"[a-z']{4,}", t))
    return not _CLAIM.search(t) and bool(_CHECK.search(t) or echo)


_NUM = {w: str(i) for i, w in enumerate("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen "
                                         "fifteen sixteen seventeen eighteen nineteen twenty".split())}
_STOP = set("that this with have from your what when they them then than there their about would could should into just "
            "also some been were will does dont youre its it's".split())


def _tokens(text: str) -> list[str]:
    words = re.findall(r"[A-Za-z0-9']+", spoken(text).replace("\u2019", "'"))
    return [_NUM.get(w.lower(), w.lower()) for w in words]


def faithful(asked: str, said: str) -> tuple[bool, list[str]]:
    """Did the front say the given words? Every number and name (a capitalized word) and nearly all content words
    (4+ letters) of `asked` must be in `said`; small wording differences pass. (ok, missing words)."""
    have = set(_tokens(said))
    raw = re.findall(r"[A-Za-z0-9']+", spoken(asked).replace("\u2019", "'"))
    must = {_NUM.get(w.lower(), w.lower()) for i, w in enumerate(raw) if w.isdigit() or w.lower() in _NUM or (i > 0 and w[:1].isupper())}
    content = {t for t in _tokens(asked) if len(t) >= 4 and t not in _STOP}
    missing = sorted((must | content) - have)
    ok = not (must - have) and len(content - have) <= len(content) // 10
    return ok, missing
