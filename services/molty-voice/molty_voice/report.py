"""`molty-voice report RECORD_DIR DEVICE_LOG`: a drive (molty_voice/drive.py) as Molty played it.

From the box log (record.BoxLog: every cue, text, frame and end the box sent, the drive's turns, what the agent was
told) and the device's log (`/api/log`: each say's start, end and its per-word line "audio.cues", link_audio.c; the
"say words=N spoken=K" line, mole_fluid.c). A run that died says why first ("run FAIL provider: <code>: <message>",
the drive's reason or the provider's error in the record). Then the owner's three symptoms, pass or fail:

  rhythm   the words keep up with the voice: every word shown within 80 ms of its sound (its cue, on the device's
           audio clock), none only after the audio ended, no stall (words stop while the voice goes on), no burst
           (three or more at once over 300 ms of voice), no text left after the audio (words > spoken);
  thinker  on every turn the agent got the person's words and what the front said (its holding line or own answer);
  repeats  no line voiced twice, one front reply per turn, the agent's answer after its holding line ended.

A late word says where it was late: the box sent its cue after the audio holding it (box), or the cue reached Molty
after its time though the box sent it first (relay or link). Molty's first sound is put on the box's clock by the
fastest say (device clock minus box clock, at its least): a turn's time to it errs by the link's least transit.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from .brief import is_holding
from .fake_agent import same

WITHIN_MS = 80
LEAD_MS = 50  # link_audio.c CUE_LEAD_SAMPLES: a word is shown this much before its cue, by design
STALL_MS, BURST_MS = 250, 300
EVT = re.compile(r"^\d+ ([\d.]+) (?:\[(\S+)\] )?EVT (.*)$")


@dataclass
class Stream:
    id: str
    kind: str  # reply | inner | wait | plain
    listen: str | None = None  # the listen a reply answers / an agent line is for
    text: str = ""
    frames: list[tuple[float, int]] = field(default_factory=list)  # (sent, samples)
    words: dict[int, tuple[float, float]] = field(default_factory=dict)  # word -> (sent, start s)
    wait: bool = False
    absorbed: bool = False


@dataclass
class Say:
    job: str
    start: float  # device uptime, s
    sound_ms: int | None = None
    samples: int = 0
    end: float | None = None
    words: list[tuple[int, int | None, int | None, bool]] = field(default_factory=list)  # (cue, came, shown, at end) ms
    texts: list[tuple[int, int]] = field(default_factory=list)  # (sound played when its text came, ms; words it held)
    n_words: int | None = None
    spoken: int | None = None


def load_box(folder: str | Path) -> list[dict]:
    paths = sorted(Path(folder).glob("box-*.jsonl"))
    if not paths:
        raise SystemExit(f"no box-*.jsonl in {folder} (a drive's record folder)")
    return [json.loads(x) for x in paths[-1].read_text().splitlines()[1:]]


def died(folder: str | Path, box: list[dict]) -> str:
    """Why the run died, when it did: the drive's own reason, else the provider's first error in a session that never
    finished a reply (record.py's session files), else ""."""
    why = next((r["v"]["died"] for r in box if r["k"] == "drive" and "died" in r["v"]), "")
    for p in sorted(Path(folder).glob("session-*.jsonl")):
        evs = [json.loads(x).get("ev") or {} for x in p.read_text().splitlines()[1:]]
        err = next((e["error"] for e in evs if e.get("type") == "error" and isinstance(e.get("error"), dict)), None)
        if err and not any(e.get("type") == "response.done" for e in evs):
            return f"provider: {err.get('code') or err.get('type')}: {err.get('message', '')}".strip()
    return why


def streams(box: list[dict]) -> list[Stream]:
    by: dict[str, Stream] = {}
    for r in box:
        k, v = r["k"], r["v"]
        if k == "in" and v.get("t") == "tts" and v.get("id"):
            by.setdefault(v["id"], Stream(v["id"], v.get("front") or "plain", v.get("turn")))
        elif k == "out" and v.get("t") == "front.reply":
            by.setdefault(v["id"], Stream(v["id"], "reply", v.get("stt")))
        elif k == "frame" and v["s"] in by and v["n"]:
            by[v["s"]].frames.append((r["t"], v["n"]))
        elif k == "out" and v.get("id") in by:
            s = by[v["id"]]
            if v["t"] == "tts.word":
                s.words.setdefault(v["i"], (r["t"], v["start_s"]))
            elif v["t"] == "tts.text":
                s.text = v.get("text", s.text)
            elif v["t"] == "tts.end":
                s.wait, s.absorbed = bool(v.get("wait")), bool(v.get("absorbed"))
    return sorted((s for s in by.values() if s.frames), key=lambda s: s.frames[0][0])  # the voiced ones, as they began


def load_device(path: str | Path) -> list[Say]:
    says: list[Say] = []
    for line in Path(path).read_text(errors="replace").splitlines():
        m = EVT.match(line.strip())
        if not m:
            continue
        t, job, ev = float(m.group(1)), m.group(2), m.group(3)
        if ev.startswith("audio.say start"):
            says.append(Say(job or "", t))
        elif not says:
            continue
        elif ev.startswith("audio.say end"):
            b = re.search(r"bytes=(\d+)", ev)
            says[-1].samples, says[-1].end = int(b.group(1)) // 2 if b else 0, t
        elif ev.startswith("audio.cues"):
            says[-1].sound_ms = int(re.search(r"sound=(\d+)", ev).group(1))
            for c, a, s in re.findall(r" (\d+):(-|\d+):(-|\d+e?)", ev):
                says[-1].words.append((int(c), None if a == "-" else int(a), None if s == "-" else int(s.rstrip("e")), s.endswith("e")))
        elif ev.startswith("audio.text"):
            says[-1].texts = [(0 if a == "-" else int(a), int(n)) for a, n in re.findall(r" (-|\d+):(\d+)", ev)]
        elif ev.startswith("say words="):
            w, k = re.search(r"words=(\d+) spoken=(-|\d+)", ev).groups()
            says[-1].n_words, says[-1].spoken = int(w), None if k == "-" else int(k)
    return says


def match(box: list[Stream], dev: list[Say]) -> dict[str, Say]:
    """Each voiced stream to its say on the device, in order, by its length (the relay may pad either end a little)."""
    out, j = {}, 0
    for s in box:
        n = sum(x for _, x in s.frames)
        for k in range(j, len(dev)):
            if abs(dev[k].samples - n) <= 0.15 * n + 4000:
                out[s.id], j = dev[k], k + 1
                break
    return out


HUM = re.compile(r"^(?:h*m+h*m*|uh+|um+|uhm+|ah+|er+|mhm|mm-?hm+)$")


def is_hum(t: str) -> bool:
    words = re.findall(r"[a-z-]+", t.lower())
    return bool(words) and all(HUM.match(w) for w in words)


def hears(heard: str, got: str) -> float:
    """How well a transcript matches the script's words (0..1): a hum for a hum ("Hm?" for "hmm.") is a match."""
    return 1.0 if is_hum(heard) and is_hum(got) else same(heard, got)


def _norm(t: str) -> str:
    return re.sub(r"[^a-z0-9 ]+", "", t.lower()).strip()


def word_rows(s: Stream, d: Say) -> tuple[list[float], list[str]]:
    """Each word's reveal minus its sound (ms; device clock) and what went wrong, with the side it went wrong on."""
    diffs, bad = [], []
    edges, n = [], 0
    for t, x in s.frames:  # the box's send time of each sample range
        edges.append((n, n + x, t))
        n += x
    ws = s.text.split()
    for i, (c, came, shown, at_end) in enumerate(d.words):
        w = ws[i] if i < len(ws) else f"#{i}"
        if shown is None:
            bad.append(f"{w!r} never shown")
            continue
        text_at = next((a for a, n in d.texts if n > i), None) if d.texts else 0
        if text_at is not None and text_at > shown and text_at - c > WITHIN_MS:
            bad.append(f"{w!r} late {text_at - c} ms: its text reached Molty at {text_at} ms of sound, its word at {c} ms (relay say_text)")
            diffs.append(text_at - c)
            continue
        if at_end:
            bad.append(f"{w!r} shown only after the audio ended (its sound at {c} ms)")
        diffs.append(shown - c)
        late = shown - c > WITHIN_MS - LEAD_MS
        if late or at_end:
            cue = s.words.get(i)
            frame = next((t for a, b, t in edges if a <= c * 16 < b), None)
            if cue and frame is not None and cue[0] > frame + 0.001:
                bad.append(f"{w!r} late {shown - c} ms: the box sent its cue {1000 * (cue[0] - frame):.0f} ms after its audio")
            elif came is not None and came > c - LEAD_MS:
                bad.append(f"{w!r} late {shown - c} ms: its cue reached Molty at {came} ms of sound, its word at {c} ms (relay or link)")
            elif late:
                bad.append(f"{w!r} late {shown - c} ms on the device (its cue was in time)")
    w = d.words
    for i in range(1, len(w)):
        if w[i][2] is None or w[i - 1][2] is None or w[i][3]:
            continue
        if (w[i][2] - w[i - 1][2]) - (w[i][0] - w[i - 1][0]) > STALL_MS:
            bad.append(f"stall: the words stopped {w[i][2] - w[i - 1][2]} ms at {ws[i - 1] if i - 1 < len(ws) else i - 1!r} over {w[i][0] - w[i - 1][0]} ms of voice")
    i = 0
    while i < len(w):
        j = i
        while j + 1 < len(w) and w[j + 1][2] is not None and w[j + 1][2] == w[i][2]:
            j += 1
        if j - i >= 2 and w[j][0] - w[i][0] > BURST_MS:
            bad.append(f"burst: {j - i + 1} words shown at once over {w[j][0] - w[i][0]} ms of voice")
        i = j + 1
    if d.n_words is not None and d.spoken is not None and d.n_words > d.spoken and d.words:
        bad.append(f"text left after the audio: {d.n_words - d.spoken} of {d.n_words} words shown once it had ended")
    return diffs, bad


def report(record_dir: str | Path, device_log: str | Path) -> tuple[str, bool]:
    box = load_box(record_dir)
    dead = died(record_dir, box)
    ss, dev = streams(box), load_device(device_log)
    m = match(ss, dev)
    offs = [d.start + (d.sound_ms or 0) / 1000 - s.frames[0][0] for s in ss if (d := m.get(s.id))]
    off = min(offs) if offs else None
    turns = [r["v"] for r in box if r["k"] == "drive" and "speech_end" in r["v"]]
    heard = {r["v"]["listen"]: r["v"]["heard"] for r in box if r["k"] == "drive" and "heard" in r["v"]}
    got = [r["v"] for r in box if r["k"] == "agent" and "got" in r["v"]]
    lines, rhythm, thinker, repeats, diffs = [], [], [], [], []

    for s in ss:
        d = m.get(s.id)
        if d is None:
            rhythm.append(f"{s.text[:40]!r}: no say on the device matched it")
            continue
        ds, bad = word_rows(s, d)
        diffs += ds
        rhythm += [f"{s.text[:40]!r}: {b}" for b in bad]
    seen: dict[str, str] = {}
    for s in ss:
        k = _norm(s.text)
        dup = next((o for o in seen if k and (k == o or (len(k.split()) >= 4 and (k in o or o in k)))), None)
        if dup is not None:
            repeats.append(f"{s.text[:50]!r} voiced twice ({seen[dup]} and {s.kind})")
        seen[k] = s.kind

    lines.append("")
    sent = {}  # (message, listen) -> when the box sent it first: its turn end and the person's words
    for r in box:
        if r["k"] == "out" and r["v"].get("t") in ("stt.turn_end", "stt.final"):
            sent.setdefault((r["v"]["t"], r["v"].get("id")), r["t"])
    lines.append("ms after the person's speech ended: the model's end of turn, their words, the box's first frame of the reply, Molty's first sound")
    lines.append(f"{'#':>2}  {'heard':34}  {'end':>5} {'words':>5} {'frame':>5} {'sound':>5}  {'hand-off':8}  lines")
    for n, t in enumerate(turns, 1):
        mid, h = t["listen"], heard.get(t["listen"], "")
        replies = [s for s in ss if s.kind == "reply" and s.listen == mid]
        answers = [s for s in ss if s.kind == "inner" and s.listen == mid]
        r = replies[0] if replies else None
        dr = m.get(r.id) if r else None
        fa = round(1000 * (dr.start + (dr.sound_ms or 0) / 1000 - off - t["speech_end"])) if dr and off is not None else None
        # the utterance with these words (a live transcript may differ a little), else the n-th one
        g = max(got, key=lambda x: hears(h, x.get("got") or ""), default=None)
        g = g if g is not None and hears(h, g.get("got") or "") >= 0.5 else (got[n - 1] if n <= len(got) else None)
        ms = lambda at: f"{round(1000 * (at - t['speech_end']))}" if at is not None else "-"  # noqa: E731
        stages = (ms(sent.get(("stt.turn_end", mid))), ms(sent.get(("stt.final", mid))), ms(r.frames[0][0] if r else None), fa if fa is not None else "-")
        hum = g is not None and is_hum(h) and is_hum(g.get("got") or "") and _norm(g.get("got") or "") != _norm(h)
        shown = f"{h} (hum: {g['got']})" if hum else h
        lines.append(f"{n:>2}  {shown[:34]:34}  {stages[0]:>5} {stages[1]:>5} {stages[2]:>5} {stages[3]:>5}  {'yes' if r and r.wait else 'no':8}  "
                     + " | ".join(f"{s.kind}: {s.text}" for s in replies + answers))
        if len(replies) != 1:
            repeats.append(f"turn {n}: {len(replies)} front replies")
        if r and r.wait and not is_holding(r.text, h):
            repeats.append(f"turn {n}: handed off with {r.text!r}, not a holding line")
        for a in answers:
            da = m.get(a.id)
            if dr and da and dr.end is not None and da.start < dr.end:
                repeats.append(f"turn {n}: the agent's answer began before its holding line ended (overlap)")
        f = (g or {}).get("front") or {}
        if g is None:
            thinker.append(f"turn {n} ({h!r}): the agent got no utterance for it")
        elif hears(h, g.get("got") or "") < 0.5:
            thinker.append(f"turn {n}: the agent got {g.get('got')!r} for {h!r} (a wrong transcript)")
        elif not (f.get("said") or "").strip():
            thinker.append(f"turn {n} ({h!r}): the agent got the words but not what the front said"
                           + (" (relay: an agent's own listen result carries no `front`)" if g.get("via") == "listen job" else ""))
        elif r and not _norm(r.text).startswith(_norm(f["said"])):
            thinker.append(f"turn {n}: the agent was told the front said {f['said']!r}, it said {r.text!r}")
    a = sorted(abs(x) for x in diffs)
    stats = (f"{len(a)} words: reveal minus sound mean {sum(diffs) / len(a):+.0f} ms, worst {max(diffs, key=abs):+.0f} ms, "
             f"{100 * sum(1 for x in a if x <= WITHIN_MS) / len(a):.0f}% within {WITHIN_MS} ms (the device shows a word {LEAD_MS} ms early by design)"
             if a else f"no word timed: the run died ({dead})" if dead else "no word timed (no audio.cues lines: firmware without them, or no cued say)")
    ok = not (rhythm or thinker or repeats or dead) and bool(a) and bool(turns)
    head = ([f"run      FAIL  {dead}"] if dead else []) + [f"rhythm   {'PASS' if not rhythm and a else 'FAIL'}  {stats}",
            f"thinker  {'PASS' if not thinker and turns else 'FAIL'}  {len(turns)} turns, {len(got)} utterances to the agent",
            f"repeats  {'PASS' if not repeats else 'FAIL'}  {len(ss)} lines voiced, {len(m)} matched to the device's says"]
    for name, bad in (("rhythm", rhythm), ("thinker", thinker), ("repeats", repeats)):
        lines += [f"  {name}: {b}" for b in bad]
    return "\n".join(head + lines), ok
