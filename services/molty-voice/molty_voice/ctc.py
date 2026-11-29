"""Forced alignment of a line's known words on its audio: where each word starts, from a speech model.

The box knows the text of every line before any of its audio goes on (cues.py holds a line whole), so its
words are placed by a CTC acoustic model, not guessed from loudness: wav2vec2-base-960h (Apache-2.0, English
letters, 20 ms frames), its weights quantized to 8 bits as ONNX (95 MB), on the CPU through onnxruntime (no
PyTorch). The model gives each 20 ms frame a probability per letter; the one path through the line's letters,
in order, that the audio makes most likely (Viterbi) puts each word's first letter on a frame; its start is
that frame less the model's lead, or, after a pause, exactly where the sound comes back. Optional deps:
`pip install 'molty-voice[align]'` (onnxruntime, huggingface_hub); without them the box keeps cues.py's
energy aligner (config `realtime_align`).

Every cue word (the device's whitespace token) gets one start, in order, never before the one before it:
a token with nothing to say (a dash, an emoji) or a word the model cannot place is put between its
neighbours by its syllables. English only: another language needs a model with its letters (wav2vec2 or
MMS CTC fine-tunes, the same code with their vocab).
"""

from __future__ import annotations

import json
import re

import numpy as np

from .cues import syllables

RATE = 16000
STRIDE = 320  # samples a frame (20 ms)
HOP = 160  # cues.py's envelope step: two words never start closer
# Sign convention: a cue is the stream sample where the word's SOUND starts; an error is cue minus truth (+ late).
# The device's own lead (link_audio.c CUE_LEAD_SAMPLES, 30 ms) covers its decision-to-glass latency, not the
# alignment: the box never subtracts it, and the bench (tools/sim align-bench) scores cues with no device lead.
# LEAD below is the model's own lag only (its first letter is emitted after the sound starts), calibrated on that
# bench against acoustic truth. A fixed extra lead for words starting on p, t, k, d, j (their closure is silent)
# was measured and left out: it moved those words' bias from +10.6 to -2.2 ms but every mean got worse.
LEAD = 960  # a word's sound starts this long before the frame of its first letter
ENV = 80  # 5 ms of envelope, to find the sound's return after a pause
QUIET = 10 ** (-40 / 20)  # quiet: 40 dB under the line's loud level
PAUSE = 12  # envelope steps of quiet (60 ms) that make a pause before a word
GLIDE = 3200  # a vowel word right after a vowel (no pause, at most 200 ms apart: "now on", "you ask"): see word_start
PARKED = 3200  # a first letter more than 200 ms before the second is not where the word starts
MIN_CONF = -2.5  # the path's letters' mean log probability under this: the model does not hear the words
PAD = 3200  # quiet each side of a line (200 ms): the model misheard a short line at the audio's very edge ("see you.")
THREADS = 4  # a 2 s line in ~40 ms, a 6 s one in ~100 ms on an M5 Pro (2 threads: ~60 and ~140)
DEFAULT_MODEL = "Xenova/wav2vec2-base-960h"
MODEL_FILE = "onnx/model_quantized.onnx"  # the int8 export misplaced a word by 0.5 s on the bench; this one did not

_ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
_TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()
_ORD = {"one": "first", "two": "second", "three": "third", "five": "fifth", "eight": "eighth", "nine": "ninth", "twelve": "twelfth"}
_SAID = {"ok": "okay", "&": "and", "+": "plus", "%": "percent", "@": "at", "°": "degrees", "mr": "mister", "mrs": "missus", "dr": "doctor"}


def number(n: int) -> str:
    if n < 20:
        return _ONES[n]
    if n < 100:
        return _TENS[n // 10] + ("" if n % 10 == 0 else " " + _ONES[n % 10])
    if n < 1000:
        return _ONES[n // 100] + " hundred" + ("" if n % 100 == 0 else " " + number(n % 100))
    for unit, name in ((10**9, "billion"), (10**6, "million"), (1000, "thousand")):
        if n >= unit:
            return number(n // unit) + " " + name + ("" if n % unit == 0 else " " + number(n % unit))
    return ""


def said(token: str) -> str:
    """A cue word as it is spoken, in the model's letters (a-z, ' and spaces); "" when nothing is said."""
    w = token.lower().replace("’", "'")
    if w.strip(".,;:!?\"()[]") in _SAID:
        return _SAID[w.strip(".,;:!?\"()[]")]
    out, after = [], []
    for part in re.findall(r"\d+(?:st|nd|rd|th)\b|\d+\.\d+|\d+|[a-z']+|[&+%@°$]", w):
        if part[0].isdigit():
            if part[-2:] in ("st", "nd", "rd", "th"):  # "21st": twenty first
                head, _, last = number(int(part[:-2])).rpartition(" ")
                last = _ORD.get(last) or (last[:-1] + "ieth" if last.endswith("y") else last + "th")
                out.append(f"{head} {last}".strip())
            elif "." in part:  # "4.5": four point five
                a, b = part.split(".")
                out.append(number(int(a)) + " point " + " ".join(_ONES[int(d)] for d in b))
            else:
                out.append(number(int(part)) if len(part) < 10 else " ".join(_ONES[int(d)] for d in part))
        elif part == "$":
            after.append("dollars")  # "$5": five dollars
        elif part in _SAID:
            out.append(_SAID[part])
        else:
            out.append(part.strip("'"))
    return " ".join(x for x in out + after if x)


def viterbi(lp: np.ndarray, target: list[int], blank: int = 0, partial: bool = False) -> np.ndarray | None:
    """The most likely CTC path of `target` through `lp` (frames x tokens, log probabilities): for each target
    token, the first and the last frame it holds (None: too few frames). `partial`: the audio may end inside the
    text (a line still coming): the path ends where it is likeliest, the tokens past it at -1."""
    T, L = lp.shape[0], len(target)
    S = 2 * L + 1
    if L == 0 or T < (1 if partial else L):
        return None
    lab = np.full(S, blank)
    lab[1::2] = target
    skip = np.zeros(S, bool)  # s may come from s-2: a letter after a different letter
    skip[3::2] = np.array(target[1:]) != np.array(target[:-1])
    neg = -1e30
    score = np.full(S, neg)
    score[:2] = lp[0, lab[:2]]
    back = np.zeros((T, S), np.int8)
    for t in range(1, T):
        one = np.concatenate([[neg], score[:-1]])
        two = np.where(skip, np.concatenate([[neg, neg], score[:-2]]), neg)
        best = np.maximum(score, np.maximum(one, two))
        back[t] = np.where(best == score, 0, np.where(best == one, 1, 2))
        score = best + lp[t, lab]
    s = int(np.argmax(score)) if partial else S - 1 if score[S - 1] >= score[S - 2] else S - 2
    first, last = np.full(L, -1), np.full(L, -1)
    for t in range(T - 1, -1, -1):
        if s % 2:
            first[s // 2] = t
            if last[s // 2] < 0:
                last[s // 2] = t
        s -= int(back[t, s])  # (an int8 step would make s int8: an OverflowError past 127 states, a line over ~63 letters)
    if first[0] < 0 or (first < 0).any() and not partial:
        return None
    return np.stack([first, last])


class CtcAligner:
    """The model, loaded once (box start). starts() is CPU work: call it off the event loop (asyncio.to_thread)."""

    def __init__(self, path: str, vocab: dict[str, int], threads: int = THREADS):
        import onnxruntime as ort

        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        so.inter_op_num_threads = 1
        self.sess = ort.InferenceSession(path, so, providers=["CPUExecutionProvider"])
        self.blank, self.sep = vocab.get("<pad>", 0), vocab.get("|")
        self.ids = {k.lower(): v for k, v in vocab.items() if len(k) == 1 and k != "|"}
        self.starts(np.zeros(RATE // 2, np.float32), ["warm"])  # the first run is slower: never on a line

    def logprobs(self, x: np.ndarray) -> np.ndarray:
        x = (x - x.mean()) / (x.std() + 1e-7)
        z = self.sess.run(None, {"input_values": x[None].astype(np.float32)})[0][0]
        z = z - z.max(axis=1, keepdims=True)
        lp = z - np.log(np.exp(z).sum(axis=1, keepdims=True))
        if self.sep is not None:  # a word gap is a blank: the words' letters only are aligned
            lp[:, self.blank] = np.logaddexp(lp[:, self.blank], lp[:, self.sep])
        return lp

    def starts(self, x: np.ndarray, words: list[str]) -> list[int] | None:
        """Each word's start in `x` (16 kHz float), in samples: one per word, in order, each after the one before
        (a word with nothing the model can place is put between its neighbours). None: the model does not hear
        these words here (the path's letters are unlikely: a hum, a sound that is not speech, other words)."""
        return self._starts(x, words, False)

    def prefix(self, x: np.ndarray, words: list[str]) -> list[int | None] | None:
        """A line still coming: `x` is its audio so far, `words` its text known so far (it may run ahead of the
        audio). Each word spoken in `x` gets its start, in order; the words past the audio's end None. The last
        ones placed may still move as more audio comes: the caller keeps a margin (realtime._stream)."""
        return self._starts(x, words, True)

    def _starts(self, x: np.ndarray, words: list[str], partial: bool) -> list[int | None] | None:
        letters = [[self.ids[c] for c in said(w) if c in self.ids] for w in words]
        target = [c for ls in letters for c in ls]
        if not target or x.size < STRIDE * 2:
            return None
        n, x = x.size, np.pad(x.astype(np.float32), (PAD, 0 if partial else PAD))  # a line still coming has no end yet
        lp = self.logprobs(x)
        path = viterbi(lp, target, self.blank, partial)
        if path is None:
            return None
        first, last = path
        seen = first >= 0
        if float(np.mean(lp[first[seen], np.array(target)[seen]])) < MIN_CONF:
            return None
        env = envelope(x)
        quiet = np.percentile(env, 99) * QUIET
        got: list[float | None] = []
        k, before = 0, ""
        for w, ls in zip(words, letters):
            if not ls:
                got.append(None)
                continue
            if first[k] < 0:  # past the audio's end
                break
            f0, f1 = int(first[k]), int(first[k + 1] if len(ls) > 1 and first[k + 1] >= 0 else first[k])
            spoken = said(w)
            glide = before[-1:] in "aeiouwy" and before != "" and spoken[:1] in "aeiou"
            got.append(max(0, word_start(env, quiet, f0, f1, int(last[k - 1]) if k else -1, glide) - PAD))
            k, before = k + len(ls), spoken
        if not partial:
            return fill(got, words, n)
        while got and got[-1] is None:  # a token with nothing to say after the last word heard: not placed yet
            got.pop()
        return fill(got, words[: len(got)], n) + [None] * (len(words) - len(got))


def envelope(x: np.ndarray) -> np.ndarray:
    """RMS over ENV samples, one value every ENV samples (centred)."""
    c = np.concatenate([[0.0], np.cumsum(np.pad(x.astype(np.float64) ** 2, ENV // 2))])
    j = np.arange(0, x.size, ENV)
    return np.sqrt(np.maximum(c[j + ENV] - c[j], 0) / ENV)


def word_start(env: np.ndarray, quiet: float, f0: int, f1: int, prev: int, glide: bool = False) -> int:
    """A word's start from its letters' frames: its first letter's (f0), less the model's lead; but where a pause
    lies between the word before (its last letter, `prev`) and this one, the sound's return after it, exactly.
    A first letter parked far before the second (live audio the model hears as another letter) gives way to it.
    `glide`: a vowel right after a vowel, no consonant between ("now on:", "you ask."): the model emits its first
    letter late (+74 to +102 ms on the bench), so with no pause it starts midway from the word before's last letter
    (the bench: 98.3 to 98.8 % within 80 ms, p95 62 to 58 ms)."""
    f = f0 if (f1 - f0) * STRIDE <= PARKED else f1
    lo = (prev + 1) * STRIDE if prev >= 0 else 0
    hi = (f + 2) * STRIDE + STRIDE // 2
    a, b = lo // ENV, max(lo // ENV + 1, min(len(env), hi // ENV))
    onset, run = None, 0
    for j, q in enumerate(env[a:b] < quiet):
        if q:
            run += 1
        else:
            if run >= PAUSE:
                onset = (a + j) * ENV
            run = 0
    if onset is not None:
        return onset
    at = int(np.clip(f * STRIDE + STRIDE // 2 - LEAD, lo, hi))
    if glide and prev >= 0 and (f0 - prev - 1) * STRIDE <= GLIDE:
        at = min(at, (prev + 1 + f0) * STRIDE // 2)
    return at


def fill(got: list[float | None], words: list[str], n: int) -> list[int]:
    """A word with no start takes one between its placed neighbours by syllables (the line's ends if none); then
    each start is made at least one envelope step (10 ms) after the one before it."""
    out = list(got)
    for i in range(len(out)):
        if out[i] is not None:
            continue
        j = next((k for k in range(i, len(out)) if out[k] is not None), len(out))
        lo, a, b = (i - 1, out[i - 1], out[j] if j < len(out) else n) if i else (0, 0, out[j] if j < len(out) else n)
        syl = [max(syllables(w), 0.3) for w in words[lo:j]]
        acc = 0.0
        for k in range(lo, j):
            if k >= i:
                out[k] = a + (b - a) * acc / sum(syl)
            acc += syl[k - lo]
    res, last = [], -HOP
    for s in out:
        last = max(int(s), last + HOP)
        res.append(last)
    return res


def load(repo: str = DEFAULT_MODEL, threads: int = THREADS, local_only: bool = False) -> tuple[CtcAligner | None, str]:
    """The aligner and what it is, or None and why (not installed, or its model could not be had)."""
    try:
        import onnxruntime  # noqa: F401
        from huggingface_hub import hf_hub_download
    except ImportError:
        return None, "molty-voice[align] is not installed"
    try:
        path = hf_hub_download(repo, MODEL_FILE, local_files_only=local_only)
        vocab = json.load(open(hf_hub_download(repo, "vocab.json", local_files_only=local_only)))
        return CtcAligner(path, vocab, threads), f"{repo} ({MODEL_FILE})"
    except Exception as e:  # noqa: BLE001 - no model: the energy aligner, said once at start
        return None, f"its model could not be loaded ({type(e).__name__}: {str(e)[:120]})"
