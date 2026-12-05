"""The haru engine without a GPU: the pacing layout, the hold, the ears, the gate, the filler choice, the backchannel cap,
and the socket end to end on a fake Haru session (barge-in within 2 frames, a forced line's events)."""

import asyncio
import base64
import json
import time

import numpy as np
import pytest

from molty_voice import brief, haru
from molty_voice.config import Config
from molty_voice.haru import FRAME, Backchannels, Ears, Mouth, gate, layout

PAD, EOP = 0, 1


class View:
    """Haru's side of one frame, scripted: its wish to speak and what it would pick."""

    def __init__(self, p: float = 0.0, pick=None):
        self.p, self.pick, self.asked = p, pick, []

    def p_speak(self) -> float:
        return self.p

    def sample(self, ids):
        self.asked.append(list(ids))
        return self.pick(ids) if self.pick else ids[0]


# ---------------- pacing ----------------


def test_layout_one_piece_per_frame_three_pads_and_eop_after_each_inner_sentence():
    ids, pieces = [10, 11, 12, 13], [" Yep", ",", " it's", " Dude."]
    assert [t for t, _ in layout(ids, pieces, PAD, EOP)] == [EOP, 10, 11, 12, 13]  # one sentence: no PADs inside, none after
    ids, pieces = [10, 11, 12, 13], [" Hi", ".", " See", " you."]
    seq = layout(ids, pieces, PAD, EOP)
    assert [t for t, _ in seq] == [EOP, 10, 11, PAD, PAD, PAD, EOP, 12, 13]
    assert "".join(p for _, p in seq) == " Hi. See you."  # each piece's text at its frame


def test_mouth_forces_its_queue_then_keeps_pad_never_sampling():
    m = Mouth(PAD, EOP)
    m.say([EOP, 10, 11])
    v = View(p=0.9)
    assert [m.choose(v) for _ in range(6)] == [EOP, 10, 11, PAD, PAD, PAD]
    assert v.asked == []  # nobody listening: no wish read, nothing sampled


# ---------------- the hold and the ears ----------------


def test_hold_keeps_pad_while_the_person_speaks_whatever_haru_wants():
    m = Mouth(PAD, EOP)
    m.listen(True)
    m.loud, m.quiet_s = True, 0.0
    v = View(p=0.95, pick=lambda ids: ids[-1])  # Haru would speak at once, and pick a word if asked
    assert {m.choose(v) for _ in range(30)} == {PAD}
    assert not m.turn_ended
    assert all(set(a) <= {PAD, EOP} for a in v.asked) or v.asked == []  # never asked for a free word


def test_ears_never_end_a_turn_on_harus_wish_alone():
    e = Ears(p_turn=0.15, hold_s=1.2, quiet_s=0.25)
    e.words = True
    assert not e.frame(True, 0.0, 0.9)  # speaking: never, however much Haru wants to
    assert not e.frame(True, 0.0, 0.9)
    assert not e.frame(False, 0.4, 0.9)  # Haru wants to, but the STT's last word ends no sentence: the STT decides
    assert not any(e.frame(False, 0.4 + 0.13 * k, 0.9) for k in range(20))  # nor after any quiet (the STT's hold does)


def test_ears_end_it_earlier_when_haru_agrees_with_a_sentence_end():
    e = Ears(p_turn=0.15, hold_s=1.2, quiet_s=0.25)
    e.frame(True, 0.0, 0.0)
    e.frame(True, 0.0, 0.3)  # Haru's wish on the frame their voice ends in
    e.words, e.said_end = True, True
    assert e.over(0.2) is None and e.over(0.26) == "haru"  # quiet 0.25 s after a sentence's end, Haru agreeing
    e.reset()
    e.frame(True, 0.0, 0.0)
    e.frame(True, 0.0, 0.05)
    e.words, e.said_end = True, True
    assert e.frame(False, 0.6, 0.05) is None  # a sentence's end, but Haru does not agree: the STT's own rule decides


def test_ears_end_a_turn_with_no_words_after_the_hold_and_need_speech_first():
    e = Ears(p_turn=0.15, hold_s=1.2)
    assert not any(e.frame(False, 2.0, 0.9) for _ in range(20))  # nobody spoke: never a turn end
    e.reset()
    e.frame(True, 0.0, 0.0)
    e.frame(True, 0.0, 0.0)
    ended = [e.frame(False, 0.13 * (k + 1), 0.01) for k in range(10)]
    assert ended.index("no words") == 9  # a hum (the STT wrote no word): quiet 1.3 s, past the 1.2 s hold


def test_mouth_reports_the_turn_end_and_stops_listening():
    m = Mouth(PAD, EOP, Ears(p_turn=0.1))
    m.listen(True)
    m.loud, m.quiet_s = True, 0.0
    m.choose(View(0.0))
    m.choose(View(0.5))
    m.ears.words = m.ears.said_end = True
    m.loud, m.quiet_s = False, 0.5
    assert m.choose(View(0.5)) == PAD and m.turn_ended == "haru" and not m.listening


# ---------------- backchannels ----------------


def test_backchannel_cap_none_in_the_first_seconds_then_one_each_four():
    b = Backchannels(every_s=4.0, after_s=1.5)
    assert not b.ok(1.0)
    assert b.ok(1.6)
    b.mark(1.6)
    assert not b.ok(5.0)
    assert b.ok(5.7)


def test_backchannel_haru_picks_moment_and_word_among_the_allowed_only():
    m = Mouth(PAD, EOP, Ears(p_turn=0.99))
    m.bc = {20: ("mm", []), 30: ("makes sense", [31])}
    m.banned = {20}
    m.listen(True)
    m.loud, m.quiet_s = True, 0.0
    v = View(p=0.05, pick=lambda ids: ids[-1])  # Haru takes every moment it is offered
    out = [m.choose(v) for _ in range(60)]  # 8 s of speech
    assert out.count(EOP) == 2  # its moments: after 1.5 s, then 4 s later; never more
    i = out.index(EOP)
    assert i * haru.FRAME_S >= 1.5 - haru.FRAME_S
    assert out[i + 1:i + 3] == [30, 31]  # the word it picked, the rest of it forced
    assert [w for w, _ in m.events] == ["makes sense", "makes sense"]
    assert all(set(a) <= {PAD, EOP} or set(a) == {30} for a in v.asked)  # the banned "mm" never offered


def test_loudness_counts_the_quiet_to_the_20_ms_across_frames():
    x = np.zeros(FRAME, np.float32)
    x[:480] = 0.3  # voice in its first 20 ms
    assert haru.loudness(x) == (True, pytest.approx(0.1133, abs=1e-3))
    assert haru.loudness(np.zeros(FRAME, np.float32), 0.1133)[1] == pytest.approx(0.2466, abs=1e-3)


def test_backchannels_from_the_model_held_to_the_menu_and_the_rules():
    assert haru.backchannels("oh no, mm, ah", set()) == ["oh no", "mm", "ah"]
    assert haru.backchannels("bloop, right, cat", {"right"}) == ["mm", "yeah"]  # nothing left: the defaults, minus banned
    assert haru.placement(1.0, [(0.5, 1.2)]) == "words" and haru.placement(1.3, [(0.5, 1.2), (1.5, 2.0)]) == "pause"


# ---------------- the gate ----------------


def test_gate_takes_the_early_words_only_when_the_end_did_not_change_them():
    assert gate("hey dude how is it", "Hey dude, how is it going?")  # two plain words more
    assert not gate("what is on my", "what is on my calendar today and tomorrow")  # three more
    assert not gate("I want the moon", "I want the moon, but not today")  # a turn of meaning
    assert not gate("tell me about the", "tell me about why")  # a question word
    assert not gate("show me my chart", "show me your chart")  # the words before changed
    assert not gate("", "hello")


# ---------------- the filler ----------------


def test_filler_fits_the_turn_and_never_repeats():
    assert brief.filler("what is on my calendar") == "Hm,"
    assert brief.filler("what is on my calendar", last="Hm,") == "Mm,"
    assert brief.filler("thanks") == "Okay,"
    assert brief.filler("I just got back from the dentist") == "Right,"
    assert brief.filler("I just got back", last="Right,") == "Mm,"
    assert brief.filler("thanks", last="Okay,") == "Yep,"  # "Yep," only before small talk (never before a holding line)
    assert all(not brief.is_holding(f + " your calendar, one moment.") for f in ["Yep,"])  # (why)
    assert brief.filler("I just got back", fillers=["Mm,"]) == "Mm,"  # only those rendered
    assert brief.filler("hi", last="Mm,", fillers=["Mm,"]) == "Mm,"  # nothing else left


def test_after_opener_drops_the_fillers_own_word_and_keeps_mm_lines_as_before():
    assert brief.after_opener("Yep, it's Dude.", "Yep,") == "it's Dude."
    assert brief.after_opener("Okay, your calendar, let me check.", "Okay,") == "your calendar, let me check."
    assert brief.after_opener("Yep, it's Dude.") == "yep, it's Dude."  # "Mm," (the realtime engine): as before
    assert brief.after_opener_rule(["Mm,"]) == brief.AFTER_OPENER and brief.after_opener_rule(brief.FILLERS) == brief.AFTER_FILLER


# ---------------- the socket on a fake Haru ----------------


class FakeTok:
    def encode(self, text, add_special_tokens=False):
        class E:
            ids = [100 + i for i, _ in enumerate(text.split())]
        self.last = text.split()
        return E()

    def decode(self, ids):
        return " " + self.last[ids[0] - 100]


class FakeSession:
    """Haru: each frame its mouth's token; sound on a frame after a word piece (its audio follows its text)."""

    def __init__(self, mouth):
        self.mouth, self.tokens, self.prev = mouth, [], PAD

    def step(self, x):
        time.sleep(0.004)  # a GPU step (31 ms on the box): a line takes a while
        tok = self.mouth.choose(View(0.5 if self.mouth.quiet_s > 0 else 0.0))
        voiced = self.prev >= 100
        self.prev = tok
        self.tokens.append(tok)

        class F:
            audio = (np.full(FRAME, 0.2, np.float32) if voiced else np.zeros(FRAME, np.float32))
            token = tok
        return F()


class FakeHaru:
    def __init__(self):
        self.cfg = Config(engine="haru", haru_turn_p=0.12, haru_turn_hold_s=1.2)
        self.pad, self.eop = PAD, EOP
        self.gate, self.bc, self.step_ms, self.turns, self.lags = haru.GateStats(), haru.BcStats(), [], {}, []
        self.tok = FakeTok()
        self.sessions = []

        class LLM:
            def line(self, system, user, n):
                return ("SELF" if system == brief.CLASSIFY else "Not much, just thinking."), 5
        self.llm = LLM()

    def tokens(self, text):
        self.asked = getattr(self, "asked", []) + [text]
        ws = text.split()
        return tuple(100 + i for i in range(len(ws))), tuple(" " + w for w in ws)

    def session(self, instructions, mouth):
        s = FakeSession(mouth)
        self.sessions.append(s)
        return s

    def summary(self):
        return "fake"


class FakeStt:
    def __init__(self, *a, on_word=None, on_turn_end=None, **k):
        self.on_word, self.on_turn_end = on_word, on_turn_end

    async def open(self):
        pass

    async def feed_model(self, x):
        if self.on_word:
            await self.on_word("hello there.")
        if self.on_turn_end and not np.any(x):  # the kyutai engine's rule: a pause after a sentence's end
            await self.on_turn_end()

    async def finish(self):
        return "hello there"

    async def close(self):
        pass


def _pcm(x: np.ndarray) -> str:
    return base64.b64encode((x * 32767).astype("<i2").tobytes()).decode()


async def _events(sock, out: list, stop):
    async for raw in sock:
        out.append(json.loads(raw))
        if stop(out):
            return


def test_socket_forces_a_line_then_stops_within_two_frames_when_the_person_barges_in(monkeypatch):
    monkeypatch.setattr("molty_voice.kyutai.SttSession", FakeStt)

    async def go():
        h = FakeHaru()
        sock = haru.HaruSocket(h)
        await sock.send(json.dumps({"type": "session.update", "session": {"type": "realtime", "instructions": "You are Dude, talking with the person"}}))
        out: list = []
        reader = asyncio.ensure_future(_events(sock, out, lambda o: any(e["type"] == "response.done" for e in o)))
        line = " ".join(f"word{i}" for i in range(40))
        await sock.send(json.dumps({"type": "response.create", "response": {"input": [{"type": "message", "role": "user",
                                                                                    "content": [{"type": "input_text", "text": line}]}]}}))
        while not any(e["type"] == "response.output_audio.delta" for e in out):
            await asyncio.sleep(0.01)
        # a listen opens and the person speaks over the line
        await sock.send(json.dumps({"type": "input_audio_buffer.clear"}))
        await sock.send(json.dumps({"type": "session.update", "session": {"type": "realtime", "audio": {"input": {"turn_detection": {"type": "x"}}}}}))
        n0 = len(h.sessions[0].tokens)
        await sock.send(json.dumps({"type": "input_audio_buffer.append", "audio": _pcm(np.full(FRAME, 0.3, np.float32))}))
        await asyncio.wait_for(reader, 5)
        done = next(e for e in out if e["type"] == "response.done")
        assert done["response"]["status"] == "cancelled" and done["response"]["status_details"]["reason"] == "turn_detected"
        after = h.sessions[0].tokens[n0:]
        await asyncio.sleep(0.3)
        after = h.sessions[0].tokens[n0:]
        assert after[1:] and set(after[1:]) == {PAD}  # at most the frame in flight, then PAD (within 2 frames)
        await sock.close()

    asyncio.run(go())


def test_socket_ends_the_turn_by_haru_and_answers_the_decision_early(monkeypatch):
    monkeypatch.setattr("molty_voice.kyutai.SttSession", FakeStt)

    async def go():
        h = FakeHaru()
        sock = haru.HaruSocket(h)
        await sock.send(json.dumps({"type": "session.update", "session": {"type": "realtime", "instructions": "You are Dude, talking with the person"}}))
        await sock.send(json.dumps({"type": "molty.context", "decide": "CTX\n" + haru.PERSON_NOW, "talk": "TALK", "banned": []}))
        out: list = []
        reader = asyncio.ensure_future(_events(sock, out, lambda o: any(e["type"].endswith("transcription.completed") for e in o)))
        await sock.send(json.dumps({"type": "input_audio_buffer.clear"}))
        await sock.send(json.dumps({"type": "session.update", "session": {"type": "realtime", "audio": {"input": {"turn_detection": {"type": "x"}}}}}))
        for _ in range(4):
            await sock.send(json.dumps({"type": "input_audio_buffer.append", "audio": _pcm(np.full(FRAME, 0.3, np.float32))}))
        for _ in range(3):
            await sock.send(json.dumps({"type": "input_audio_buffer.append", "audio": _pcm(np.zeros(FRAME, np.float32))}))
        await asyncio.wait_for(reader, 5)
        kinds = [e["type"] for e in out]
        assert kinds.index("input_audio_buffer.speech_started") < kinds.index("input_audio_buffer.speech_stopped") < kinds.index("input_audio_buffer.committed")
        assert next(e for e in out if e["type"] == "molty.partial")["text"] == "hello there."
        assert h.turns == {"stt": 1}  # ended by the STT's own rule, as the kyutai engine
        sock.early = haru.Early("hello there.", "SELF", "self")  # (decided while they spoke)
        assert await sock._decide("CTX\n" + haru.PERSON_NOW + "hello there.") == "SELF"
        assert h.gate.exact == 1
        await sock.close()

    asyncio.run(go())


def test_adapt_has_no_daily_cap_and_says_the_filler_at_the_turns_end():
    c = haru.adapt(Config(engine="haru"))
    assert c.realtime_daily_minutes == 0 and c.realtime_hold_opener_ms == 800 and Config().realtime_hold_opener_ms == 0
    assert c.realtime_opener_at_end and list(c.realtime_fillers) == list(brief.FILLERS) and not c.realtime_speculate
    assert Config(engine="haru").front_key() == "local" and Config().front_key() == ""


@pytest.mark.parametrize("line", ["Hi. See you.", "One moment, let me check."])
def test_layout_text_is_the_line(line):
    ids = list(range(100, 100 + len(line.split())))
    pieces = [" " + w for w in line.split()]
    assert "".join(p for _, p in layout(ids, pieces, PAD, EOP)).strip() == line


def test_cache_order_moves_what_changes_each_turn_last_and_keeps_every_line():
    t = brief.talker("Dude", "", "", ["asked \"x\", answered: Hi there."], "", "CARD LINE ONE\nCARD LINE TWO", "") + brief.last_turns([("hey", "Hi.")])
    out = haru.cache_order(t)
    assert sorted(out.split("\n")) == sorted(t.split("\n"))
    assert out.index("CARD LINE TWO") < out.index("talks like this") < out.index("The conversation so far")
    assert out.endswith("Molty: Hi.")


def test_a_vetted_reply_sends_its_words_before_the_audio_held_for_it():
    """realtime.py _vet: a talker reply held until its first words are read (the haru engine's whole lines come in a
    burst) goes on text first; audio first left its words cued late on the device (a drive's rhythm check)."""
    from molty_voice.realtime import RealtimeFront, _Speech

    out: list = []

    async def js(m):
        out.append(("json", m.get("t")))

    async def bn(b):
        out.append(("bin", len(b)))

    async def go():
        f = RealtimeFront(Config(engine="haru"), js, bn)
        s = _Speech(sid="r1", kind="reply", talk=True, vetted=False, announced=True)
        s.said = "It's going fine here. "
        s.al.whole = False  # (a line after its opener: cued as it comes)
        x = np.zeros(16000, np.float32)
        x[1600:14000] = 0.1 * np.sin(np.arange(12400) / 3)  # a voice after a quiet lead
        s.prevet = [x]
        await f._vet(s, done=True)
        await f._end_speech(s, None)  # (its audio all here: the rest of it cued and sent)
        return out

    got = asyncio.run(go())
    kinds = [k if k == "bin" else t for k, t in got]
    assert "tts.text" in kinds and "bin" in kinds and kinds.index("tts.text") < kinds.index("bin")


def test_decide_order_puts_the_cards_before_what_changes_and_keeps_every_part():
    t = brief.classify_input("Dude", "", "fact one", ["a line"], [("hey", "Hi.")], "what now?", "CARD A\nCARD B", "Birthday: 1990-06-03")
    out = haru.decide_order(t)
    assert sorted(out.splitlines()) == sorted(t.splitlines())
    assert out.index("CARDS:") < out.index("FACTS:") < out.index("KNOWN:") < out.index("SAID:") and out.endswith("THE PERSON NOW: what now?")


def test_a_line_is_forced_as_a_sentence_begins_and_shown_as_given(monkeypatch):
    """A line after the opener ("your calendar, ...") is forced capitalised after a run-in of PADs (forced cold and
    lower case, short lines came out garbled), its words on the screen as given, and the response waits for its audio
    to be quiet QUIET_FRAMES frames (2 cut lines at a comma's pause)."""
    monkeypatch.setattr("molty_voice.kyutai.SttSession", FakeStt)

    async def go():
        h = FakeHaru()
        sock = haru.HaruSocket(h)
        await sock.send(json.dumps({"type": "session.update", "session": {"type": "realtime", "instructions": "You are Dude, talking with the person"}}))
        out: list = []
        reader = asyncio.ensure_future(_events(sock, out, lambda o: any(e["type"] == "response.done" for e in o)))
        await sock.send(json.dumps({"type": "response.create", "response": {"input": [{"type": "message", "role": "user",
                                                                                    "content": [{"type": "input_text", "text": "your calendar, let me check."}]}]}}))
        await asyncio.wait_for(reader, 5)
        await sock.close()
        return h, out

    h, out = asyncio.run(go())
    assert h.asked[-1] == "Your calendar, let me check."
    toks = h.sessions[0].tokens
    first = toks.index(EOP)
    assert toks[first - haru.RUN_IN:first] == [PAD] * haru.RUN_IN and toks[first + 1] == 100
    said = "".join(e["delta"] for e in out if e["type"] == "response.output_audio_transcript.delta")
    assert said.split() == ["your", "calendar,", "let", "me", "check."]
    assert haru.QUIET_FRAMES >= 5


def test_the_quiet_between_the_opener_and_its_line_goes_on_at_its_pace():
    """realtime_opener_at_end: the opener sounds at once, its line comes later: quiet goes on the stream meanwhile, at
    the pace it plays (a dry speaker let the device's clock run past the stream's: words shown late, rhythm failed)."""
    from molty_voice.realtime import GAP_LEAD_S, RealtimeFront, _Speech

    sent: list[int] = []

    async def js(m):
        pass

    async def bn(b):
        sent.append(len(b))

    async def go():
        f = RealtimeFront(haru.adapt(Config(engine="haru")), js, bn)
        s = _Speech(sid="r1", kind="reply", announced=True, opener="playing")
        y = (0.2 * np.sin(np.arange(4800) / 4)).astype(np.float32)  # the opener ("Mm,", 0.3 s), as _play_opener sends it
        s.said = "Mm, "
        await f._said(s, False)
        s.al.barrier(s.al.n + y.size)
        await f._audio_out(s, y)
        s.opener, s.gap_from, n0 = "done", s.samples, sum(sent)
        task = asyncio.ensure_future(f._fill_gap(s, time.monotonic() - 0.5))
        await asyncio.sleep(0.2)
        s.heard_line = True  # its line's audio came: no more quiet
        await task
        return s, n0

    s, n0 = asyncio.run(go())
    assert abs((s.samples - s.gap_from) / 16000 - (0.7 + GAP_LEAD_S)) < 0.12  # 0.5 s before, 0.2 s while it ran, the lead
    assert sum(sent) - n0 >= 0.6 * 16000 * 2  # sent on at once, not held for cues (no word of the line in it)


def test_a_line_is_not_over_before_haru_has_voiced_it():
    """Forced back to back, a line Haru had not spoken yet when its pieces were all forced (its audio lags its text)
    was ended on quiet frames: its voice went into the next line's response (a rendered clip held another line)."""
    r = haru._Out("r", "i", None, "one two three four", [EOP, 100, 101, 102, 103], ["", " one", " two", " three", " four"])
    sock = haru.HaruSocket.__new__(haru.HaruSocket)
    sock.h, sock.resp, sock._closed, sock._out = FakeHaru(), r, False, asyncio.Queue()

    class F:
        def __init__(self, v):
            self.audio = np.full(FRAME, v, np.float32)

    for _ in range(5 + haru.QUIET_FRAMES + 2):
        sock._speak(r, F(0.0))  # all forced, and quiet: Haru has not spoken it yet
    assert not r.status
    for v in [0.2] * 4 + [0.0] * haru.QUIET_FRAMES:
        sock._speak(r, F(v))
    assert r.status == "completed"


def test_harus_own_filler_is_waited_out_before_the_line(monkeypatch):
    """The opener said in Haru's stream at the turn's end (molty.filler) is never sent, and the line is forced only
    once Haru has voiced it and gone quiet: forced right after, its late voice opened the line (heard twice)."""
    monkeypatch.setattr("molty_voice.kyutai.SttSession", FakeStt)

    async def go():
        h = FakeHaru()
        sock = haru.HaruSocket(h)
        await sock.send(json.dumps({"type": "session.update", "session": {"type": "realtime", "instructions": "You are Dude, talking with the person"}}))
        out: list = []
        reader = asyncio.ensure_future(_events(sock, out, lambda o: any(e["type"] == "response.done" for e in o)))
        await sock.send(json.dumps({"type": "molty.filler", "text": "Hm,"}))
        await asyncio.sleep(0)
        await sock.send(json.dumps({"type": "response.create", "response": {"input": [{"type": "message", "role": "user",
                                                                                    "content": [{"type": "input_text", "text": "one moment."}]}]}}))
        await asyncio.wait_for(reader, 5)
        await sock.close()
        return h, out

    h, out = asyncio.run(go())
    toks = h.sessions[0].tokens
    eops = [i for i, t in enumerate(toks) if t == EOP]
    assert len(eops) == 2 and eops[1] - eops[0] >= 2 + haru.QUIET_FRAMES  # the filler voiced, then quiet, then the line
    said = "".join(e["delta"] for e in out if e["type"] == "response.output_audio_transcript.delta")
    assert said.split() == ["one", "moment."]  # the filler's word is not the line's


# ---------------- the prefill brain (config haru_brain prefill) ----------------


class PrefillLLM:
    """The prefill model, scripted by mode: every call kept (system, user)."""

    def __init__(self, turn: str, pause: str = "-", cont: str = "I listen and I talk."):
        self.turn, self.pause, self.cont, self.calls = turn, pause, cont, []

    def chat(self, system, user, n, prefix=""):
        self.calls.append((system, user, prefix))
        if prefix:
            return self.cont, 5
        return (self.pause if "\nMODE: pause\n" in user else self.turn), 5

    def line(self, system, user, n):
        self.calls.append((system, user))
        return "Fallback line.", 5


def _prefill_sock(turn: str, pause: str = "-"):
    h = FakeHaru()
    h.cfg = Config(engine="haru", haru_brain="prefill")
    h.llm = PrefillLLM(turn, pause)
    sock = haru.HaruSocket(h)
    from molty_voice import prefill

    sock.ctx = {"decide": "CTX\n" + haru.PERSON_NOW, "talk": "TALK", "banned": [],
                "prefill": prefill.context("Dude", "", "", [], [("hi", "Hey!")])}
    return h, sock


def test_prefill_decides_and_says_its_line_in_one_call():
    from molty_voice import prefill

    async def go():
        h, sock = _prefill_sock("SELF\nNot much, just here [happy] [tilt]. Long day. Third one.")
        sock.last_item = "item_1"
        sock._heard("item_1", "what's up", emit=False)
        assert await sock._decide("CTX\n" + haru.PERSON_NOW + "what's up") == "SELF"
        assert await sock._talk({}) == "Not much, just here [happy]. Long day."  # its cue kept, the unknown one and the third sentence cut
        assert len(h.llm.calls) == 1 and h.llm.calls[0][0] == prefill.SYSTEM
        assert h.llm.calls[0][1] == prefill.prompt(sock.ctx["prefill"], "turn", "what's up")
        await sock.close()

    asyncio.run(go())


def test_prefill_agent_turn_names_the_topic_and_a_talker_turn_with_no_line_falls_back():
    async def go():
        h, sock = _prefill_sock("AGENT: the weather\nLet me look. [working]")
        assert await sock._decide("CTX\n" + haru.PERSON_NOW + "how is the weather") == "AGENT: the weather"
        sock.last_item = "item_1"
        sock._heard("item_1", "how is the weather", emit=False)
        # the front's word rules gave it the talker: the model's own line after "SELF" (returned alone, or with it)
        assert await sock._talk({"instructions": "TALK"}) == "I listen and I talk."
        assert [c[2] for c in h.llm.calls] == ["", "SELF\n"]
        h.llm.cont = "SELF\nI listen."
        assert await sock._talk({"instructions": "TALK"}) == "I listen."
        h.llm.cont = "SELF"  # no line at all: today's talker prompt
        assert await sock._talk({"instructions": "TALK"}) == "Fallback line." and h.llm.calls[-1][0] == "TALK"
        h.llm.turn = "garbage"
        assert await sock._decide("CTX\n" + haru.PERSON_NOW + "hm what") == "AGENT"  # broken: the agent's turn
        await sock.close()

    asyncio.run(go())


def test_prefill_early_decision_drafts_the_line_and_a_pause_is_a_sound_or_silence():
    async def go():
        h, sock = _prefill_sock("SELF\nGood to hear.", pause="BC: mhm")
        sock.mouth.listening = True
        sock._bc_asked = -1e9
        sock._early_kick("so I finally fixed it")
        for _ in range(100):
            if sock.mouth.bc:
                break
            await asyncio.sleep(0.01)
        assert sock.early.kind == "self" and sock.early.draft == "Good to hear."
        assert [w for w, _ in sock.mouth.bc.values()] == ["mhm"]
        assert await sock._decide("CTX\n" + haru.PERSON_NOW + "so I finally fixed it") == "SELF" and h.gate.exact == 1
        sock.last_item = "item_1"
        sock._heard("item_1", "so I finally fixed it", emit=False)
        assert await sock._talk({"instructions": "OTHER"}) == "Good to hear."  # the draft, whatever the talker's instructions
        h.llm.pause = "-"
        sock.early, sock._bc_asked = None, -1e9
        sock._early_kick("and then")
        for _ in range(100):
            if not sock.mouth.bc:
                break
            await asyncio.sleep(0.01)
        assert sock.mouth.bc == {}  # silence: Haru has no sound to make at all
        await sock.close()

    asyncio.run(go())
