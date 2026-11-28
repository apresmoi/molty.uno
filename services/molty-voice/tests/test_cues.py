"""molty_voice/cues.py: word cues found in the audio."""

import numpy as np

from molty_voice.audio import Resampler
from molty_voice.cues import Aligner
from molty_voice.fake_realtime import spoken_words


def _at16(y):
    rs = Resampler(24000, 16000)
    return np.concatenate([rs.process(y), rs.flush()])


def test_the_word_after_the_opener_starts_at_the_lines_first_sound_whatever_the_join():
    # live 2026-11-28 (run 10): "Mm, see you.": "see" showed 120 ms late, the join being too short a pause
    opener = _at16(spoken_words("Mm,", 3)[0])[: int(0.35 * 16000)]
    for gap in (0.0, 0.03, 0.2):
        y, st = spoken_words("see you.", 5)
        line = _at16(y)[int(0.06 * 16000):]  # its own leading quiet cut: the join is `gap` of silence
        line = np.concatenate([np.zeros(int(gap * 16000), np.float32), line])
        a = Aligner()
        a.text("Mm, see you.".split(), final=True)
        a.barrier(opener.size)  # before its audio, as the box does
        a.feed(opener)
        a.step()
        assert a.safe == opener.size  # the opener goes on whole: no word can start inside it
        for k in range(0, line.size, 1600):
            a.feed(line[k:k + 1600])
            a.step()
        a.finish()
        a.step()
        truth = opener.size + int((gap + st[0] - 0.06) * 16000)
        assert abs(a.starts[1] - truth) <= 0.03 * 16000, (gap, a.starts[1], truth)
