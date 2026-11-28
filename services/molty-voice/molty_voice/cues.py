"""Word cues from the audio itself: where each word of a line starts, in the samples Molty plays.

The device shows word i when its speaker reaches word i's cue, and takes a word's latest cue (a frame may
carry it again, moved), so the text is exactly as synchronised as these positions. The provider gives no
word timing (its transcript runs ahead of or behind its audio): the box places the words it knows on the
audio it holds, as it comes, in two passes:

- SPANS from the audio alone: the sound between pauses (quiet of PAUSE_S or more). When a span closes, the
  words spoken in it are the run whose predicted length (syllables at the voice's pace) fits it best, a run
  ending on punctuation preferred; they are placed across it by their syllables, each snapped to the
  quietest point within SNAP_S (the dip between two words), and the voice's pace is measured on it. Its
  first word starts at the span's onset, exactly.
- AHEAD of a span's close, each word is cued at once from the last one (its predicted length, snapped):
  a cue is final enough before the audio holding its word is sent on (`safe`), and is moved (sent again)
  when its span closes. The relay paces frames about a frame ahead of playback and the box gets audio
  faster than real time, so a moved cue reaches the device before its word sounds. A line's first span
  is held until it closes (FIRST_HOLD_S of audio at most): no move could come in time there.

Audio waits for the text at most HOLD_S (a generated reply's transcript may lag its audio): past that it
goes on, and a word cued later keeps its true place.
"""

from __future__ import annotations

import math
import re

import numpy as np

RATE = 16000  # the device's rate: cues are its samples
HOP = 160  # 10 ms of envelope
PAUSE_S = 0.14  # quiet this long is a pause (live read-alouds: 120 to 400 ms at commas and stops; a stop consonant's closure is shorter)
SNAP_S = 0.08
MIN_WORD_S = 0.08
HOLD_S = 0.35
ONSET_S = 0.02  # sound this long after quiet is an onset
PACE_S = 0.2  # seconds a syllable until a span measures it
SPREAD, DIP_W = 0.4, 4.0  # a word's start: how far from its syllables' share it may be (of its length), and a dip's worth
FIRST_HOLD_S = 1.5  # a line's first span is held until it closes (this much audio at most): its cues are then measured
PUNCT_WAIT_S = 0.45  # a word after punctuation starts after a pause: predicted only if none came this long after
_PUNCT = re.compile("[,.;:!?\u2014\u2026]$")
_STOP = re.compile("[.!?:\u2026]$")


def syllables(word: str) -> float:
    """A word's spoken length in syllables (digits spelled out; a token with no letters or digits: none)."""
    w = word.lower()
    if re.sub(r"[^a-z]", "", w) in ("ok", "tv", "ai"):
        return 2.0  # said letter by letter
    digits = len(re.findall(r"\d", w))
    letters = re.sub(r"[^a-z]", "", w)
    core = re.sub(r"(?<=[^aeiouytd])ed$|(?<=[^aeiouysxz])es$|(?<=[^aeiouy])e$", "", letters) or letters  # silent: "fixed", "makes", "time"
    groups = len(re.findall(r"[aeiouy]+", core)) if letters else 0
    return (max(groups, 1) if letters else 0) + 1.3 * digits


class Aligner:
    def __init__(self) -> None:
        self.env = np.zeros(0, np.float32)  # RMS per HOP
        self._tail = np.zeros(0, np.float32)
        self.n = 0  # samples fed
        self.words: list[str] = []
        self.final = False  # every word of the line is known
        self.done = False  # every sample of it is here
        self.starts: list[int] = []  # cued so far, in samples
        self.peak = 0.0
        self.pace = PACE_S
        self._a = 0  # first word of the open span
        self._on: int | None = None  # the open span's onset
        self._scan = 0  # envelope frames looked at for the open span's close
        self._out: list[tuple[int, int]] = []
        self._barrier = 0  # no word after the first starts before this sample (the opener's end)
        self._line0 = 0  # the line's first word (1 after an opener)

    # ---- input ----

    def feed(self, y: np.ndarray) -> None:
        x = np.concatenate([self._tail, y.astype(np.float32)])
        k = len(x) // HOP
        if k:
            e = np.sqrt(np.mean(x[: k * HOP].reshape(k, HOP) ** 2, axis=1)).astype(np.float32)
            self.env = np.concatenate([self.env, e])
            self.peak = max(self.peak, float(np.percentile(self.env, 95)))
        self._tail = x[k * HOP:]
        self.n += y.size

    def text(self, words: list[str], final: bool = False) -> None:
        """The words known so far (they only grow: whitespace tokens, the device's own)."""
        if len(words) >= len(self.words):
            self.words = list(words)
        self.final = self.final or final

    def barrier(self) -> None:
        """Everything fed so far is the first word (the opener, rendered apart): the next one starts after it."""
        self._barrier = self.n
        self._line0 = 1

    def finish(self) -> None:
        self.done = self.final = True

    # ---- output ----

    def step(self) -> list[tuple[int, int]]:
        """New cues (word, sample); a word cued again comes again, moved (its span closed)."""
        if self._on is None:
            self._on = self._onset(0)
            if self._on is None:
                if not (self.done and self.words):
                    return []
                self._on = 0
            self._scan = self._on // HOP
        if self._barrier and self._a == 0 and len(self.words) > 1:
            # the opener is a span of its own (rendered apart): the line's first word is the first onset after it,
            # whatever the quiet between them (live, "see" after "Mm," came 120 ms late, the join being too short a pause)
            on = self._onset(self._barrier)
            if on is None and not self.done:
                return []
            loud = np.nonzero(self.env[: self._barrier // HOP] >= self._quiet())[0]
            self._span(int(loud[-1] + 1) * HOP if loud.size else self._barrier, on if on is not None else self._barrier, k=1)
        while self._a < len(self.words):
            close = self._close()
            if close is None:
                break
            self._span(*close)
        self._ahead()
        out, self._out = self._out, []
        return out

    @property
    def safe(self) -> int:
        """Audio before this sample may be sent on: every word that can start there is cued (and measured, in a
        line's first span)."""
        if self.done:
            return self.n
        first = self._a == self._line0 and self._on is not None and self.n - self._on < FIRST_HOLD_S * RATE
        if first and len(self.starts) > self._line0:
            # the line's first span: none of its audio past its first word goes on until it closes and is measured
            # (live the audio comes ~7x faster than it plays: a few tens of ms, once a line)
            return min(self.n, self._on + int(MIN_WORD_S * RATE))
        if self.final and len(self.starts) >= len(self.words):
            return self.n
        if not self.starts:
            on = self._on if self._on is not None else self._onset(0)
            return max(0, (on if on is not None else self.n) - int(SNAP_S * RATE))
        floor = min(self.n, max(self.starts[-1] + int(MIN_WORD_S * RATE), self._barrier))
        return max(floor, self.n - int(HOLD_S * RATE)) if len(self.starts) == len(self.words) else floor

    # ---- the audio ----

    def _quiet(self) -> float:
        return max(0.1 * self.peak, 0.004)

    def _onset(self, frm: int) -> int | None:
        q, need, run = self._quiet(), int(ONSET_S * RATE / HOP), 0
        for j in range(frm // HOP, len(self.env)):
            run = run + 1 if self.env[j] >= q else 0
            if run >= need:
                return (j - need + 1) * HOP
        return None

    def _close(self) -> tuple[int, int | None] | None:
        """The open span's end: (the pause's start, the next onset or None at the line's end); None: open still."""
        q, need = self._quiet(), int(PAUSE_S * RATE / HOP)
        j, run = self._scan, 0
        while j < len(self.env):
            if self.env[j] < q:
                run += 1
            else:
                if run >= need:
                    on = self._onset(j * HOP)
                    if on is None:
                        return None
                    return (j - run) * HOP, on
                run = 0
            j += 1
        self._scan = max(self._scan, j - run)
        if self.done:
            return (len(self.env) - run) * HOP, None
        return None

    def _snap(self, e: int, lo: int) -> int:
        a, b = max(lo, e - int(SNAP_S * RATE)) // HOP, min(len(self.env), (e + int(SNAP_S * RATE)) // HOP + 1)
        return (a + int(np.argmin(self.env[a:b]))) * HOP if b > a else max(e, lo)

    # ---- placing ----

    def _set(self, i: int, s: int) -> None:
        if i < len(self.starts):
            if abs(self.starts[i] - s) < HOP:
                return
            self.starts[i] = s
        else:
            self.starts.append(s)
        self._out.append((i, s))

    def _run(self, end: int) -> int:
        """How many words, from the open span's first, were spoken in it (until `end`)."""
        left = len(self.words) - self._a
        if self.done or left == 1:
            return left
        span = max(end - self._on, HOP) / RATE
        best, cost = 1, math.inf
        for k in range(1, left + 1):
            syl = sum(max(syllables(w), 0.3) for w in self.words[self._a:self._a + k])
            inside = self.words[self._a:self._a + k - 1]  # a sentence's end crossed with no pause: unlikely
            c = (0.7 * abs(math.log(syl * self.pace / span)) + (0 if _PUNCT.search(self.words[self._a + k - 1]) else 0.35)
                 + sum(1.2 if _STOP.search(w) else 0.6 if _PUNCT.search(w) else 0 for w in inside))
            if c < cost:
                best, cost = k, c
            if syl * self.pace > 2.5 * span:
                break
        return best

    def _span(self, end: int, nxt: int | None, k: int | None = None) -> None:
        a, k = self._a, k or self._run(end)
        ws = self.words[a:a + k]
        syl = [max(syllables(w), 0.3) for w in ws]
        self._set(a, self._on)
        for m, at in enumerate(self._path(syl, self._on, end), 1):
            self._set(a + m, at)
        if sum(syl) >= 2:
            self.pace = float(np.clip(0.5 * self.pace + 0.5 * (end - self._on) / RATE / sum(syl), 0.1, 0.4))
        self._a = a + k
        if len(self.starts) > self._a:  # cued ahead into the next span: they move with it
            del self.starts[self._a:]
        self._on = nxt if nxt is not None else end
        self._scan = self._on // HOP

    def _path(self, syl: list[float], on: int, end: int) -> list[int]:
        """The starts of a closed span's words after its first: the one path through the envelope where each word
        lasts about its syllables' share of the span (measured from the word before it, and the last one up to the
        span's end) and starts on a dip (the quiet between two words)."""
        if len(syl) < 2:
            return []
        f0, f1 = on // HOP, max(on // HOP + 1, end // HOP)
        dur = np.array(syl) / sum(syl) * (f1 - f0)
        share = np.cumsum(np.concatenate([[0.0], dur[:-1]])) + f0
        env = self.env[f0:f1] / max(self.peak, 1e-6)
        gap = max(1, int(MIN_WORD_S * RATE / HOP) // 2)
        prev_pos, prev_cost = np.array([f0]), np.array([0.0])
        back = []
        for m in range(1, len(syl)):
            w = 0.6 * dur[m - 1] + SNAP_S * RATE / HOP + 0.15 * (share[m] - f0)  # wider further into the span
            pos = np.arange(max(f0 + gap, int(share[m] - w)), min(f1, int(share[m] + w) + 1))
            if pos.size == 0:
                pos = np.array([min(f1 - 1, max(f0 + gap, int(share[m])))])
            length = pos[:, None] - prev_pos[None, :]  # this word's predecessor's length, for each pair
            trans = ((length - dur[m - 1]) / (SPREAD * dur[m - 1] + 5)) ** 2 + np.where(length >= gap, 0.0, 1e6)
            total = trans + prev_cost[None, :]
            arg = np.argmin(total, axis=1)
            here = DIP_W * env[np.clip(pos - f0, 0, len(env) - 1)] + 0.2 * ((pos - share[m]) / (dur[m - 1] + 5)) ** 2
            back.append(arg)
            prev_pos, prev_cost = pos, total[np.arange(pos.size), arg] + here
            if m == len(syl) - 1:  # the last word lasts to the span's end
                prev_cost = prev_cost + (((f1 - pos) - dur[m]) / (SPREAD * dur[m] + 5)) ** 2
            back[-1] = (back[-1], pos)
        j = int(np.argmin(prev_cost))
        out = []
        for arg, pos in reversed(back):
            out.append(int(pos[j]))
            j = int(arg[j])
        return [x * HOP for x in reversed(out)]

    def _ahead(self) -> None:
        """The open span's words not cued yet, from the last cued one, as far as the audio held tells."""
        i = max(len(self.starts), self._a)
        while i < len(self.words):
            if i == self._a:
                s = self._on
            else:
                prev = self.starts[i - 1]
                pred = max(prev + int(max(MIN_WORD_S, syllables(self.words[i - 1]) * self.pace) * RATE), self._barrier)
                wait = PUNCT_WAIT_S if _PUNCT.search(self.words[i - 1]) else SNAP_S  # its pause closes the span first
                if self.n < pred + int(wait * RATE) + HOP and not self.done:
                    return
                s = self._snap(pred, prev + int(MIN_WORD_S * RATE))
            self._set(i, min(s, self.n))
            i += 1
