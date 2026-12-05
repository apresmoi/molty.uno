"""Word cues from the audio itself: where each word of a line starts, in the samples Molty plays.

WHOLE LINES first: the box holds a line's audio until it is all here (live it comes about 7x faster than it
plays: a 5 s answer is complete 0.7 s after its first audio), aligns every word once, and only then sends its
audio with final cues: no early guess, no later move. A held line is aligned by a speech model when the box
has one (molty_voice/ctc.py: `place`), else from its envelope as below (step, then _refit). Only a line still
coming after the box's budget is cued span by span as below.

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
SPREAD, DIP_W, SHARE_W = 0.4, 4.0, 0.2  # a word's start: how far from its syllables' share it may be (of its length), and a dip's worth
FIRST_HOLD_S = 3.0
# a line still coming past its budget, placed by a forced aligner as it comes (release): a word is final once the
# word after it starts this far before the audio's end (its boundary can no longer move); audio goes on up to the
# next word's start, less SLACK (on the bench the next start, once estimated, moved up to ~0.1 s earlier: with 40 ms
# a word was pushed 200 ms late behind audio already gone on)
MARGIN, SLACK = 4800, 1600
CONTEXT = 16000  # a streamed line is aligned again from a word at least 1 s back
SPAN_HOLD_S = 2.0  # any later span is held until it closes too (this much of its audio at most), its cues then exact  # a line's first span is held until it closes (this much audio at most): its cues are then measured
# the whole line's fit (_refit): a run's length against its span, a run ending with no punctuation, and a comma or
# a sentence's end read inside a run with no pause (live: commas often are, sentence ends rarely)
FIT_DUR, FIT_OPEN_END, FIT_COMMA, FIT_STOP, FIT_PATH = 2.5, 0.5, 0.2, 1.5, 2.0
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
        self.pcm: list[np.ndarray] = []  # the audio itself, for a forced aligner (ctc.py) once the line is all here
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
        self._refit_done = False
        self.placed = False  # every word placed by a forced aligner (place): nothing more to find
        self.streamed = False  # past its budget: placed as it comes by a forced aligner (release), never the envelope
        self._released = 0  # streamed: audio before this sample may go on
        self._unsure = False  # a span's words are not clear: nothing more is cued until the line is all here
        self._sure = True
        self._paced = 0.0  # syllables the pace was measured on
        # the whole line is aligned at once, when its audio is all here (the box's default: generated ~7x faster
        # than it plays); off when it takes too long to come (realtime_hold_ms): then span by span, as it comes
        self.whole = True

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
        self.pcm.append(y.astype(np.float32))

    def text(self, words: list[str], final: bool = False) -> None:
        """The words known so far (they only grow: whitespace tokens, the device's own)."""
        if len(words) >= len(self.words):
            self.words = list(words)
        self.final = self.final or final

    def barrier(self, at: int | None = None) -> None:
        """The first word (the opener, rendered apart) is everything up to `at` (default: all fed so far): the next
        word starts after it. Given before the opener's audio, no word of the line is ever placed inside it."""
        self._barrier = self.n if at is None else at
        self._line0 = 1

    def finish(self) -> None:
        self.done = self.final = True

    @property
    def line0(self) -> int:
        """The line's first word to align (1 after an opener, whose word is cued at its own sound)."""
        return self._line0

    def audio(self) -> np.ndarray:
        """The line's audio after the opener (all of it without one)."""
        x = np.concatenate(self.pcm) if self.pcm else np.zeros(0, np.float32)
        return x[self._barrier:] if self._line0 else x

    def place(self, starts: list[int]) -> bool:
        """The line's words from `line0` on, placed by a forced aligner on `audio()` (its samples): final cues,
        each after the one before. False (nothing placed): the opener's word is not cued yet."""
        if len(self.starts) < self._line0 or len(starts) != len(self.words) - self._line0:
            return False
        prev = self.starts[self._line0 - 1] if self._line0 else -HOP
        for i, s in enumerate(starts, self._line0):
            prev = max(s + (self._barrier if self._line0 else 0), prev + HOP)
            self._set(i, prev)
        self.placed = True
        return True

    def stream(self) -> None:
        """Past its budget with a forced aligner: from now on placed as it comes (window, release)."""
        self._released = self.safe
        self.whole, self.streamed = False, True

    def unstream(self) -> bool:
        """Back to the envelope, span by span (the aligner does not hear this line): only while no word of the
        line itself is cued."""
        if len(self.starts) > self._line0:
            return False
        self.streamed = False
        return True

    def window(self) -> tuple[int, int]:
        """Where a streamed line is aligned next: (its first word, the stream sample its audio starts at), from a cued
        word (an anchor, never moved) at least CONTEXT before the last cued one (the model hears a word better with
        some speech before it) to the audio's end; words[i:] on the audio from that sample."""
        i = max(len(self.starts) - 1, self._line0)
        if i >= len(self.starts):
            return i, self._barrier if self._line0 else 0
        while i > self._line0 and self.starts[-1] - self.starts[i] < CONTEXT:
            i -= 1
        return i, self.starts[i]

    def from_sample(self, at: int) -> np.ndarray:
        x = np.concatenate(self.pcm) if self.pcm else np.zeros(0, np.float32)
        return x[at:]

    def release(self, i: int, base: int, rel: list[int | None], final: bool = False) -> None:
        """Words i, i+1.. placed by a forced aligner at `rel` (samples from `base`; None: not heard yet). A word is
        cued once the word after it starts MARGIN before the audio's end (`final`: every word, the line is all
        here); a cued word is never placed again, never before the one before it nor before audio already gone on."""
        at = [None if r is None else base + r for r in rel]
        edge = self.n - MARGIN
        for j in range(len(self.starts) - i, len(at)):
            if at[j] is None or not final and (j + 1 >= len(at) or at[j + 1] is None or at[j + 1] > edge):
                break
            self._set(i + j, max(at[j], (self.starts[-1] if self.starts else -HOP) + HOP, self._released))
        nxt = len(self.starts) - i
        cap = min(at[nxt] if nxt < len(at) and at[nxt] is not None else edge, edge) - SLACK
        self._released = self.n if final else max(self._released, cap)

    def envelope(self) -> list[int]:
        """Every word's start from the envelope, the line all here (for a streamed line the aligner failed at its end)."""
        a = Aligner()
        a.text(self.words, final=True)
        if self._line0:
            a.barrier(self._barrier)
        a.feed(self.from_sample(0))
        a.step()
        a.finish()
        a.step()
        return a.starts

    # ---- output ----

    def step(self) -> list[tuple[int, int]]:
        """New cues (word, sample); a word cued again comes again, moved (its span closed). While the line is held
        whole (`whole`), only an opener's word: the rest once its audio is all here, each cue final."""
        if self.placed or self.streamed:
            out, self._out = self._out, []
            return out
        if self.whole and not self.done:
            if self._barrier and not self.starts:
                on = self._line_onset(0) if self._on is None else self._on
                if on is not None:
                    self._on = on
                    self._set(0, on)
            out, self._out = self._out, []
            return out
        if self._on is None:
            self._on = self._line_onset(0)  # the words' own start: never a breath or a click before them
            if self._on is None:
                if not (self.done and self.words):
                    return []
                self._on = 0
            self._scan = self._on // HOP
        if self._barrier > self.n:  # the opener is still coming in: only its own word
            out, self._out = self._out, []
            if not self.starts:
                self._set(0, self._on)
                out, self._out = self._out, []
            return out
        if self._barrier and self._a == 0 and len(self.words) > 1:
            # the opener is a span of its own (rendered apart): the line's first word is the first onset after it,
            # whatever the quiet between them (live, "see" after "Mm," came 120 ms late, the join being too short a pause)
            on = self._line_onset(self._barrier)
            if on is None and not self.done:
                if not self.starts:
                    self._set(0, self._on)  # the opener's own word, as soon as its sound is there
                out, self._out = self._out, []
                return out
            loud = np.nonzero(self.env[: self._barrier // HOP] >= self._quiet())[0]
            self._span(int(loud[-1] + 1) * HOP if loud.size else self._barrier, on if on is not None else self._barrier, k=1)
        while self._a < len(self.words) and not self._unsure:
            close = self._close()
            if close is None:
                break
            if not self.done and self._a > self._line0:
                self._run(close[0])
                if not self._sure:
                    # which words this span holds is not clear yet (a pause the text does not mark, a comma read
                    # straight on): its audio waits for the whole line's fit (_refit), never a guess sent early
                    self._unsure = True
                    break
            self._span(*close)
        if not self._unsure:
            self._ahead()
        if self.done and self._unsure:
            self._unsure = False
            while self._a < len(self.words):  # the rest, plainly, before the whole line's fit
                close = self._close()
                if close is None:
                    break
                self._span(*close)
            self._ahead()
        if self.done and not self._refit_done and len(self.starts) == len(self.words):
            self._refit_done = True
            self._refit()
        last = {w: at for w, at in self._out}  # a word placed twice in one step goes once, at its final place
        out, self._out = sorted(last.items()), []
        return out

    def _spans(self, frm: int) -> list[tuple[int, int]]:
        """The whole line's voiced spans from `frm`: (onset, end), split at every pause."""
        q, need = self._quiet(), int(PAUSE_S * RATE / HOP)
        out, j, start, run = [], frm // HOP, None, 0
        for j in range(frm // HOP, len(self.env)):
            if self.env[j] >= q:
                if start is None:
                    start = j
                elif run >= need:
                    out.append((start, j - run))
                    start = j
                run = 0
            elif start is not None:
                run += 1
        if start is not None:
            out.append((start, len(self.env) - run))
        return [(a * HOP, b * HOP) for a, b in out if b > a]

    def _refit(self) -> None:
        """The line is all here: its words placed again over all of its spans at once (DP): each span takes the
        run of words that fits it (syllables at the line's own pace; runs ending on punctuation preferred, never
        across a sentence's end without a pause; a short span may be a breath and take none), so a pause the text
        does not mark, a comma read without one, or a long pause after a bridge never parks a word a pause away."""
        a = self._line0
        if len(self.words) - a < 1:
            return
        frm = self.starts[a] if a < len(self.starts) else self._barrier
        spans = self._spans(max(0, frm - 2 * HOP))
        ws = self.words[a:]
        syl = [max(syllables(w), 0.3) for w in ws]
        if not spans or len(spans) > 40:
            return
        voiced = sum(e - o for o, e in spans) / RATE
        pace = voiced / sum(syl)
        n, m = len(ws), len(spans)
        inf = math.inf
        dp = [[inf] * (n + 1) for _ in range(m + 1)]
        arg = [[0] * (n + 1) for _ in range(m + 1)]
        dp[0][0] = 0.0
        cum = np.cumsum([0.0] + syl)
        loud = [float(self.env[o // HOP:e // HOP].max()) for o, e in spans]
        for j in range(1, m + 1):
            o, e = spans[j - 1]
            dur = (e - o) / RATE
            for k in range(n + 1):
                for i in range(k + 1):
                    if dp[j - 1][i] == inf:
                        continue
                    if i == k:  # this span says no word: a breath, a click (quiet next to the words), never a word
                        c = 0.5 if loud[j - 1] < 0.35 * self.peak else 6.0
                    else:
                        group = ws[i:k]
                        fit = abs(math.log(max((cum[k] - cum[i]) * pace, 1e-3) / max(dur, 1e-3)))
                        if fit > 0.7:
                            continue  # far from its length: not this span's words
                        path: list = []
                        if k - i > 1:
                            self._path(syl[i:k], o, e, path)  # how well its words sit on the span's dips
                        c = (FIT_DUR * fit + FIT_PATH * (path[0] if path else 0.0)
                             + (0 if _PUNCT.search(group[-1]) or k == n else FIT_OPEN_END)
                             + sum(FIT_STOP if _STOP.search(w) else FIT_COMMA if _PUNCT.search(w) else 0 for w in group[:-1]))
                    if dp[j - 1][i] + c < dp[j][k]:
                        dp[j][k], arg[j][k] = dp[j - 1][i] + c, i
        if dp[m][n] == inf:
            return
        k, groups = n, []
        for j in range(m, 0, -1):
            i = arg[j][k]
            if k > i:
                groups.append((spans[j - 1], i, k))
            k = i
        for (o, e), i, k in reversed(groups):
            self._set(a + i, o)
            for mm, at in enumerate(self._path(syl[i:k], o, e), 1):
                self._set(a + i + mm, at)

    @property
    def safe(self) -> int:
        """Audio before this sample may be sent on: every word that can start there is cued (and measured, in a
        line's first span)."""
        if self.done:
            return self.n
        if self.streamed:
            return min(self.n, self._released)
        if self.whole:
            return min(self.n, self._barrier) if self.starts else 0  # the opener goes on; the line waits for its end
        cap = FIRST_HOLD_S if self._a == self._line0 else SPAN_HOLD_S
        held = self._a >= self._line0 and self._on is not None and self.n - self._on < cap * RATE
        if held and len(self.starts) > self._a:
            # the line's first span: none of its audio past its first word goes on until it closes and is measured
            # (live the audio comes ~7x faster than it plays: a few tens of ms, once a line)
            return min(self.n, self._on + int(MIN_WORD_S * RATE))
        if self._unsure:
            return min(self.n, self.starts[-1] + int(MIN_WORD_S * RATE)) if self.starts else 0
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

    def _line_onset(self, frm: int) -> int | None:
        """Where a line's speech starts after `frm` (the opener's end): sound that lasts, at a quarter of the level
        of what follows it, so a breath or click before the words is not taken for them (None: not in the audio
        held yet)."""
        q, need, ahead = self._quiet(), int(0.05 * RATE / HOP), int(0.6 * RATE / HOP)
        j = frm // HOP
        stop = self._barrier // HOP if frm < self._barrier else None  # the opener's own word: look within it only
        while j < len(self.env):
            end = j + ahead if stop is None else min(j + ahead, stop)
            if end > len(self.env) and not self.done:
                return None
            level = max(q, 0.25 * float(self.env[j:max(end, j + 1)].max()))
            if all(self.env[j:j + need] >= level) and len(self.env[j:j + need]) == need:
                return j * HOP
            j += 1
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
        best, cost, second, fit = 1, math.inf, math.inf, math.inf
        for k in range(1, left + 1):
            syl = sum(max(syllables(w), 0.3) for w in self.words[self._a:self._a + k])
            inside = self.words[self._a:self._a + k - 1]  # a sentence's end crossed with no pause: unlikely
            c = (0.7 * abs(math.log(syl * self.pace / span)) + (0 if _PUNCT.search(self.words[self._a + k - 1]) else 0.35)
                 + sum(1.2 if _STOP.search(w) else 0.6 if _PUNCT.search(w) else 0 for w in inside))
            if c < cost:
                best, cost, second, fit = k, c, cost, abs(math.log(syl * self.pace / span))
            elif c < second:
                second = c
            if syl * self.pace > 2.5 * span:
                break
        # sure only on a measured pace (4 syllables or more so far), a length within 15 % and a clear margin
        self._sure = (self._paced >= 4 and fit < 0.15 and second - cost > 0.5
                      and bool(_PUNCT.search(self.words[self._a + best - 1])))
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
        self._paced += sum(syl) if a >= self._line0 else 0
        self._a = a + k
        if len(self.starts) > self._a:  # cued ahead into the next span: they move with it
            del self.starts[self._a:]
        self._on = nxt if nxt is not None else end
        self._scan = self._on // HOP

    def _path(self, syl: list[float], on: int, end: int, cost: list | None = None) -> list[int]:
        """The starts of a closed span's words after its first: the one path through the envelope where each word
        lasts about its syllables' share of the span (measured from the word before it, and the last one up to the
        span's end) and starts on a dip (the quiet between two words)."""
        if len(syl) < 2:
            return []
        f0, f1 = on // HOP, max(on // HOP + 1, end // HOP)
        dur = np.array(syl) / sum(syl) * (f1 - f0)
        share = np.cumsum(np.concatenate([[0.0], dur[:-1]])) + f0
        env = self.env[f0:f1] / max(self.peak, 1e-6)
        if env.size == 0:  # a span with no audio under it (live 2026-11-29: a line failed with only its opener): by syllables
            return [int(x) * HOP for x in share[1:]]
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
            here = DIP_W * env[np.clip(pos - f0, 0, len(env) - 1)] + SHARE_W * ((pos - share[m]) / (dur[m - 1] + 5)) ** 2
            back.append(arg)
            prev_pos, prev_cost = pos, total[np.arange(pos.size), arg] + here
            if m == len(syl) - 1:  # the last word lasts to the span's end
                prev_cost = prev_cost + (((f1 - pos) - dur[m]) / (SPREAD * dur[m] + 5)) ** 2
            back[-1] = (back[-1], pos)
        j = int(np.argmin(prev_cost))
        if cost is not None:
            cost.append(float(prev_cost[j]) / (len(syl) - 1))
        out = []
        for arg, pos in reversed(back):
            out.append(int(pos[j]))
            j = int(arg[j])
        return [x * HOP for x in reversed(out)]

    def _ahead(self) -> None:
        """The open span's words not cued yet, from the last cued one, as far as the audio held tells."""
        i = max(len(self.starts), self._a)
        cap = FIRST_HOLD_S if self._a == self._line0 else SPAN_HOLD_S
        if not self.done and i > self._a and self._on is not None and self.n - self._on < cap * RATE:
            return  # the open span: its audio is held until it closes, and its words cued then (exactly)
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
