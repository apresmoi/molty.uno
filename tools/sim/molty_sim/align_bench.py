"""The word aligners on speech whose word starts are known: `molty-sim align-bench`.

Truth, with no provider and no network: Molty's own lines (the ones that failed live among them) rendered by
macOS's speech synthesizer, each word's position from the synthesizer itself (say_marks.swift), in natural
voices and robotic ones. Each voice's marks are shifted by their median offset from the sound's return after a
pause (onsets no aligner is scored on alone), and a line's first word never starts before its first sound.
The rig's live says, when a run kept them (`says/`, with `--truth words`), come as a second opinion: whisper-1's
word starts are noisy to about 100 ms, never the truth.

For the energy aligner (molty_voice/cues.py, a held line as the box aligns it) and forced alignment
(molty_voice/ctc.py, the envelope when it does not hear the words): each word's error (its cue minus its
truth, + late: a cue is where the word's sound starts, the device's own 30 ms reveal lead not counted, as
it covers the glass's latency, not the alignment), mean, p95, worst, the share within 30 and 80 ms, and
the time a line takes.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

from molty_voice import cues

SIM_DIR = Path(__file__).resolve().parent.parent
CACHE = SIM_DIR / ".cache" / "align-bench"
RATE = 16000
LINES = [
    "Mm, the last thing, one moment.",
    "Mm, speaking twice, let me check.",
    "Okay: You asked me to remember to buy oat milk on the way home.",
    "Not bad, hanging out silently.",
    "Mm, your calendar, let me check.",
    "Ok, got it: You have the team standup at 10 and the dentist at 3.",
    "Sorry, say that again?",
    "Yep, it's Dude.",
    "Hey Juan! All good on the desk.",
    "Not much, Juan, just keeping your desk warm.",
    "That was me answering a turn twice, Juan. Sorry, it should be fixed now.",
    "Just lounging on your desk like a proper cat, Juan. What are you up to tonight?",
    "Mm, turn the lights off, one second.",
    "Right: I'm Dude, your desk cat.",
    "Mm, see you.",
    "Got it, one sec.",
    "Sure.",
]
# en-GB Sandy renders with nothing above 1 kHz (no model hears it): left out
NATURAL = ("Samantha@en-US", "Daniel@en-GB", "Karen@en-AU", "Moira@en-IE")
ROBOTIC = ("Flo@en-US", "Reed@en-US", "Fred@en-US")


def available() -> bool:
    return sys.platform == "darwin" and shutil.which("swiftc") is not None


def _helper() -> Path:
    src, exe = Path(__file__).with_name("say_marks.swift"), CACHE / "say_marks"
    if not exe.exists() or exe.stat().st_mtime < src.stat().st_mtime:
        CACHE.mkdir(parents=True, exist_ok=True)
        subprocess.run(["swiftc", "-O", str(src), "-o", str(exe)], check=True, capture_output=True)
    return exe


def _resample(x: np.ndarray, a: float, b: int) -> np.ndarray:
    if a == b:
        return x
    n = int(round(x.size * b / a))
    return (np.fft.irfft(np.fft.rfft(x)[: n // 2 + 1], n) * n / x.size).astype(np.float32)


def render(text: str, voice: str) -> tuple[np.ndarray, list[int]] | None:
    """The line in this voice (16 kHz, 0.1 s of quiet each side) and each whitespace token's start (samples)."""
    exe = _helper()
    with tempfile.TemporaryDirectory(dir=CACHE) as d:  # one file a call: the fake provider may render two at once
        r = subprocess.run([str(exe), text, voice, str(Path(d) / "line.f32")], capture_output=True, text=True, check=True)
        meta = json.loads(r.stdout)
        x = _resample(np.fromfile(Path(d) / "line.f32", np.float32), meta["rate"], RATE)
    starts = []
    for m in re.finditer(r"\S+", text):
        mk = [k for k in meta["marks"] if m.start() <= k[1] < m.end()]
        starts.append(round(mk[0][0] * RATE / meta["rate"]) + RATE // 10 if mk else None)
    if None in starts:
        return None  # a word the synthesizer did not mark: no truth for this line
    pad = np.zeros(RATE // 10, np.float32)
    x = np.concatenate([pad, x, pad])
    return x / max(1e-6, float(np.abs(x).max())) * 0.5, starts


def speak(text: str, voice: str = NATURAL[0], rate: int = 24000) -> tuple[np.ndarray, list[float]] | None:
    """A line as the fake provider's speech (`molty-sim front --voice say`): its audio at `rate` and each word's
    start (seconds), from the synthesizer's own marks; None when it marked not every word."""
    got = render(text, voice)
    if got is None:
        return None
    x, starts = got
    return _resample(x, RATE, rate), [s / RATE for s in starts]


def _envelope(x: np.ndarray) -> np.ndarray:
    return np.sqrt(np.convolve(x * x, np.ones(80) / 80, "same"))[::80]


def truth_set(rebuild: bool = False) -> list[dict]:
    """Every line in every voice, its word starts calibrated (cached under tools/sim/.cache/align-bench)."""
    path = CACHE / "truth.npz"
    if path.exists() and not rebuild:
        z = np.load(path)
        meta = json.loads(str(z["meta"]))
        return [{**m, "x": z[f"pcm_{i}"].astype(np.float32) / 32768} for i, m in enumerate(meta)]
    lines = []
    for v in NATURAL + ROBOTIC:
        for text in LINES:
            got = render(text, v)
            if got is None:
                print(f"  {v}: the synthesizer marked not every word of {text!r}: left out")
                continue
            x, st = got
            lines.append({"text": text, "voice": v.split("@")[0], "natural": v in NATURAL, "starts": st, "x": x})
    off: dict[str, list[int]] = {}
    for m in lines:  # each voice's marks against the sound's return after a pause
        e, words = _envelope(m["x"]), m["text"].split()
        loud = float(np.percentile(e, 99))
        for k in range(1, len(words)):
            if words[k - 1][-1] in ",.:!?":
                s, lo = m["starts"][k], max(0, m["starts"][k] - 2400) // 80
                q = e[lo:s // 80 + 30] < loud * 10 ** (-35 / 20)
                if q.any():
                    j = int(np.argmax(q))
                    off.setdefault(m["voice"], []).append((lo + j + int(np.argmax(~q[j:]))) * 80 - s)
    for m in lines:
        e = _envelope(m["x"])
        m["starts"] = [s + int(np.median(off[m["voice"]])) for s in m["starts"]]
        m["starts"][0] = max(m["starts"][0], int(np.argmax(e >= np.percentile(e, 99) * 0.01)) * 80)
    CACHE.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(path, meta=json.dumps([{k: m[k] for k in ("text", "voice", "natural", "starts")} for m in lines]),
                        **{f"pcm_{i}": (m["x"] * 32767).astype(np.int16) for i, m in enumerate(lines)})
    return truth_set()


def energy(x: np.ndarray, words: list[str]) -> list[int]:
    """The box's energy aligner on a held line, all of it here."""
    a = cues.Aligner()
    a.text(words, final=True)
    for k in range(0, x.size, 1600):
        a.feed(x[k:k + 1600])
        a.step()
    a.finish()
    a.step()
    return a.starts


def score(lines: list[dict], align) -> dict:
    """Per word, cue minus truth (ms), and per line its time; `align` returns None to fall back on the envelope."""
    errs, nat, times, fell = [], [], [], 0
    for m in lines:
        words = m["text"].split()
        t0 = time.perf_counter()
        st = align(m["x"], words)
        times.append((m["x"].size / RATE, time.perf_counter() - t0))
        if st is None:
            fell += 1
            st = energy(m["x"], words)
        for i, t in m["truth"].items() if "truth" in m else enumerate(m["starts"]):
            errs.append((st[int(i)] - t) * 1000 / RATE)
            nat.append(m.get("natural", True))
    return {"errs": np.array(errs), "natural": np.array(nat, bool), "times": np.array(times), "fell": fell, "lines": len(lines)}


def stats(e: np.ndarray) -> dict:
    a = np.abs(e)
    if not a.size:
        return {}
    return {"words": int(a.size), "mean": float(a.mean()), "p95": float(np.percentile(a, 95)), "worst": float(a.max()),
            "within30": float(np.mean(a <= 30) * 100), "within80": float(np.mean(a <= 80) * 100), "bias": float(e.mean())}


def live_says(runs: Path) -> list[dict]:
    """The rig's kept says (runs/*/says/*.json with whisper-1's word starts): text, audio, truth."""
    out = []
    for p in sorted(runs.glob("*/says/*.json")):
        d = json.loads(p.read_text())
        if d.get("how") == "words" and d.get("truth") and p.with_suffix(".pcm").exists():
            x = np.frombuffer(p.with_suffix(".pcm").read_bytes(), "<i2").astype(np.float32) / 32768
            out.append({"text": d["text"], "x": x, "truth": {int(k): v for k, v in d["truth"].items()}, "run": p.parent.parent.name})
    return out


def _line(name: str, r: dict) -> str:
    s, n, t = stats(r["errs"]), stats(r["errs"][r["natural"]]), r["times"]
    if not s:
        return f"  {name:22} no words"
    short, long = t[t[:, 0] < 3, 1], t[t[:, 0] >= 4.5, 1]
    return (f"  {name:22} {s['words']:4} words: mean {s['mean']:5.1f} ms, p95 {s['p95']:4.0f}, worst {s['worst']:4.0f}, "
            f"{s['within30']:3.0f}% within 30 ms, {s['within80']:3.0f}% within 80 | natural voices: mean {n.get('mean', 0):5.1f}, "
            f"p95 {n.get('p95', 0):4.0f}, worst {n.get('worst', 0):4.0f} | a line: {short.mean() * 1000 if short.size else 0:5.1f} ms under 3 s, "
            f"{long.mean() * 1000 if long.size else 0:5.1f} ms over 4.5 s" + (f" | {r['fell']} of {r['lines']} lines on the envelope" if r["fell"] else ""))


def main(rebuild: bool = False, runs: Path | None = None) -> int:
    from molty_voice import ctc

    al, why = ctc.load(local_only=False)
    sets = []
    if available():
        sets.append(("synthetic truth", truth_set(rebuild)))
    else:
        print("synthetic truth needs macOS and swiftc: skipped")
    live = live_says(runs or SIM_DIR / "runs")
    if live:
        sets.append((f"live says, whisper-1 ({len(live)})", live))
    print(f"forced aligner: {why}")
    for name, lines in sets:
        print(f"\n{name}: {len(lines)} lines, {sum(len(m['text'].split()) for m in lines)} words")
        print(_line("energy (cues.py)", score(lines, lambda x, w: energy(x, w))))
        if al is not None:
            print(_line("forced (ctc.py)", score(lines, al.starts)))
    return 0
