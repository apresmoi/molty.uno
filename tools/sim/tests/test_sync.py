"""molty_sim/sync.py: the glass's reveal of each word against its sound."""

from molty_sim import sync
from molty_sim.device import SayRec


def rec(cues, text="one two three four"):
    r = SayRec(job="j", text=text, cmd_at=0.0, cues_on=True)
    for k in range(4):  # four frames of 0.32 s, played back to back from t=1.0
        r.frames.append({"at": 0.5 + 0.1 * k, "seq": k, "n": 5120, "offset": 5120 * k, "play_at": 1.0 + 0.32 * k, "cues": 0})
    r.samples = 4 * 5120
    r.cues = cues
    return r


def test_a_word_shows_at_its_latest_cue_in_time_and_a_late_cue_at_once():
    truth = {0: 0, 1: 8000, 2: 12000, 3: 16000}
    r = rec([(0, 0, 0.5), (1, 7000, 0.5), (1, 8000, 1.2),  # moved before the speaker got there: the new place
             (2, 12000, 0.5), (2, 11000, 1.9),  # moved after it showed (at 12000, t=1.75): too late to count
             (3, 15000, 1.0 + 16800 / 16000)])  # cued after its sample played: shown at once, when it came
    errs = {e["i"]: e["err_ms"] for e in sync.errors(r, truth)}
    assert errs == {0: 0, 1: 0, 2: 0, 3: 50}


def test_an_uncued_word_has_no_reveal_and_the_report_fails_it():
    r = rec([(0, 0, 0.5), (1, 8000, 0.5), (3, 16000, 0.5)])
    assert sync.reveals(r, 4)[2] is None
    _, bad, _ = sync.report({"j": r}, [{"ev": "words", "words": r.text.split(), "starts": [0, 0.5, 0.75, 1.0], "total_s": 1.28}])
    assert any("no cue" in b for b in bad)


def test_two_cues_for_a_word_in_one_header_count_in_the_order_received():
    r = rec([(0, 0, 0.5), (1, 9000, 0.5), (1, 8000, 0.5), (2, 12000, 0.5), (3, 16000, 0.5)])
    assert sync.reveals(r, 4)[1] == 8000


def test_live_truth_finds_the_sound_after_each_pause():
    import numpy as np
    from molty_voice.audio import Resampler
    from molty_voice.fake_realtime import spoken_words

    text = "Got it: You have the team standup at ten and the dentist at three. Then nothing until 6, enjoy the evening."
    y, starts = spoken_words(text, 4, ())
    rs = Resampler(24000, 16000)
    z = np.concatenate([rs.process(y), rs.flush()])
    r = SayRec(job="j", text=text, cmd_at=0.0, cues_on=True)
    r.pcm = [(z * 32767).astype("<i2").tobytes()]
    truth = sync.pause_truth(r)
    words = text.split()
    assert sorted(truth) == [i + 1 for i, w in enumerate(words[:-1]) if w[-1] in ",.:"]
    assert all(abs(truth[i] / 16000 - starts[i]) < 0.03 for i in truth)


def test_a_word_shows_no_sooner_than_its_text_and_never_without_it():
    r = rec([(0, 0, 0.5), (1, 8000, 0.5), (2, 12000, 0.5), (3, 16000, 0.5)])
    r.texts = [(0.5, 2), (1.0 + 13000 / 16000, 3)]  # cmd say: two words; say_text: the third, after its sound
    rv = sync.reveals(r, 4)
    assert rv[:2] == [0, 8000] and round(rv[2]) == 13000 and rv[3] is None


def test_word_truth_matches_every_word_from_the_timestamps_and_never_shows_the_key(monkeypatch):
    import json as _json

    seen = {}

    class Resp:
        def __init__(self, body):
            self.body = body

        def read(self):
            return self.body

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def fake_open(req, timeout=0):
        seen["auth"], seen["body"] = req.headers.get("Authorization"), req.data
        return Resp(_json.dumps({"words": [{"word": "one", "start": 0.0}, {"word": "two", "start": 0.5}, {"word": "three", "start": 0.75},
                                           {"word": "four", "start": 1.0}]}).encode())

    monkeypatch.setattr(sync.urllib.request, "urlopen", fake_open)
    r = rec([(0, 0, 0.5), (1, 8000, 0.5), (2, 12000, 0.5), (3, 16000, 0.5)])
    r.pcm = [bytes(2 * 5120 * 4)]
    assert sync.word_truth(r, "sk-test") == {0: 0, 1: 8000, 2: 12000, 3: 16000}
    assert seen["auth"] == "Bearer sk-test" and b'name="timestamp_granularities[]"\r\n\r\nword' in seen["body"]

    def failing(req, timeout=0):
        raise OSError("boom sk-test")

    monkeypatch.setattr(sync.urllib.request, "urlopen", failing)
    try:
        sync.word_truth(r, "sk-test")
    except RuntimeError as e:
        assert "sk-test" not in str(e)
