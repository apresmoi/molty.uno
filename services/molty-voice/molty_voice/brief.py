"""The front: a fast TALKER that speaks for the agent, and the lines the box composes for it.

One place, on purpose (docs/AGENT-LINK.md "Voice front"). What was learned live, and the design:

- Dependable on the real provider: turn detection, the input transcript (when it is waited for),
  READING ALOUD a given text out of band (word for word), and a short text-only answer.
- Not dependable: free generation with rules attached (a holding line that must not answer, a
  hand-off decided by the model while it speaks). So a turn is DECIDED FIRST, with judgement, by
  one small text-only request (CLASSIFY: `SELF` or `AGENT: <their words>`), checked mechanically.
- SELF: the talker answers in the conversation as the agent (TALKER: its name, persona, fresh
  facts, its recent lines, the conversation), one or two short sentences. This is the chat
  supervisor pattern (openai-realtime-agents "chatSupervisor"): the realtime agent handles greetings
  and chit-chat itself and defers the rest; there the model decides by tool call with an allow list,
  a filler before every hand-off and the supervisor's answer read verbatim; here the deciding is a
  separate text request the box validates, and the filler is composed by the box (never generated),
  so neither can drift. As in "talker reasoner", the talker always has the latest beliefs the slower
  reasoner (the agent) wrote: every line the agent sends is kept as background, with no cooperation
  from the agent needed.
- AGENT: a holding line composed by the box from the classifier's topic words, read aloud; the
  agent's answer is read aloud after a bridge, then known to the talker.
- Inline [cues] are the device's: never spoken.
"""

from __future__ import annotations

import re

def talker(name: str, persona: str, facts: str, lines: list[str], body: str = "", cards: str = "", known: str = "") -> str:
    """The talker's session instructions: who it speaks for (the relay's pairing record), how that agent talks (its
    own recent lines, as examples), and what it knows: background, never recited. Live (run 9), loose rules gave a
    generic assistant ("I'm here and ready to help ... let's dig in together"): these are hard and concrete."""
    who = name or "the person's agent"
    out = (f"You are {who}, talking with the person, in the first person; {who} thinks slowly in the background and "
           f"you are its quick voice.\n"
           f"Rules, without exception: ONE short sentence, at most 12 words. Never offer help, never ask what they want "
           f"to talk about, never ask a question back, never say you are an assistant, an AI, a model or a voice. Never "
           f"invent a fact about yourself, the person or the world, a result, a number, a date or a promise. Never mention "
           f"a body, a device, a screen, a desk or being an animal unless they ask what or where you are. Sound like "
           f"{who}'s own lines below when there are any, else plain, warm and dry. No lists, no emoji.")
    style = [x.split(", answered: ", 1)[-1] for x in lines][-4:]
    if style:
        out += f"\n{who} talks like this (its own recent lines; match the tone, never repeat them):\n" + "\n".join(f"- {x}" for x in style)
    if persona:
        out += f"\nWho {who} is, in its own words: {persona}"
    if body:
        out += f"\nYour body, only when they ask what or where you are: {body}"
    if cards:
        out += ("\nWhat you and your skills do (answer \"what can you do\" or \"how do I use it\" from this alone, every name "
                f"and number in your answer from it; anything deeper is {who}'s):\n{cards}")
    if facts:
        out += f"\nFresh facts: {facts}"
    if known:
        out += f"\nWhat you know about the person (theirs: never recite it, use it when it answers them):\n{known}"
    if lines:
        out += f"\nWhat {who} said lately, with what it answered (background, never recite):\n" + "\n".join(f"- {x}" for x in lines)
    return out


# A SELF reply after the opener ("Mm," already sounded, while the turn was decided): it continues that sentence.
AFTER_OPENER = ("\nYou already said \"Mm,\" aloud: go straight on with the rest of the sentence, lower case. Never begin with "
                "Mm, Hmm, Mm-hm, Uh or any other interjection: your first word is a real word.")
# ...and when it begins with one all the same (live 2026-11-28: "Mm, Mm, okay, I hear you"), the box drops it, sound and word.
INTERJECTION = re.compile(r"^(?:m+|h?m+|hm+|mm-?hm+|uh+|um+|ah+|oh)[,.!?]*$", re.I)


CLASSIFY = ("You route one turn of a spoken conversation for a voice assistant. Output exactly one line and nothing else: "
            "SELF, RULE, KNOW, or AGENT: followed by a short noun phrase of 1 to 4 words naming what they asked about, in the person's own "
            "words (never the question itself, never a verb or a question word first).\n"
            "SELF only for: a greeting, chit-chat, thanks, a goodbye, a question about who or how the assistant is (it is WHO), "
            "a remark about how the assistant itself talks or listens (it was cut off, it repeats, it should be smarter), "
            "what the assistant or its skills can do and how to use them (CARDS), "
            "or what WHO, FACTS, CARDS, KNOWN, SAID or CONVERSATION below answer outright.\n"
            "RULE when they set a standing rule for how to talk to or treat them from now on (stop saying something, call them "
            "something, be shorter, you can swear).\n"
            "KNOW when they tell you their birthday, a whole date with its year (it is kept).\n"
            "AGENT for everything else, and always for: memory or the past (what they asked, said, told or wanted to remember "
            "before), the person's own data (calendar, mail, messages, files, schedule, accounts), a reminder, a tool, an action, "
            "a judgement that should be the agent's, and anything whose honest SELF answer would be \"I don't know\", \"I don't "
            "remember\" or \"I can't\". When unsure: AGENT.\n"
            "Examples:\n"
            "how is it going? -> SELF\n"
            "who are you? -> SELF\n"
            "stop saying you are a cat unless I ask -> RULE\n"
            "you should be smarter, my audio cut -> SELF\n"
            "that was the worst sentence you could have said -> SELF\n"
            "may we try what? (right after Molty said \"maybe try to\") -> SELF\n"
            "my birthday is June 3rd, 1990 -> KNOW\n"
            "what does Mars in Leo mean this month? -> AGENT: Mars in Leo\n"
            "what is on my calendar today? -> AGENT: my calendar\n"
            "thanks, and what was the last thing I asked you to remember? -> AGENT: the last thing\n"
            "it seems that you are speaking twice -> AGENT: speaking twice\n"
            "did I get any email from Ana? -> AGENT: email from Ana\n"
            "do you remember what I told you yesterday? -> AGENT: yesterday")
_DECISION = re.compile(r"^\s*(SELF|RULE|KNOW|AGENT)\s*(?::\s*(.{1,80}?))?\s*\.?\s*$")


def classify_input(name: str, persona: str, facts: str, lines: list[str], turns: list[tuple[str, str]], heard: str, cards: str = "",
                   known: str = "") -> str:
    who = name or "(unknown)"
    convo = "\n".join(f"Person: {h}\nMolty: {s}" for h, s in turns[-4:]) or "(none)"
    return (f"WHO: {who}. {persona or ''}\nFACTS: {facts or '(none)'}\nCARDS: {cards or '(none)'}\nKNOWN: {known or '(none)'}\n"
            f"SAID: {' | '.join(lines[-6:]) or '(none)'}\n"
            f"CONVERSATION:\n{convo}\nTHE PERSON NOW: {heard}")


def decision(out: str, heard: str) -> tuple[str, str]:
    """The classifier's line, checked: ("self" | "rule" | "know", "") or ("agent", topic). Anything else, or a topic with a word the
    person did not say, is the agent's turn with no topic (a neutral holding line)."""
    m = _DECISION.match(out.strip().splitlines()[0] if out.strip() else "")
    if not m:
        return "agent", ""
    if m.group(1) in ("SELF", "RULE", "KNOW"):
        return m.group(1).lower(), ""  # (a rule, a date: saved from the person's own words, the turn's, never the model's)
    said = set(re.findall(r"[a-z0-9']+", heard.lower().replace("\u2019", "'")))
    # its head before any parenthesis or list ("job positions (BlackForest, PrimeIntelX, ...)" -> "job positions")
    head = re.split(r"[(\[:;,]", m.group(2) or "")[0]
    words = re.findall(r"[a-z0-9']+", head.lower().replace("\u2019", "'"))
    # a short noun phrase whose head noun they said: never the question ("what is on my calendar today"), a verb or
    # "it seems"; every other word theirs too, or a plain lower-case word of the classifier's ("job positions")
    plain = all(w.lower() in said or (w.isalpha() and w.islower() and w not in _NOT_FIRST) for w in re.findall(r"[A-Za-z0-9']+", head))
    ok = words and len(words) <= 4 and words[-1] in said and plain and words[0] not in _NOT_FIRST
    case = {w.lower(): w for w in re.findall(r"[A-Za-z0-9']+", heard.replace("\u2019", "'"))}  # "FPS" as they said it
    if not ok:
        return "agent", ""
    topic = " ".join(_SWAP.get(w, case.get(w, w)) for w in words)
    bare = words[0] not in _DETERMINERS and words[-1].endswith("s") and not words[0].endswith("ing")
    return "agent", f"the {topic}" if bare and len(words) > 1 else topic  # "the job positions", never "job positions" bare


_DETERMINERS = {"the", "a", "an", "my", "your", "our", "his", "her", "their", "some", "any", "this", "that", "these", "those"}
_NOT_FIRST = set("what when where who whom whose which why how is are was were do does did can could will would should shall "
                 "it there please tell show check find remind give get make let seems seem i you".split())
# Plainly the agent's, from the words alone (no need to ask): memory, the past, the person's data, a reminder.
_AGENT_WORDS = re.compile(r"\b(?:remember|remind|reminder|forgot|forget|calendar|e-?mails?|inbox|messages?|texts?|schedule|meetings?|"
                          r"appointments?|agenda|files?|notes?|did i|what was|what were|what did|when is|when's|where is|where's|"
                          r"last time|yesterday|earlier|before)\b")


# A remark about Molty's own behaviour (the conversation itself): the talker's, never the agent's data
_ABOUT_MOLTY = re.compile(r"\b(?:you should (?:be|realize|know|listen|stop|have)|be smarter|you(?:'re| are) (?:repeating|interrupting|not listening|"
                          r"too (?:slow|long|loud))|you keep (?:repeating|interrupting|cutting)|my audio (?:cut|dropped)|you cut me off|"
                          r"can you (?:hear|understand) me)\b")


# What Molty or a skill can do, how to use it (MIND.md 3): the talker's, from the cards
_SKILLS = re.compile(r"\b(?:what (?:can|do) you do|what are you able to|what (?:skills|tricks)|how do i (?:use|start|get)|"
                     r"what can i do with|what can (?:the|your) \w+ do|can you show me)\b")


def asks_skills(heard: str) -> bool:
    return bool(_SKILLS.search(heard.lower().replace("\u2019", "'"))) and len(heard.split()) <= 16


_NAME_OR_NUMBER = re.compile(r"(?<![.!?]\s)(?<!^)\b[A-Z][a-z]+(?:\s[A-Z][a-z]+)*|\b\d+(?:[.:]\d+)?\b")


def invented(reply: str, known: str) -> list[str]:
    """The names and numbers of a reply that nothing it knows holds (its instructions, the turn): never said from the
    cards (live, the talker made up a skill's feature)."""
    k = known.lower()
    return [m for m in _NAME_OR_NUMBER.findall(reply) if m.lower() not in k and m not in ("I", "OK")]


# A question about what Molty just said ("may we try what?", "which one?", "say that again", "you said what?")
_BACK = re.compile(r"\b(?:what\?*$|which one|say (?:that|it) again|what do you mean|like what|you said|meaning what|try what|what was that)\b")


def refers_back(heard: str, turns: list[tuple[str, str]]) -> bool:
    """A short question about Molty's own last line (live 2026-11-29: "May we try what?" after "...Maybe try to." was
    handed to the agent as "test calibration"): the talker's, answered from that line."""
    t = heard.lower().replace("\u2019", "'").strip().rstrip(".!")
    return bool(turns and turns[-1][1] and len(t.split()) <= 8 and _BACK.search(t))


def last_turns(turns: list[tuple[str, str]]) -> str:
    """The conversation's last turns for the talker (a follow-up on its own line is answered from it)."""
    return ("\nThe conversation so far, last turns (you are Molty):\n" + "\n".join(f"Person: {h}\nMolty: {s}" for h, s in turns[-4:])) if turns else ""


def about_molty(heard: str) -> bool:
    """"You should be smarter, realize my audio cut", "you're repeating yourself": about how Molty talks, answered by
    the talker in a few words (live 2026-11-29: "my audio" made it the agent's data)."""
    return bool(_ABOUT_MOLTY.search(heard.lower().replace("\u2019", "'")))


def needs_agent(heard: str) -> bool:
    """A turn only the agent can answer, plainly (memory, the past, the person's data): handed off without asking."""
    t = heard.lower().replace("\u2019", "'")
    return bool(_AGENT_WORDS.search(t) or re.search(r"\bmy [a-z]+", t) and "?" in heard)


# A SELF reply that starts to say it cannot answer: it was the agent's turn after all (the box hands it off).
_NO_IDEA = re.compile(r"^(?:mm,?\s*|hm+,?\s*|oh,?\s*|hmm,?\s*)?(?:i\s+(?:don'?t|do not|can'?t|cannot|have no|haven'?t)\s+"
                      r"(?:know|remember|recall|have|see|access|tell|find|idea|got)|i'?m\s+not\s+sure|no idea|not sure|"
                      r"i\s+(?:wish|have no idea))", re.I)


def doesnt_know(said: str) -> bool:
    return bool(_NO_IDEA.search(said.strip().replace("\u2019", "'")))


_CANT = re.compile(r"\b(?:i\s+(?:don'?t|do not|can'?t|cannot|have no|haven'?t)\s+(?:know|remember|recall|have|see|access|tell|find|got)|"
                   r"no idea|not sure|say that again)\b", re.I)


def substantive(line: str) -> bool:
    """An agent line that answers something: a number, a name (a capitalized word inside a sentence) in a line of 5+
    words, or 7+ content words; never chit-chat ("Mrrp, I am listening.", "Bye Juan, purr.", "just lounging on your desk")."""
    t = line.replace("\u2019", "'")
    toks = _tokens(t)  # (number words come as digits)
    names = [w for s in re.split(r"[.!?]\s+", t) for w in re.findall(r"[A-Za-z']+", s)[1:] if w[:1].isupper() and w != "I"]
    content = [w for w in toks if len(w) >= 4 and w not in _STOP]
    return any(w.isdigit() and w != "1" for w in toks) or bool(names) and len(toks) >= 5 or len(content) >= 7


def no_answer(said: str) -> bool:
    """The front's line answered nothing: it could not hear, or says anywhere that it cannot know or see ("Mm, okay, I hear
    you. I can't see other chats, just mine.", "Sorry, say that again?"): the agent's answer to that turn is still wanted."""
    t = said.strip().replace("\u2019", "'")
    return t in (ACK, AGAIN) or bool(_CANT.search(t))


# The talker's own reply (SELF): one short sentence with margin (the 2.x models' reasoning tokens count against it too).
SELF_MAX_TOKENS = 240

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
_IDENTITY = re.compile(r"\b(?:who (?:are|r) you|who you are|who is this|who's this|who am i (?:talking|speaking) (?:to|with)|"
                       r"what(?:'s| is) your name|your name|(?:is (?:this|that)|are you) (?P<n>\w+))\b")
# What or where it is: the body, never in any other line (MIND.md 1).
_BODY = re.compile(r"\b(?:what are you|where are you|are you (?:a|an) \w+|what do you look like|what (?:animal|creature|kind of \w+) are you|"
                   r"what(?:'s| is) your body)\b")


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


def asks_body(heard: str) -> bool:
    """"What are you?", "where are you?", "are you a cat?": the front says its body in one composed line."""
    t = heard.lower().replace("\u2019", "'")
    return bool(_BODY.search(t)) and len(t.split()) <= 12


def body_line(body: str, n: int = 0) -> str:
    """The body in one line, from the device's creature ("cat: an orange cat ..." -> "A cat, on your screen.")."""
    kind = body.split(":")[0].strip().lower()
    a = "an" if kind[:1] in "aeiou" else "a"
    return (f"{a.capitalize()} {kind}, on your screen.", f"I'm {a} {kind}, on your screen.")[n % 2] if kind else "Right here, on your screen."


def asks_identity(heard: str, name: str = "") -> bool:
    """"Who are you", "do you know who you are", "what's your name", "is this Dude?": the front answers it itself, with
    the name from the pairing record ("is this" / "are you" + a word counts only for that name)."""
    t = heard.lower().replace("\u2019", "'")
    for m in _IDENTITY.finditer(t):
        if m.group("n") in ("a", "an"):
            continue  # "are you a cat?": the body's (asks_body)
        if not m.group("n") or (name and m.group("n") == name.lower().split()[0]):
            return len(t.split()) <= 12
    return False


def is_goodbye(heard: str) -> bool:
    return kinds(heard) is not None and "bye" in (kinds(heard) or [])


# ---------------- composed lines ----------------

ACK = "Mm-hm?"
AGAIN = "Sorry, say that again?"
OPENER = "Mm,"  # played while the line is made: neutral for any turn (the line then follows without its first word)
BRIDGES = ("Ok, got it:", "Okay:", "Right:", "Got it:")
_SMALL_LINES = {
    "greeting": ("Hey, {name} here.", "Hi!", "Hey there."),
    "thanks": ("Anytime.", "Sure thing.", "You're welcome."),
    "bye": ("See you.", "Bye!", "Bye for now."),
    "ack": ("Okay.", "Mm-hm.", "Sure."),
}


def small_talk(heard: str, n: int = 0, name: str = "") -> str | None:
    """A composed line for a greeting, thanks, goodbye or acknowledgement (live, generated ones were long and generic);
    None when the turn asks something (how are you, what's up): the talker answers that."""
    ks = kinds(heard)
    if not ks or "how" in ks:
        return None
    ks = [k for k in ks if k != "ack"] or ks  # "okay, bye": the goodbye alone
    parts = [_SMALL_LINES[k][n % len(_SMALL_LINES[k])] for k in ks[:2]]
    line = " ".join(parts).replace("{name}", name) if name else " ".join(p for p in parts if "{name}" not in p) or "Hey!"
    return line


def identity_line(name: str, n: int = 0) -> str:
    return (f"Yep, it's {name}.", f"It's {name}.", f"Yep, {name} here.")[n % 3] if name else "I'm your agent's voice."


_HOLD = ("Okay, {o}, let me check.", "{o}, one moment.", "Checking {o}.")  # each still says it after the opener
_HOLD_NEUTRAL = ("Okay, let me check that.", "One moment, let me look.", "Let me check on that.")
_SWAP = {"my": "your", "me": "you", "i": "you", "i'm": "you're", "mine": "yours", "our": "your", "us": "you", "myself": "yourself"}
_TRIM = {"today", "now", "please", "again", "right", "the", "a", "an", "to", "for", "of", "is", "are", "and", "it", "that", "this",
         "about", "on", "with", "from", "in", "at", "by", "into", "regarding"}  # never a phrase ending "the positions about"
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


def holding_line(heard: str, n: int = 0, topic: str | None = None, lead: bool = False) -> str:
    """The front's line on the agent's turn: a template on what they asked (the classifier's checked topic, else
    the person's own words), never an answer by construction."""
    o = topic if topic is not None else _object(heard)
    line = _HOLD[n % len(_HOLD)].format(o=o) if o else _HOLD_NEUTRAL[n % len(_HOLD_NEUTRAL)]
    return line if lead else line[:1].upper() + line[1:]  # lead: it follows the opener, as said ("Mm, speaking twice, ...")


_PLAIN = {"a", "an", "your", "the", "see", "bye", "sure", "yep", "yes", "it's", "hi", "anytime", "you're", "let", "still", "checking", "mm-hm", "good"}


def after_opener(line: str) -> str:
    """The line as it follows the opener ("Mm,"): without a leading "Okay," / "One moment," that would double it."""
    rest = re.sub(r"^(?:okay|ok|one moment|hey|so),\s*", "", line, flags=re.I)
    if not rest:
        return line
    # lower case only a plain word ("your calendar", "see you"), never a name or "I" ("Mm, Dude, yes.")
    return rest[:1].lower() + rest[1:] if rest.split()[0].lower().strip(",.!?") in _PLAIN else rest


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


_PROGRESS = re.compile(r"\b(?:check|checking|look|looking|search|searching|find|finding|dig|digging|pull(?:ing)? up|work(?:ing)? on|"
                       r"moment|sec|second|hang on|hold on|on it|let me)\b")


def is_progress(line: str) -> bool:
    """Is an agent's line only progress ("Checking your calendar.", "Let me check my memory.", a `[working]` line, whose
    cue the relay strips): short, a let-me-check form, no number and no claim? Never the answer a handed-off turn waits for."""
    t = line.lower().replace("\u2019", "'")
    return (len(t.split()) <= 8 and bool(_PROGRESS.search(t)) and not _CLAIM.search(t)
            and not re.search(r"\d|\byou have\b", t) and not set(re.findall(r"[a-z]+", t)) & set(_NUM) - {"one"})


def same_line(a: str, b: str) -> bool:
    """Two lines saying nearly the same (most content words shared): an agent's near-duplicate answer."""
    if _tokens(a) == _tokens(b):
        return True
    wa, wb = ({w for w in _tokens(x) if len(w) >= 4 and w not in _STOP} for x in (a, b))
    return bool(wa and wb) and len(wa & wb) >= 0.6 * min(len(wa), len(wb))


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
