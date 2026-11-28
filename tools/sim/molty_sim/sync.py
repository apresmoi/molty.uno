"""Text-to-voice sync of a say, as the glass shows it: each word's reveal against when it is really spoken.

The reveal is the device's rule (link_audio.c cue_follow): word k shows when the speaker reaches its latest
cue received and its text is there (the cmd say's, or a say_text's) (CUE_LEAD_SAMPLES before, which only covers the way to the glass), never before word k-1, and a
cue that arrives after its sample has played shows the word at once. Truth, never the box's own estimator:

- `exact`: the fake provider's own word starts (FakeRealtime(bursts=True) logs them; its audio is the tail
  of the say's stream, after the opener when there is one);
- `words`: live with `--truth words`, every word's start from the provider's speech-to-text with word timestamps
  (`whisper-1`, `timestamp_granularities[]=word`, $0.006 a minute: under a cent a run), on the audio the say
  played, matched to the say's words in order; the key from the environment, never printed;
- `pauses`: live, the words that follow a pause (an independent detector: quiet below -30 dB of the say's
  loud level for PAUSE_MS or more), whose start is the sound's return: the cue must be within PAUSE_TOL_MS.
"""

from __future__ import annotations

import io
import json
import os
import urllib.request
import uuid
import wave

import numpy as np

from .align import match

RATE = 16000
PAUSE_MS = 120
PAUSE_TOL_MS = 60
TARGET_MS = 80


def _playing(rec, wall: float) -> float:
    """The stream sample the speaker plays at `wall` (before the first sound: -inf, after the last: +inf)."""
    frames = [f for f in rec.frames if f["n"] and f["play_at"] is not None]
    if not frames or wall < frames[0]["play_at"]:
        return -np.inf
    for f in frames:
        if wall < f["play_at"]:
            return float(f["offset"])  # the speaker ran dry: it waits at this frame
        if wall < f["play_at"] + f["n"] / RATE:
            return f["offset"] + (wall - f["play_at"]) * RATE
    return np.inf


def reveals(rec, n: int) -> list[float | None]:
    """The stream sample at which each of the say's first n words shows (None: never cued)."""
    by: dict[int, list[tuple[float, int]]] = {}
    for w, s, at in rec.cues:
        by.setdefault(w, []).append((at, s))
    out, last = [], -np.inf
    for k in range(n):
        # the word's text: from the cmd say, or the say_text that brought it (a device shows no word before its text)
        known = next((t for t, m in rec.texts if m > k), np.inf) if rec.texts else -np.inf
        cs = sorted(by.get(k, []), key=lambda c: c[0])  # by arrival, in the order received (one header may move a word twice)
        if not cs or known == np.inf:  # no cue, or its text never came: never shown
            out.append(None)
            continue
        r = None
        for j, (at, s) in enumerate(cs):
            shown = max(s, _playing(rec, max(at, known)))  # a late cue, or a word whose text came late: at once
            until = cs[j + 1][0] if j + 1 < len(cs) else np.inf
            if _playing(rec, until) >= shown:  # the speaker got there before the next cue came
                r = shown
                break
        r = max(r if r is not None else cs[-1][1], last)
        out.append(r)
        last = r
    return out


def errors(rec, truth: dict[int, int]) -> list[dict]:
    """Per word with a truth (word -> stream sample): reveal minus truth, ms (+ late)."""
    rv = reveals(rec, max(truth) + 1 if truth else 0)
    final = {w: s for w, s, _ in sorted(rec.cues, key=lambda c: c[2])}  # each word's last cue: where the box put it
    return [{"i": k, "word": (rec.text.split() + [""] * (k + 1))[k], "err_ms": None if rv[k] is None else round((rv[k] - t) * 1000 / RATE),
             "placed_ms": None if k not in final else round((final[k] - t) * 1000 / RATE), "truth_ms": round(t * 1000 / RATE)}
            for k, t in sorted(truth.items())]


def exact_truth(rec, starts_s: list[float], total_s: float) -> dict[int, int]:
    """The fake's word starts on the say's stream: its response is the stream's tail (an opener before it)."""
    words = rec.text.split()
    off = rec.samples - round(total_s * RATE)
    lead = len(words) - len(starts_s)  # the opener's word(s), if any, come first
    return {lead + i: off + round(s * RATE) for i, s in enumerate(starts_s) if 0 <= lead + i < len(words)}


def pause_truth(rec) -> dict[int, int]:
    """Live: the onsets after the say's pauses, matched in order to the words after its punctuation (as many
    as both have: a pause the text does not mark is left out)."""
    x = rec.audio().astype(np.float32) / 32768
    if x.size < RATE // 10:
        return {}
    e = np.sqrt(np.mean(x[: x.size // 160 * 160].reshape(-1, 160) ** 2, axis=1))
    loud = float(np.percentile(e, 90))
    on = e >= loud * 10 ** (-30 / 20)
    onsets, run = [], 0
    for j, v in enumerate(on):
        if v and run * 10 >= PAUSE_MS and j > 0:
            onsets.append(j * 160)
        run = 0 if v else run + 1
    words = rec.text.split()
    after = [i + 1 for i, w in enumerate(words[:-1]) if w[-1:] in ",.;:!?"]
    if not after or not onsets:
        return {}
    # each punctuated boundary takes the onset nearest its place by characters (one onset each, within 0.6 s):
    # a pause the text does not mark, or punctuation read without a pause, is left out
    first = int(np.argmax(on)) * 160
    last = (len(on) - int(np.argmax(on[::-1]))) * 160
    chars = np.cumsum([0] + [len(w) + 1 for w in words])
    out, used = {}, set()
    for i in after:
        guess = first + (last - first) * chars[i] / chars[-1]
        k = min((k for k in range(len(onsets)) if k not in used), key=lambda k: abs(onsets[k] - guess), default=None)
        if k is not None and abs(onsets[k] - guess) <= 0.6 * RATE:
            out[i] = onsets[k]
            used.add(k)
    return out


def word_truth(rec, key: str, url: str = "https://api.openai.com/v1/audio/transcriptions") -> dict[int, int]:
    """Every word's start (stream sample) from whisper-1's word timestamps on the say's audio, matched in order."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(rec.audio().tobytes())
    b = uuid.uuid4().hex
    parts = [("model", "whisper-1"), ("response_format", "verbose_json"), ("timestamp_granularities[]", "word"), ("language", "en")]
    body = b"".join(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in parts)
    body += f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="say.wav"\r\nContent-Type: audio/wav\r\n\r\n'.encode()
    body += buf.getvalue() + f"\r\n--{b}--\r\n".encode()
    req = urllib.request.Request(url, data=body, headers={"Authorization": f"Bearer {key}", "Content-Type": f"multipart/form-data; boundary={b}"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            got = json.loads(r.read())
    except Exception as e:  # noqa: BLE001 - never echo the request (it carries the key)
        raise RuntimeError(f"word timestamps failed: {getattr(e, 'code', type(e).__name__)}") from None
    hyp = [w for w in got.get("words") or [] if isinstance(w, dict)]
    pairs = match(rec.text.split(), [str(w.get("word", "")) for w in hyp])
    return {i: round(float(hyp[j]["start"]) * RATE) for i, j in pairs}


def summary(errs: list[dict]) -> dict:
    e = [x["err_ms"] for x in errs if x["err_ms"] is not None]
    missing = sum(1 for x in errs if x["err_ms"] is None)
    if not e:
        return {"words": 0, "missing": missing}
    a = np.abs(e)
    return {"words": len(e), "missing": missing, "mean_ms": round(float(a.mean())), "worst_ms": int(a.max()),
            "late_worst_ms": int(max(0, max(e))), "within": round(float(np.mean(a <= TARGET_MS)) * 100)}


def report(says: dict, fake_log: list[dict] | None, truth: str = "pauses") -> tuple[list[str], list[str], dict]:
    """Every say that had cues: its words' sync (one line each), the violations, and all words together."""
    lines, bad, every = [], [], []
    used: set[int] = set()
    truth_kind = truth
    for rec in says.values():
        if not rec.cues_on or not rec.samples or not rec.text.strip():
            continue
        words = rec.text.split()
        truth, how = {}, "pauses"
        if fake_log is not None:
            how = "exact"
            for k, e in enumerate(fake_log):
                if e.get("ev") == "words" and k not in used and words[-len(e["words"]):] == e["words"]:
                    used.add(k)
                    truth = exact_truth(rec, e["starts"], e["total_s"])
                    break
        elif truth_kind == "words":
            how = "words"
            truth = word_truth(rec, os.environ.get("MOLTY_REALTIME_KEY") or os.environ.get("OPENAI_API_KEY") or "")
        else:
            truth = pause_truth(rec)
        rec.truth = truth
        cued = {w for w, _, _ in rec.cues}
        uncued = [i for i in range(len(words)) if i not in cued]
        errs = errors(rec, truth)
        every += errs
        sm = summary(errs)
        lines.append(f"  {rec.text[:44]:44}  {len(words):>2} words  " + (
            f"{sm['words']} timed ({how}): mean {sm['mean_ms']} ms, worst {sm['worst_ms']} ms, late at most {sm['late_worst_ms']} ms, {sm['within']}% within {TARGET_MS} ms"
            if sm.get("words") else f"no truth ({how})") + (f", NOT CUED: {uncued}" if uncued else ""))
        if uncued:
            bad.append(f"sync: {rec.text[:40]!r}: words {uncued} have no cue (the device holds every later word back)")
        if sm.get("words") and sm["worst_ms"] > TARGET_MS:
            worst = max((x for x in errs if x["err_ms"] is not None), key=lambda x: abs(x["err_ms"]))
            bad.append(f"sync: {rec.text[:40]!r}: word {worst['i']} {worst['word']!r} shows {worst['err_ms']:+d} ms from its sound (at most {TARGET_MS}; "
                       f"its last cue is {worst['placed_ms']:+d} ms: {'placed wrong' if abs(worst['placed_ms'] or 0) > TARGET_MS else 'a move that came too late'}; "
                       f"its sound, {'the onset after the pause' if how == 'pauses' else 'its true start'}, at {worst['truth_ms']} ms into the say)")
    return lines, bad, summary(every)
