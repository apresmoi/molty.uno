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
