"""molty_voice/ctc.py: a held line's words placed by forced alignment, and the box falling back on the envelope.

The model's own accuracy is measured on speech with known word starts in tools/sim (tests/test_align_bench.py):
here, the words it is given, the order of its cues, and the box's use of it, with a stand-in for the model."""

import asyncio
import subprocess
import sys
import time

import numpy as np

from molty_voice import ctc
from molty_voice.cues import Aligner

from test_realtime import _turn, run


def test_every_cue_word_is_spelled_as_it_is_spoken():
    cases = {"Mm,": "mm", "Ok,": "okay", "OK.": "okay", "it:": "it", "Juan!": "juan", "you've": "you've", "it’s": "it's",
             "10": "ten", "3.": "three", "3:45": "three forty five", "2026": "two thousand twenty six", "4.5": "four point five",
             "21st": "twenty first", "20th": "twentieth", "$5": "five dollars", "100%": "one hundred percent", "&": "and",
             "e-mails": "e mails", "(both": "both", "Mm-hm?": "mm hm", "\u2014": "", "...": "", "🙂": ""}
    assert {w: ctc.said(w) for w in cases} == cases


def test_a_word_with_nothing_to_place_goes_between_its_neighbours_and_cues_never_go_back():
    words = "Okay: \u2014 that is it. 🙂".split()
    got = ctc.fill([0, None, 8000, 12000, 12000, None], words, 20000)
    assert len(got) == len(words) and all(b >= a + ctc.HOP for a, b in zip(got, got[1:]))
    assert 0 < got[1] < 8000 and 12000 < got[5] < 20000  # between its placed neighbours (the line's end for the last)
    assert ctc.fill([None, None, 5000], ["a", "b", "c"], 9000)[:2] == [0, 2500]  # the line's start for the first


def test_the_most_likely_path_puts_each_letter_where_the_audio_says_it():
    lp = np.full((30, 4), -9.0)
    lp[:, 0] = -0.1  # blank everywhere but at the letters
    for t, k in ((4, 1), (5, 1), (12, 2), (20, 3), (21, 3)):
        lp[t] = -9.0
        lp[t, k] = -0.05
    first, last = ctc.viterbi(lp, [1, 2, 3])
    assert list(first) == [4, 12, 20] and list(last) == [5, 12, 21]
    assert ctc.viterbi(lp[:2], [1, 2, 3]) is None  # fewer frames than letters


def test_placed_starts_come_after_the_opener_in_order_and_once():
    x = (0.2 * np.sin(np.arange(16000) * 2 * np.pi * 180 / 16000)).astype(np.float32)
    opener = np.concatenate([np.zeros(1600, np.float32), x[:6000], np.zeros(800, np.float32)])
    a = Aligner()
    a.text("Mm, see you.".split(), final=True)
    a.barrier(opener.size)
    a.feed(opener)
    assert [i for i, _ in a.step()] == [0]  # the opener's word at its own sound
    a.feed(x)
    assert a.line0 == 1 and a.audio().size == x.size  # the line's audio after the opener, to align
    assert not a.place([0])  # one start for two words: refused
    assert a.place([0, 100])  # a start under the next envelope step is moved, never before the one before it
    assert a.starts[1:] == [opener.size, opener.size + ctc.HOP] and a.starts[0] < a.starts[1]
    a.finish()
    assert a.step() == [(1, opener.size), (2, opener.size + ctc.HOP)] and a.step() == []  # final: never moved
    assert a.safe == a.n


def test_the_forced_aligner_is_never_imported_with_the_option_off():
    code = ("import asyncio, sys\n"
            "from molty_voice.config import Config\n"
            "from molty_voice.realtime import RealtimeFront\n"
            "f = RealtimeFront(Config(engine='realtime', realtime_align='energy'), None, None)\n"
            "asyncio.run(f.warm())\n"
            "assert f.ctc is None and 'onnxruntime' not in sys.modules and 'molty_voice.ctc' not in sys.modules\n")
    subprocess.run([sys.executable, "-c", code], check=True)


class Stand:
    """The forced aligner's stand-in: `how` gives the starts (or None, raises, sleeps); calls are counted."""

    def __init__(self, how):
        self.how, self.calls = how, []

    def starts(self, x, words):
        self.calls.append(list(words))
        return self.how(x, words)


LINE = "Okay: That was me answering a turn twice, Juan. Sorry, it should be fixed now."


def _line(stand):
    async def scenario(relay, fake, bridge):
        bridge.front.ctc = stand
        await relay.send({"t": "tts", "id": "t1", "text": LINE, "front": "inner"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))

    return asyncio.run(run(scenario, fake_kw={"bursts": True}))


def test_a_held_line_takes_the_forced_aligners_starts_each_cued_once_before_its_audio():
    stand = Stand(lambda x, w: [i * 3000 for i in range(len(w))])
    relay, fake, _ = _line(stand)
    assert stand.calls == [LINE.split()]
    sent, cued = 0, {}
    for e in relay.order:
        if e[1] != "t1":
            continue
        if e[0] == "bin":
            sent = e[2] + e[3]
        elif e[0] == "word":
            assert e[2] not in cued and e[3] >= sent, e  # once, and before the audio holding it went on
            cued[e[2]] = e[3]
    assert cued == {i: i * 3000 for i in range(len(LINE.split()))}


def test_a_line_the_aligner_does_not_hear_fails_or_is_too_slow_for_is_cued_from_its_envelope(caplog):
    def boom(x, w):
        raise RuntimeError("no")

    def slow(x, w):
        time.sleep(1.0)
        return [0] * len(w)

    for how, said in ((lambda x, w: None, "does not hear"), (boom, "failed: RuntimeError"), (slow, "over")):
        caplog.clear()
        with caplog.at_level("INFO", logger="molty_voice"):
            relay, fake, _ = _line(Stand(how))
        truth = next(e["starts"] for e in fake.log if e.get("ev") == "words")
        last = {w["i"]: round(w["start_s"] * 16000) for w in relay.of("tts.word", id="t1")}
        assert sorted(last) == list(range(len(LINE.split())))
        assert max(abs(last[i] / 16000 - t) * 1000 for i, t in enumerate(truth)) <= 80, said
        assert any(said in r.getMessage() and "cued from the envelope" in r.getMessage() for r in caplog.records), said


def test_a_fixed_lines_clip_is_aligned_once_and_its_plays_wait_for_nothing(tmp_path, caplog):
    book, clips = tmp_path / "realtime-usage.json", {"realtime_clips": True}

    async def render(relay, fake, bridge):
        await asyncio.sleep(0.8)
        await _turn(relay, "s1")
        for _ in range(150):
            if len(list(tmp_path.glob("line-marin-*.pcm"))) >= 2:
                break
            await asyncio.sleep(0.1)

    asyncio.run(run(render, cfg_extra=clips, fake_kw={"transcript": "hmm."}, usage_path=book))
    stand = Stand(lambda x, w: [i * 1000 for i in range(len(w))])

    async def play(relay, fake, bridge):
        bridge.front.ctc = stand  # before the session opens: its clips load then, and are aligned in the background
        await asyncio.sleep(0.8)
        await _turn(relay, "s1")
        await _turn(relay, "s2")

    with caplog.at_level("INFO", logger="molty_voice"):
        relay, fake, _ = asyncio.run(run(play, cfg_extra=clips, fake_kw={"transcript": "hmm."}, usage_path=book))
    assert stand.calls.count(["Mm-hm?"]) == 1  # two plays, one alignment
    for sid in ("s1", "s2"):
        rid = relay.of("front.reply", stt=sid)[0]["id"]
        assert [w["start_s"] for w in relay.of("tts.word", id=rid)] == [0.0, 0.0625][: len(relay.of("tts.word", id=rid))]
    assert sum("(its clip's, aligned once)" in r.getMessage() for r in caplog.records) == 2


def test_a_line_past_its_budget_is_aligned_as_it_comes_each_cue_once_and_before_its_audio(caplog):
    # the coordinator: a line still arriving after its budget keeps the forced aligner, never the envelope
    truth = [i * 3000 for i in range(len(LINE.split()))]

    class Prefix(Stand):
        def prefix(self, x, words):  # the words whose start is in the audio so far (the window's own samples)
            self.calls.append(len(x))
            base = truth[len(LINE.split()) - len(words)]
            return [t - base if t - base < x.size else None for t in truth[len(LINE.split()) - len(words):]]

    stand = Prefix(lambda x, w: [t - truth[len(LINE.split()) - len(w)] for t in truth[len(LINE.split()) - len(w):]])

    async def scenario(relay, fake, bridge):
        bridge.front.ctc = stand
        await relay.send({"t": "tts", "id": "t1", "text": LINE, "front": "inner"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))

    with caplog.at_level("INFO", logger="molty_voice"):
        relay, fake, _ = asyncio.run(run(scenario, cfg_extra={"realtime_hold_answer_ms": 200}, fake_kw={"bursts": True, "speed": 2.0}))
    assert any("aligned as it comes" in r.getMessage() for r in caplog.records)
    assert len(stand.calls) >= 3  # aligned again as the audio came
    sent, cued, before_end = 0, {}, 0
    for e in relay.order:
        if e[1] != "t1":
            continue
        if e[0] == "bin":
            sent = e[2] + e[3]
        elif e[0] == "word":
            assert e[2] not in cued and e[3] >= sent, e  # once, never moved, before the audio holding it
            cued[e[2]] = e[3]
            before_end += sent < sum(x[3] for x in relay.order if x[0] == "bin" and x[1] == "t1")
    assert cued == dict(enumerate(truth))
    assert before_end >= len(truth) // 2  # most words went on while the line was still coming


def test_the_path_of_a_long_line_has_no_overflow():
    # live 2026-11-28: every inner answer over ~63 letters (11 s, 165 chars) failed with OverflowError and was cued from
    # its envelope: the backtrace's state index (a Python int) took the int8 type of the step it subtracted (NumPy 2)
    target = [1 + i % 26 for i in range(140)]  # 140 letters: 281 states
    T = 600
    lp = np.full((T, 28), -9.0)
    for t in range(T):
        lp[t, target[min(len(target) - 1, t * len(target) // T)]] = -0.1
    path = ctc.viterbi(lp, target)
    assert path is not None and (np.diff(path[0]) >= 0).all() and path[0][-1] > 500


def test_an_11_second_30_word_line_is_aligned_word_by_word_not_from_its_envelope():
    import pytest

    from molty_voice import say

    if not say.available():
        pytest.skip("macOS speech: a long line with known word starts")
    al, why = ctc.load(local_only=True)
    if al is None:
        pytest.skip(f"the forced aligner: {why}")
    text = ("Your calendar has the team standup at ten in the big room, then lunch with Sam at noon, the dentist at three "
            "on Main Street, and a call with your sister at six tonight.")
    got = say.render(text)
    assert got is not None
    x, truth = got
    assert len(text.split()) >= 30 and x.size / say.RATE > 8
    starts = al.starts(x, text.split())
    assert starts is not None and len(starts) == len(truth)
    err = np.abs(np.array(starts) - np.array(truth)) / say.RATE * 1000
    assert np.median(err) < 40 and np.mean(err <= 80) >= 0.9, err.round()


def test_a_vowel_word_right_after_a_vowel_is_not_placed_late():
    # rig 2026-11-29: the composed "Okay, from now on: ... unless you ask." had "on:" +93 ms and "ask." +102 ms (no
    # consonant at the boundary: the model emits the next word's first letter late); a pause before it ("agree, or") is kept
    import pytest

    from molty_voice import say

    if not say.available():
        pytest.skip("macOS speech: lines with known word starts")
    al, why = ctc.load(local_only=True)
    if al is None:
        pytest.skip(f"the forced aligner: {why}")
    for text, k in (("Okay, from now on: I won't say I'm a cat unless you ask.", (4, 12)), ("Do you agree, or are you only asking?", (3,))):
        x, truth = say.render(text)
        err = (np.array(al.starts(x, text.split())) - np.array(truth)) / say.RATE * 1000
        assert all(abs(err[i]) <= 70 for i in k), (text, err.round())
