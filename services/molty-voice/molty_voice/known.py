"""What the talker knows about the person (MIND.md 4): the relay's front:known, plain text of KNOWN_MAX characters.

One fact a line, "Key: value." ("Birthday: 1990-06-03."). The box writes the facts it asks for (today the birthday,
a date only: no place, no time, so no houses and no ascendant), the agent may edit the whole text, every box that
connects gets it and every utterance carries it. Never a key, a token or a password (looks_secret: both ends refuse).
"""

from __future__ import annotations

import calendar
import datetime as dt
import re

KNOWN_MAX = 600

# the relay's own test (core/commands.ts looksSecret): by its words or its shape
_SECRET = re.compile(r"\b(?:pass(?:word|wd|code|phrase)|api[ _-]?key|secret|token|bearer|pin)\b|\bsk-\w{6,}|[A-Za-z0-9+/_=-]{24,}", re.I)


def looks_secret(text: str) -> bool:
    return bool(_SECRET.search(text))


def put(known: str, key: str, value: str) -> str:
    """`known` with the line "Key: value." in place of any earlier one, last; the oldest lines go past KNOWN_MAX. A
    value that looks like a secret is never kept: `known` comes back as it was."""
    line = f"{key}: {value.strip().rstrip('.')}."
    if looks_secret(line):
        return known
    lines = [x for x in known.splitlines() if x.strip() and not x.lower().startswith(key.lower() + ":")] + [line]
    while len("\n".join(lines)) > KNOWN_MAX and len(lines) > 1:
        lines.pop(0)
    return "\n".join(lines)[:KNOWN_MAX]


def birthday(known: str) -> str | None:
    """The birthday kept ("Birthday: 1990-06-03." -> "1990-06-03"), or None."""
    m = re.search(r"^birthday:\s*(\d{4}-\d{2}-\d{2})\b", known, re.I | re.M)
    return m.group(1) if m and _valid(*map(int, m.group(1).split("-"))) else None


_MONTHS = {m.lower(): i for i, m in enumerate(calendar.month_name) if m} | {m.lower(): i for i, m in enumerate(calendar.month_abbr) if m}
_M = r"(?P<m>" + "|".join(sorted(_MONTHS, key=len, reverse=True)) + r")\b\.?"
_D = r"(?P<d>\d{1,2})(?:st|nd|rd|th)?"
_Y = r"(?P<y>(?:19|20)\d{2})"
_DATES = [re.compile(rx, re.I) for rx in (rf"\b{_M}\s+{_D},?\s+(?:of\s+)?{_Y}\b", rf"\b{_D}\s+(?:of\s+)?{_M},?\s+{_Y}\b",
                                            r"\b(?P<y>(?:19|20)\d{2})-(?P<mm>\d{2})-(?P<d>\d{2})\b")]


def _valid(y: int, m: int, d: int) -> bool:
    try:
        return dt.date(1900, 1, 1) <= dt.date(y, m, d) <= dt.date.today()
    except ValueError:
        return False


def date_in(heard: str) -> str | None:
    """A whole date the person said ("June 3rd, 1990", "3 June 1990", "1990-06-03") as ISO, or None (no year, no
    such day, or in the future)."""
    for rx in _DATES:
        m = rx.search(heard.replace("’", "'"))
        if m:
            g = m.groupdict()
            y, d = int(g["y"]), int(g["d"])
            mo = int(g["mm"]) if g.get("mm") else _MONTHS[g["m"].lower()]
            return f"{y:04d}-{mo:02d}-{d:02d}" if _valid(y, mo, d) else None
    return None


_TELLS = re.compile(r"\b(?:my birthday is|my birthday's|i was born on|i was born|born on)\b", re.I)


def tells_birthday(heard: str) -> str | None:
    """"My birthday is June 3rd, 1990", "I was born on 3 June 1990": the date, else None."""
    return date_in(heard) if _TELLS.search(heard.replace("’", "'")) and len(heard.split()) <= 14 else None


def spoken(iso: str) -> str:
    """"1990-06-03" -> "June 3rd, 1990"."""
    y, m, d = map(int, iso.split("-"))
    nth = "th" if 10 <= d % 100 <= 20 else {1: "st", 2: "nd", 3: "rd"}.get(d % 10, "th")
    return f"{calendar.month_name[m]} {d}{nth}, {y}"


def saved(iso: str) -> str:
    """The composed confirm: "June 3rd, 1990: saved."."""
    return f"{spoken(iso)}: saved."


ASK_BIRTHDAY = "Sure, what's your birthday? The date is enough."
