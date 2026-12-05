"""`molty-sim front --script <yaml>`: a scripted conversation through the voice front, and its checks.

A script (tools/sim/scenarios/front-*.yaml) is a list of the person's turns, each with what they say
(the fake provider's transcript; a WAV for --live), how they say it (a pause, its length, voiced or
not), what the fake provider's front does with it (answers itself, or hands off with a holding line),
and what a fake AGENT that behaves like the real one answers (every utterance, seconds later, a chatty
line in_reply_to that turn, sometimes twice). The checks read the relay's activity log and the sim
device (both live and fake) and, with the fake provider, its own log:

  one_reply      every turn of the person gets exactly one front response (its answer, or a holding line)
  agent_waiting  an agent line is voiced only for the turn the front handed it (front.waiting), or one its own line did
                 not answer (molty_voice.brief.no_answer), and once
  never_twice    no agent line is ever spoken twice
  not_over_them  no response is created while the person speaks (fake provider only)
  not_cut        the conversation never ends while a reply is being made, nor while the front waits for an
                 answer that comes
  first_audio    Molty's first sound after each turn within the bound
  no_session     no session is opened for a line that is only context (the fake agent always replies to a turn)
  all_turns      every scripted turn is in the record (a missing one is a MISSING row), the conversation ended
                 (a reason, not none), and a last turn marked `ends` ended it with the stop phrase
  short          the front's own replies are at most MAX_REPLY_WORDS words (the agent's voiced answers may be longer)
  handoff        a turn marked `front: handoff` (a factual question) was handed to the agent
  self           a turn marked `front: self` was answered by the talker at once (not handed off, no holding line), in
                 character: its reply holds every word of the turn's `mentions` (what only its context tells it)
  faithful       every voiced agent answer holds all the numbers, names and content words of the agent's text
                 (molty_voice.brief.faithful, the box's own rule), and the box did not report it unfaithful
  reply_end      every reply the box asked for ended "completed" in its log (none cut, cancelled or left without an end)
  holding        on a handed-off turn the front's line is only a holding line (molty_voice.brief.is_holding: a let-me-check
                 form or an echo of the request; no answer-like claim, no talk of handing it over)
  order          on a handed-off turn the holding line is over before the agent's answer is
  second_item    no reply went on with a second output item (the box's log: it cut one)
  avoid          a turn's `avoid:` words never in the front's lines for it (the persona: no body unless asked, MIND.md 1)
  manners        no line Molty says breaks a standing rule the person gave before that turn (the box's own rule,
                 molty_voice.manners.cut: a banned word sounds only when the turn asks about it)
  known          a turn with `knows:` saved it (a front.known the box sent in that turn, holding those words)
  shows          a turn with `shows: <layout>` had the talker start that scene (front.show, ok) and the device got it
  from_cards     a turn with `from_cards: true`: every name and number of Molty's line for it is in the talker cards, the
                 person's words or what the front knows (molty_voice.brief.invented, the box's own rule)
  agent_voiced   a turn with `agent_voiced:` (the agent lines Molty must say for it, in order): exactly those, nothing else of
                 the agent's (a flood of progress lines, near-duplicate answers and goodbyes: only the first factual one)
"""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass, field
from pathlib import Path

import numpy as np
import yaml
from molty_voice.fake_realtime import agent_lines, script_turn

from .voice import Clip, read_wav, resample

RATE = 16000
MAX_REPLY_WORDS = 14


@dataclass
class Turn:
    heard: str  # what the person says (the fake provider's transcript)
    front: str = "answer"  # answer | self (the talker must answer it, from its context) | handoff (the agent's)
    said: str = ""  # the fake talker's words for it (an answer or self turn)
    topic: str = ""  # the fake classifier's topic for a handoff ("AGENT: <topic>")
    mentions: list[str] = field(default_factory=list)  # words its reply must hold (`self`: in character)
    pause_s: float = 0.6  # silence before the person speaks (from the mic's opening)
    speech_s: float | None = None  # how long they speak (default: by the words)
    voiced: bool = True  # False: breath / noise the model may take for speech, with no pitch
    wav: str | None = None  # --live: the recording
    auto_create_ms: int | None = None  # the fake provider: its own auto response this late (the run 5 race)
    agent: list[tuple[float, str]] = field(default_factory=list)  # (seconds after the utterance, line), in_reply_to this turn
    ends: bool = False  # a stop phrase: the conversation must end after the front's goodbye
    agent_voiced: list[str] | None = None  # the agent lines Molty must say for this turn, in order (None: not checked)
    avoid: list[str] = field(default_factory=list)  # words never in the front's lines for this turn
    knows: str = ""  # what the box saves to front:known in this turn ("Birthday: 1990-06-03")
    shows: str = ""  # the scene layout the talker starts in this turn (front.show)
    from_cards: bool = False  # every name and number of Molty's line from the cards (or the turn, or what is known)


@dataclass
class Script:
    name: str
    turns: list[Turn]
    first_audio_ms: int = 2500
    agent: str = "front e2e agent"  # the fake agent's paired name: who the talker speaks for
    creature: dict | None = None  # the creature the sim device reports ({id, name}): the agent's body
    skills: list[str] = field(default_factory=list)  # the skills the fake agent names (front {skills}): their talker cards
    packages: list[str] | None = None  # the display packages installed on the sim device (caps pkg, scene); None: no such caps


def load(path: str | Path) -> Script:
    d = yaml.safe_load(Path(path).read_text())
    turns = []
    for t in d["turns"]:
        turns.append(Turn(heard=t["heard"], front=t.get("front", "answer"), said=t.get("said", ""), pause_s=float(t.get("pause_s", 0.6)),
                          speech_s=t.get("speech_s"), voiced=bool(t.get("voiced", True)), wav=t.get("wav"), auto_create_ms=t.get("auto_create_ms"),
                          agent=agent_lines(t), ends=bool(t.get("ends", False)),
                          topic=t.get("topic", ""), mentions=list(t.get("mentions") or []),
                          agent_voiced=list(t["agent_voiced"]) if t.get("agent_voiced") is not None else None,
                          avoid=list(t.get("avoid") or []), knows=str(t.get("knows") or ""), shows=str(t.get("shows") or ""),
                          from_cards=bool(t.get("from_cards", False))))
    return Script(name=d.get("name", Path(path).stem), turns=turns, first_audio_ms=int(d.get("first_audio_ms", 2500)),
                  agent=d.get("agent", "front e2e agent"), creature=d.get("creature"), skills=list(d.get("skills") or []),
                  packages=list(d["packages"]) if d.get("packages") is not None else None)


def fake_script(s: Script) -> list[dict]:
    """The fake provider's turns (molty_voice.fake_realtime.script_turn)."""
    return [script_turn(asdict(t)) for t in s.turns]


def clip(t: Turn, seed: int) -> Clip:
    """The turn on the mic: a pause, then speech (a voiced, syllable shaped buzz; or pitchless noise), then quiet."""
    if t.wav:
        x, rate = read_wav(Path(t.wav))
        x = resample(x, rate, RATE) if rate != RATE else x
        return Clip(pcm=np.concatenate([np.zeros(int(t.pause_s * RATE), np.float32), x]).astype(np.float32), text=t.heard, seed=seed)
    sec = t.speech_s or max(0.6, 0.32 * len(t.heard.split()))
    n = int(sec * RATE)
    tt = np.arange(n) / RATE
    env = 0.5 + 0.5 * np.sin(2 * np.pi * 4 * tt)
    if t.voiced:
        x = 0.25 * env * np.sign(np.sin(2 * np.pi * 140 * tt)) * (0.6 + 0.4 * np.sin(2 * np.pi * 3 * tt))
    else:
        x = 0.12 * env * np.random.default_rng(seed).standard_normal(n)
    pcm = np.concatenate([np.zeros(int(t.pause_s * RATE)), x, np.zeros(int(0.3 * RATE))]).astype(np.float32)
    return Clip(pcm=pcm, text=t.heard, speech=[(t.pause_s, t.pause_s + sec)], seed=seed)


def _play(t: dict) -> float:
    """A say's playback (ms): a say's own, or a talk's say."""
    return t.get("play") or (t.get("say") or {}).get("play") or 0


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9 ]+", "", re.sub(r"\s+", " ", s.lower().replace("’", "'"))).strip()


def reply_ends(box_log: str) -> list[str]:
    """From the box's log: every reply whose end is not "completed", or that has no end line at all."""
    bad, ends = [], {}
    for m in re.finditer(r"front (\S+) \(reply\): response (\w+)(?: \(([^)]*)\))?", box_log):
        ends.setdefault(m.group(1), []).append((m.group(2), m.group(3)))
    for rid, seen in ends.items():
        done = [x for x in seen if x[0] != "created"]
        if not done:
            bad.append(f"reply_end: reply {rid} never ended (no end in the box's log)")
        elif done[0][0] != "completed":
            bad.append(f"reply_end: reply {rid} ended {done[0][0]}" + (f" ({done[0][1]})" if done[0][1] else ""))
    return bad


def decisions(box_log: str) -> list[tuple[str, str]]:
    """From the box's log, in turn order: (what the person said, how its turn was decided): the classifier's raw line,
    its checked result and latency ("classifier 'AGENT: my calendar' -> AGENT (your calendar), 140 ms"), or why it was
    not asked ("not asked: identity")."""
    out = []
    for m in re.finditer(r"decided '((?:[^'\\]|\\.)*)' -> (\w+)(?: \(([^)]*)\))? in (\d+) ms for (['\"])(.*?)\5", box_log):
        out.append((m.start(), _norm(m.group(6)), f"classifier {m.group(1)!r} -> {m.group(2)}{f' ({m.group(3)})' if m.group(3) else ''}, {m.group(4)} ms"))
    for m in re.finditer(r"front \S+: not asked \(([^)]*)\) for (['\"])(.*?)\2", box_log):
        out.append((m.start(), _norm(m.group(3)), f"not asked: {m.group(1)}"))
    return [(h, d) for _, h, d in sorted(out)]


def check(script: Script, entries: list[dict], fake_log: list[dict] | None = None, ended: dict | None = None,
          box_log: str | None = None, cards: str = "") -> tuple[list[dict], list[str]]:
    """The per-turn rows and the violations, from the relay's activity log (any order) and, with the fake provider, its log."""
    entries = sorted(entries, key=lambda e: e.get("ts", 0))
    turns = [e for e in entries if e.get("kind") == "trace" and e.get("ev") == "front"]
    utter = {e.get("job"): e["data"].get("text", "") for e in entries if e.get("kind") == "device" and e.get("ev") == "utterance"}
    jobs = [e for e in entries if e.get("kind") == "job" and e.get("op") in ("say", "talk")]
    replies = [e for e in jobs if not e.get("agent") and e.get("ok") and "created" in ((e["data"].get("timings") or {}).get("front") or {})]
    voiced = [e for e in jobs if e.get("agent") and e.get("ok") and e["data"].get("said")]
    calls = [e for e in entries if e.get("kind") == "call" and e.get("op") in ("say", "talk")]
    box = [e for e in entries if e.get("kind") == "voice_box"]
    bad: list[str] = []
    rows: list[dict] = []
    dec = decisions(box_log or "")
    dec_of = dict(dec)

    def asked_of(job: dict) -> str | None:
        c = next((c for c in calls if c.get("job") == job.get("job")), None)
        a = (c or {}).get("args") or {}
        return a.get("say") or a.get("text")

    def turn_of(ts: float) -> int | None:
        k = None
        for i, t in enumerate(turns):
            if t["ts"] <= ts:
                k = i
        return k

    by_turn: dict[int, list[dict]] = {}
    for r in replies:
        k = turn_of(r["ts"])
        if k is not None:
            by_turn.setdefault(k, []).append(r)
    for i, t in enumerate(turns):
        rs = by_turn.get(i, [])
        waiting = bool(t["data"].get("waiting"))
        fa = t["data"].get("reply_first_audio")
        agents = [v for v in voiced if turn_of(v["ts"]) == i]
        lines = [("front", r) for r in rs] + [("agent", v) for v in agents]
        rows.append({"turn": i + 1, "heard": utter.get(t.get("job"), ""), "state": ("handed off" if waiting else "answered") if rs else "NO REPLY",
                     "lines": [{"who": who, "text": e["data"].get("said", ""), "words": len(e["data"].get("said", "").split()),
                                "s": round(_play(e["data"].get("timings") or {}) / 1000, 1), "asked": asked_of(e) if who == "agent" else None}
                               for who, e in lines],
                     "first_audio_ms": fa, "handoff": waiting, "decided": dec_of.get(_norm(utter.get(t.get("job"), "")))
                     or (dec[i][1] if i < len(dec) else "")})  # by its words, else by its place
        if len(rs) != 1:
            bad.append(f"one_reply: turn {i + 1} got {len(rs)} front responses")
        if fa is None or fa > script.first_audio_ms:
            bad.append(f"first_audio: turn {i + 1}: {fa} ms (bound {script.first_audio_ms})")
        for r in rs:
            n = len(r["data"].get("said", "").split())
            if n > MAX_REPLY_WORDS:
                bad.append(f"short: turn {i + 1}'s reply has {n} words (at most {MAX_REPLY_WORDS})")
        from molty_voice.brief import is_holding

        for r in rs if waiting else []:
            if not is_holding(r["data"].get("said", ""), utter.get(t.get("job"), "")):
                bad.append(f"holding: turn {i + 1} was handed off but the front said {r['data'].get('said', '')!r}, not a holding line")
        st = script.turns[i] if i < len(script.turns) else None
        if st is not None and st.front == "self":
            said = " ".join(r["data"].get("said", "") for r in rs)
            if waiting or any(is_holding(r["data"].get("said", ""), st.heard) for r in rs):
                bad.append(f"self: turn {i + 1} ({st.heard!r}) is the talker's, but it was handed off with {said!r}")
            missing = [w for w in st.mentions if w.lower() not in said.lower()]
            if missing:
                bad.append(f"self: turn {i + 1}'s reply {said!r} is not in character (missing {' '.join(missing)})")
        st_v = script.turns[i].agent_voiced if i < len(script.turns) else None
        for w in (script.turns[i].avoid if i < len(script.turns) else []):
            for r in rs:
                if re.search(rf"\b{re.escape(w)}\b", r["data"].get("said", ""), re.I):
                    bad.append(f"avoid: turn {i + 1}'s line {r['data'].get('said', '')!r} says {w!r}")
        heard_i = utter.get(t.get("job"), "")
        nxt = turns[i + 1]["ts"] if i + 1 < len(turns) else float("inf")
        in_turn = [e for e in box if t["ts"] <= e["ts"] < nxt]
        rules: list[str] = []  # the person's standing rules before this turn, as the box told the relay (front.manners)
        for e in (e for e in box if e.get("ev") == "front.manners" and e["ts"] < t["ts"]):
            rules = [r for r in rules if r != e["data"].get("removed")] + ([e["data"]["added"]] if e["data"].get("added") else [])
        from molty_voice import brief as _brief, manners as _manners

        for who, e in lines:
            if (w := _manners.cut(rules, e["data"].get("said", ""), heard_i, _brief.asks_body(heard_i))):
                bad.append(f"manners: turn {i + 1}'s {who} line {e['data'].get('said', '')!r} says {w!r}, against a standing rule")
        if st is not None and st.knows and not any(e.get("ev") == "front.known" and st.knows in (e["data"].get("added") or "") for e in in_turn):
            bad.append(f"known: turn {i + 1} ({st.heard!r}) did not save {st.knows!r} (no front.known in it)")
        if st is not None and st.shows and not any(e.get("ev") == "front.show" and e["data"].get("ok") and st.shows in (e["data"].get("layouts") or []) for e in in_turn):
            bad.append(f"shows: turn {i + 1} ({st.heard!r}) did not show {st.shows!r} (no front.show that played)")
        if st is not None and st.from_cards:
            knew = " ".join(e["data"].get("added") or "" for e in box if e.get("ev") == "front.known" and e["ts"] < nxt)
            from molty_voice.known import spoken

            knew += " " + " ".join(spoken(d) for d in re.findall(r"\d{4}-\d{2}-\d{2}", knew))  # a date as Molty says it
            for r in rs:
                if made := _brief.invented(r["data"].get("said", ""), f"{cards} {heard_i} {knew}"):
                    bad.append(f"from_cards: turn {i + 1}'s line {r['data'].get('said', '')!r} names {made}, which no card holds")
        if st_v is not None and [asked_of(v) or "" for v in agents] != st_v:
            bad.append(f"agent_voiced: turn {i + 1}'s agent lines said {[asked_of(v) for v in agents]}, not {st_v}")
        for v in agents:
            if any(r["ts"] > v["ts"] for r in rs):
                bad.append(f"order: turn {i + 1}'s agent answer {v['data'].get('said', '')[:40]!r} ended before its holding line")
        if i < len(script.turns) and script.turns[i].front == "handoff" and not waiting:
            bad.append(f"handoff: turn {i + 1} ({script.turns[i].heard!r}) asks what only the agent knows and was not handed off")
    for i in range(len(turns), len(script.turns)):
        rows.append({"turn": i + 1, "heard": script.turns[i].heard, "state": "MISSING", "lines": [], "first_audio_ms": None, "handoff": False})
        bad.append(f"all_turns: turn {i + 1} ({script.turns[i].heard!r}) never happened")
    if not ended or not (ended.get("data") or {}).get("reason"):
        bad.append("all_turns: the conversation never ended (no front.end with a reason)")
    elif script.turns and script.turns[-1].ends and ended["data"].get("reason") != "stop_phrase":
        bad.append(f"all_turns: the conversation ended by {ended['data'].get('reason')!r}, not by the last turn's goodbye")
    from molty_voice.brief import faithful, no_answer

    seen_waiting: set[int] = set()
    for v in voiced:
        asked, said = asked_of(v), v["data"].get("said", "")
        if asked:
            ok, missing = faithful(asked, said)
            if not ok:
                bad.append(f"faithful: the agent said {asked[:60]!r}, the front voiced {said[:60]!r} (missing {' '.join(missing[:8])})")
        if v["data"].get("faithful") is False:
            bad.append(f"faithful: the box reports it did not voice {said[:50]!r} as asked")
        k = turn_of(v["ts"])
        # (a turn the front's line did not answer, "Sorry, say that again?" or "I can't see that", takes the agent's answer too)
        open_turn = k is not None and any(no_answer(r["data"].get("said", "")) for r in by_turn.get(k, []))
        if k is None or not (turns[k]["data"].get("waiting") or open_turn) or k in seen_waiting:
            bad.append(f"agent_waiting: the agent's line {v['data'].get('said', '')[:50]!r} was voiced for turn {None if k is None else k + 1}, which the front did not hand off (or had answered already)")
        if k is not None:
            seen_waiting.add(k)
    spoken = [_norm(j["data"]["said"]) for j in jobs if j.get("ok") and j["data"].get("said")]  # everything Molty said, in full
    for line in {a for t in script.turns for _, a in t.agent}:
        core = _norm(line)[:40]
        n = sum(1 for x in spoken if core and core in x)
        if n > 1:
            bad.append(f"never_twice: {line[:50]!r} was spoken {n} times")
    for end in (e for e in entries if e.get("kind") == "voice_box" and e.get("ev") == "front.end"):
        k = turn_of(end["ts"])
        if k is None:
            continue
        if not any(r["ts"] <= end["ts"] for r in by_turn.get(k, [])):
            bad.append(f"not_cut: the conversation ended ({end['data'].get('reason')}) while turn {k + 1}'s reply was being made")
        job = turns[k].get("job")
        if turns[k]["data"].get("waiting") and any(c["ts"] > end["ts"] and (c.get("args") or {}).get("in_reply_to") == job for c in calls):
            bad.append(f"not_cut: the conversation ended ({end['data'].get('reason')}) while the front waited for turn {k + 1}'s answer")
    starts = [e["ts"] for e in entries if e.get("kind") == "voice_box" and e.get("ev") == "front.start"]
    for o in (e for e in entries if e.get("kind") == "voice_box" and e.get("ev") == "front.session" and e["data"].get("state") == "open"):
        if not any(-1500 <= o["ts"] - s <= 4000 for s in starts):
            bad.append("no_session: a box session was opened with no conversation starting (for a line that is only context)")
    if box_log is not None:
        bad += reply_ends(box_log)
        bad += [f"second_item: {m.group(0)}" for m in re.finditer(r"front \S+: the reply went on with a second output item[^\n]*", box_log)]
    if fake_log is not None:
        for e in fake_log:
            if e.get("ev") == "create" and e.get("speaking"):
                bad.append(f"not_over_them: a {e.get('kind')} response was created while the person spoke")
            if e.get("ev") == "close" and e.get("active"):
                bad.append("not_cut: the provider session closed with a response in flight")
    return rows, bad


def table(rows: list[dict]) -> str:
    """One row per turn, then every line Molty said for it, in full, with its length."""
    out = [f"{'#':>2}  {'heard':40}  {'state':10}  {'first audio':>11}  hand-off"]
    for r in rows:
        fa = f"{r['first_audio_ms']} ms" if r["first_audio_ms"] is not None else "-"
        out.append(f"{r['turn']:>2}  {r['heard'][:40]:40}  {r['state']:10}  {fa:>11}  {'yes' if r['handoff'] else 'no'}")
        if r.get("decided"):
            out.append(f"      decided:      {r['decided']}")
        for ln in r["lines"]:
            if ln.get("asked"):
                out.append(f"      agent said:   {ln['asked']}")
                out.append(f"      front voiced: {ln['text']}  ({ln['s']} s, {ln['words']} words)")
            else:
                out.append(f"      {ln['who']:5} ({ln['s']} s, {ln['words']} words): {ln['text']}")
    return "\n".join(out)
