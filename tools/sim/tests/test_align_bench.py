"""The word aligners on speech whose word starts are known (molty_sim/align_bench.py): fixed thresholds, so a
regression fails. macOS only (its speech synthesizer makes the truth); the forced aligner's half needs
molty-voice[align] and its model already downloaded (`molty-sim align-bench` fetches it)."""

import numpy as np
import pytest

from molty_sim import align_bench as ab

pytestmark = pytest.mark.skipif(not ab.available(), reason="the synthetic truth needs macOS and swiftc")


@pytest.fixture(scope="module")
def lines():
    return ab.truth_set()


def test_the_energy_aligner_is_no_worse_than_it_was(lines):
    # measured 2026-11-28: mean 122 ms, 59% within 80 ms (live, against whisper-1: mean 126 ms, 41% within 80 ms)
    r = ab.score(lines, lambda x, w: ab.energy(x, w))
    s = ab.stats(r["errs"])
    assert s["words"] >= 800 and s["mean"] <= 135 and s["within80"] >= 55, s


def test_forced_alignment_places_words_on_their_sound(lines):
    from molty_voice import ctc

    al, why = ctc.load(local_only=True)
    if al is None:
        pytest.skip(why)
    r = ab.score(lines, al.starts)
    s, nat = ab.stats(r["errs"]), ab.stats(r["errs"][r["natural"]])
    # measured 2026-11-28: all voices mean 20.7 ms, p95 61, 98% within 80 ms; natural voices mean 17.1, p95 48, worst 138
    assert s["mean"] <= 24 and s["p95"] <= 70 and s["within80"] >= 97, s
    assert nat["mean"] <= 20 and nat["p95"] <= 55 and nat["worst"] <= 160, nat
    assert r["fell"] <= 4, r["fell"]  # lines it did not hear (robotic voices): on the envelope
    t = r["times"]
    assert np.mean(t[t[:, 0] < 3, 1]) < 0.15 and np.mean(t[t[:, 0] >= 4.5, 1]) < 0.4  # a 2 s line, a 6 s line


def test_a_line_aligned_as_it_comes_lands_as_well_and_no_cue_moves(lines):
    # a line still arriving past its budget: the audio so far against the text, every 250 ms of audio (realtime._stream)
    from molty_voice import ctc
    from molty_voice.cues import Aligner

    al, why = ctc.load(local_only=True)
    if al is None:
        pytest.skip(why)
    errs = []
    for m in [m for m in lines if m["natural"]]:
        words, x = m["text"].split(), m["x"]
        a = Aligner()
        a.text(words, final=True)
        a.stream()
        sent, first = 0, {}
        for k in range(0, x.size, 4000):
            a.feed(x[k:k + 4000])
            i, base = a.window()
            rel = al.prefix(a.from_sample(base), words[i:])
            if rel is not None:
                a.release(i, base, rel)
            for w, at in a.step():
                assert w not in first and at >= sent, (m["text"], w)  # once, before the audio holding it
                first[w] = at
            sent = max(sent, a.safe)
        i, base = a.window()
        rest = al.starts(a.from_sample(base), words[i:])
        a.release(i, base, rest, final=True) if rest is not None else a.release(0, 0, a.envelope(), final=True)
        a.finish()
        for w, at in a.step():
            assert w not in first and at >= sent
            first[w] = at
        assert sorted(first) == list(range(len(words)))
        errs += [(first[i] - t) * 1000 / 16000 for i, t in enumerate(m["starts"])]
    s = ab.stats(np.array(errs))
    # measured 2026-11-28: mean 18 ms, p95 50, worst 150 (held whole: 17.1, 48, 138)
    assert s["mean"] <= 22 and s["p95"] <= 60 and s["worst"] <= 180, s
    print(s)
