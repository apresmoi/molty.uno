"""Real speech with known word starts, from macOS's speech synthesizer (say_marks.swift, built once with swiftc).

The fake provider's voice (`molty-voice run --fake`, `molty-sim front --voice say`) and the word aligners'
truth (tools/sim align-bench): each word's start is where the synthesizer itself says it begins.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

CACHE = Path.home() / ".cache" / "molty-voice" / "say"
RATE = 16000
VOICE = "Samantha@en-US"


def available() -> bool:
    return sys.platform == "darwin" and shutil.which("swiftc") is not None


def _helper() -> Path:
    src, exe = Path(__file__).with_name("say_marks.swift"), CACHE / "say_marks"
    if not exe.exists() or exe.stat().st_mtime < src.stat().st_mtime:
        CACHE.mkdir(parents=True, exist_ok=True)
        subprocess.run(["swiftc", "-O", str(src), "-o", str(exe)], check=True, capture_output=True)
    return exe


def resample(x: np.ndarray, a: float, b: int) -> np.ndarray:
    if a == b:
        return x
    n = int(round(x.size * b / a))
    return (np.fft.irfft(np.fft.rfft(x)[: n // 2 + 1], n) * n / x.size).astype(np.float32)


def render(text: str, voice: str = VOICE) -> tuple[np.ndarray, list[int]] | None:
    """The line in this voice (16 kHz, 0.1 s of quiet each side) and each whitespace token's start (samples)."""
    exe = _helper()
    with tempfile.TemporaryDirectory(dir=CACHE) as d:  # one file a call: the fake provider may render two at once
        r = subprocess.run([str(exe), text, voice, str(Path(d) / "line.f32")], capture_output=True, text=True, check=True)
        meta = json.loads(r.stdout)
        x = resample(np.fromfile(Path(d) / "line.f32", np.float32), meta["rate"], RATE)
    starts = []
    for m in re.finditer(r"\S+", text):
        mk = [k for k in meta["marks"] if m.start() <= k[1] < m.end()]
        starts.append(round(mk[0][0] * RATE / meta["rate"]) + RATE // 10 if mk else None)
    if None in starts:
        return None  # a word the synthesizer did not mark: no truth for this line
    pad = np.zeros(RATE // 10, np.float32)
    x = np.concatenate([pad, x, pad])
    return x / max(1e-6, float(np.abs(x).max())) * 0.5, starts


def speak(text: str, voice: str = VOICE, rate: int = 24000) -> tuple[np.ndarray, list[float]] | None:
    """A line as the fake provider's speech: its audio at `rate` and each word's start (seconds), from the
    synthesizer's own marks; None when it marked not every word."""
    got = render(text, voice)
    if got is None:
        return None
    x, starts = got
    return resample(x, RATE, rate), [s / RATE for s in starts]
