"""The realtime engine (the conversational front) through the bridge, against a fake relay and a fake provider."""

import asyncio
import json
import logging

import numpy as np
from websockets.asyncio.server import serve

from molty_voice import brief, framing
from molty_voice.bridge import Bridge
from molty_voice.config import Config, load, save
from molty_voice.fake_realtime import FakeRealtime
from molty_voice.front import UsageBook

DEVICE = "molty-k7m2q9xa4c"
TOKEN = DEVICE + "." + "A" * 43
KEY = "test-provider-key-never-logged"


def speech(ms: int, level: int = 6000) -> bytes:
    n = 16 * ms
    return (np.sin(np.arange(n) * 2 * np.pi * 200 / 16000) * level).astype("<i2").tobytes()


def silence(ms: int) -> bytes:
    return bytes(32 * ms)


class Relay:
    """The relay's side of the voice socket: records everything the box sends."""

    def __init__(self):
        self.hellos: list[dict] = []
        self.msgs: list[dict] = []
        self.audio: dict[str, bytes] = {}
        self.ws = None
        self.got = asyncio.Event()
        self.persona = False
        self.order: list[tuple] = []  # ("bin", stream, samples before it) / ("word", stream, i, sample), as they came

    async def handler(self, ws):
        self.ws = ws
        self.hellos.append(json.loads(await ws.recv()))
        await ws.send(json.dumps({"t": "voice.welcome", "device_id": DEVICE, "mode": "auto", "voice": None}))
        async for m in ws:
            if isinstance(m, bytes):
                f = framing.decode(m)
                self.order.append(("bin", f.s, len(self.audio.get(f.s, b"")) // 2, len(f.payload) // 2))
                self.audio[f.s] = self.audio.get(f.s, b"") + f.payload
            else:
                d = json.loads(m)
                if d["t"] == "voice.hello":
                    self.hellos.append(d)
                elif d["t"] != "ping":
                    self.msgs.append(d)
                    if d["t"] == "tts.plan":
                        self.order.append(("plan", d["id"]))
                    if d["t"] == "tts.word":
                        self.order.append(("word", d["id"], d["i"], round(d["start_s"] * 16000)))
            self.got.set()

    async def send(self, obj):
        await self.ws.send(json.dumps(obj))

    async def mic(self, sid: str, pcm: bytes, chunk_ms: int = 100):
        step = 32 * chunk_ms
        for seq, i in enumerate(range(0, len(pcm), step)):
            await self.ws.send(framing.encode(sid, seq, pcm[i : i + step]))
            await asyncio.sleep(chunk_ms / 1000 / 4)  # 4x real time: the fake's detector counts audio, not wall time

    def of(self, t: str, **match):
        return [m for m in self.msgs if m["t"] == t and all(m.get(k) == v for k, v in match.items())]

    async def until(self, pred, timeout: float = 8.0):
        async def wait():
            while not pred():
                self.got.clear()
                await self.got.wait()
        await asyncio.wait_for(wait(), timeout)


async def run(scenario, cfg_extra=None, fake_kw=None, usage_path=None):
    async with FakeRealtime(**(fake_kw or {})) as fake:
        relay = Relay()
        async with serve(relay.handler, "127.0.0.1", 0) as rs:
            cfg = Config(relay=f"http://127.0.0.1:{rs.sockets[0].getsockname()[1]}", device_id=DEVICE, token=TOKEN, name="laptop",
                         engine="realtime", realtime_key=KEY, realtime_url=fake.url, **{"realtime_opener": False, "realtime_speculate": False, "realtime_clips": False, "realtime_align": "energy", **(cfg_extra or {})})
            bridge = Bridge(cfg, usage_path=usage_path)
            task = asyncio.create_task(bridge.serve_once())
            await asyncio.wait_for(bridge.connected.wait(), 5)
            try:
                await scenario(relay, fake, bridge)
            finally:
                await relay.ws.close()
                await asyncio.wait_for(task, 5)
        return relay, fake, bridge


def test_hello_offers_the_front_and_no_gpu_stack():
    async def scenario(relay, fake, bridge):
        pass

    relay, fake, _ = asyncio.run(run(scenario))
    h = relay.hellos[0]
    assert h["front"] == 1 and h["engine"] == "realtime" and h["stt"] is True and h["tts"] is True
    assert h["voices"][0] == "marin"
    assert fake.sessions == []  # nothing is opened (nor billed) until a conversation starts




def test_an_agent_line_while_the_person_talks_is_context_and_the_turn_gets_its_one_reply():
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
        await relay.mic("s1", speech(400))
        await relay.send({"t": "tts", "id": "t1", "text": "Done.", "front": "inner"})  # the agent, while the person still talks
        await relay.mic("s1", speech(200) + silence(700))
        await relay.until(lambda: relay.of("tts.end", id="t1") and relay.of("front.reply") and relay.of("tts.end", id=relay.of("front.reply")[0]["id"]))

    relay, fake, _ = asyncio.run(run(scenario))
    assert relay.of("tts.end", id="t1")[0] == {"t": "tts.end", "id": "t1", "absorbed": True}
    assert "t1" not in relay.audio and len(fake.sessions[0]["creates"]) == 1  # only the turn's own reply


def test_a_plain_listen_only_transcribes():
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "stt.start", "id": "s2", "rate": 16000})
        await relay.mic("s2", speech(500) + silence(700))
        await relay.until(lambda: relay.of("stt.final", id="s2"))
        await asyncio.sleep(0.4)

    relay, fake, _ = asyncio.run(run(scenario))
    assert _td(fake.sessions[0])["create_response"] is False
    assert relay.of("stt.final", id="s2")[0]["text"] == "hello molty"
    assert not relay.of("front.reply") and not fake.sessions[0]["creates"]


def test_nobody_spoke_and_a_tap_ended_turn():
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "stt.start", "id": "s3", "rate": 16000, "front": True, "no_speech_ms": 1000})
        await relay.mic("s3", silence(1300))
        await relay.until(lambda: relay.of("stt.turn_end", id="s3"))
        await relay.send({"t": "stt.cancel", "id": "s3"})
        # the person talks and taps before the model's detector ended the turn: the box commits and answers
        await relay.send({"t": "stt.start", "id": "s4", "rate": 16000, "front": True})
        await relay.mic("s4", speech(500))
        await relay.send({"t": "stt.end", "id": "s4"})
        await relay.until(lambda: relay.of("stt.final", id="s4") and relay.of("tts.end"))

    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"transcript": "hi"}))
    assert relay.of("stt.turn_end", id="s3")[0]["reason"] == "no_speech"
    assert fake.sessions[0]["commits"] == 1
    assert relay.of("front.reply")[0]["stt"] == "s4"
    assert relay.of("stt.final", id="s4")[0]["text"] == "hi"


def test_idle_and_end_close_the_session_with_its_usage(tmp_path):
    book = tmp_path / "realtime-usage.json"

    async def scenario(relay, fake, bridge):
        await relay.send({"t": "tts", "id": "t1", "text": "hello", "front": "exact"})
        await relay.until(lambda: relay.of("front.session", state="closed"), timeout=6)
        await relay.send({"t": "tts", "id": "t2", "text": "again", "front": "exact"})  # a new session opens
        await relay.until(lambda: relay.of("tts.end", id="t2"))
        await relay.send({"t": "front.end", "reason": "agent"})
        await relay.until(lambda: len(relay.of("front.session", state="closed")) == 2)

    relay, fake, _ = asyncio.run(run(scenario, cfg_extra={"realtime_idle_s": 0.5}, usage_path=book))
    closed = relay.of("front.session", state="closed")
    assert [c["reason"] for c in closed] == ["idle", "agent"]
    assert closed[0]["usage"]["responses"] == 1 and closed[0]["usage"]["audio_out"] > 0
    assert len(fake.sessions) == 2 and all(s["closed"] for s in fake.sessions)
    kept = json.loads(book.read_text())
    assert len(kept["sessions"]) == 2 and kept["seconds"] > 0
    assert (book.stat().st_mode & 0o777) == 0o600


def test_the_daily_cap_closes_the_session_and_stops_offering(tmp_path):
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
        await relay.until(lambda: relay.of("front.session", state="closed"), timeout=6)
        await relay.until(lambda: len(relay.hellos) >= 2)
        await relay.send({"t": "stt.start", "id": "s2", "rate": 16000, "front": True})
        await relay.send({"t": "tts", "id": "t9", "text": "x"})
        await relay.until(lambda: relay.of("stt.final", id="s2") and relay.of("tts.end", id="t9"))

    # 0.02 min = 1.2 s a day
    relay, fake, _ = asyncio.run(run(scenario, cfg_extra={"realtime_daily_minutes": 0.02}, usage_path=tmp_path / "u.json"))
    assert relay.of("front.session", state="closed")[0]["reason"] == "daily_cap"
    assert relay.of("stt.final", id="s1")[0]["error"].startswith("realtime session closed")
    h = relay.hellos[-1]
    assert h["stt"] is False and h["tts"] is False and "front" not in h  # the relay falls back to today's path
    assert "error" in relay.of("stt.final", id="s2")[0] and "error" in relay.of("tts.end", id="t9")[0]
    assert len(fake.sessions) == 1  # nothing more was opened today


def test_the_key_stays_out_of_logs_reprs_and_saved_config(tmp_path, caplog, monkeypatch):
    caplog.set_level(logging.DEBUG)

    async def scenario(relay, fake, bridge):
        await relay.send({"t": "tts", "id": "t1", "text": "hello", "front": "exact"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))

    relay, fake, bridge = asyncio.run(run(scenario))
    assert KEY not in caplog.text
    assert KEY not in repr(bridge.cfg) and "<set>" in repr(bridge.cfg)
    assert all(KEY not in json.dumps(m) for m in relay.msgs + relay.hellos)
    # a key from the environment is used but never written into the config file
    monkeypatch.setenv("MOLTY_REALTIME_KEY", "env-key-xyz")
    p = tmp_path / "config.json"
    cfg = Config(engine="realtime")
    assert cfg.front_key() == "env-key-xyz"
    save(cfg, p)
    assert "env-key-xyz" not in p.read_text() and load(p).realtime_key == ""


def test_usage_book_rolls_over_a_day(tmp_path):
    b = UsageBook.load(tmp_path / "u.json")
    b.add(90, {"s": 90})
    assert b.used_s() == 90
    b.day = "2000-01-01"
    assert b.used_s() == 0


def test_a_turn_molty_ends_itself_is_answered_at_once():
    # live 2026-11-27: the person held the button, spoke, let go; the box committed but no reply came
    # until the agent's answer, 16 s later. Whoever ends the turn, the front answers it now.
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True, "no_speech_ms": 8000})
        await relay.mic("s1", speech(800))  # the model's detector has not ended it yet
        await relay.send({"t": "stt.end", "id": "s1"})  # Molty did (a tap, the button let go)
        await relay.until(lambda: relay.of("front.reply") and relay.of("tts.end"), timeout=3)

    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"transcript": "hi there"}))
    assert relay.of("front.reply")[0]["stt"] == "s1"
    assert fake.sessions[0]["commits"] == 1 and len(fake.sessions[0]["creates"]) == 1


def test_a_held_listen_is_never_cut_by_the_model_and_is_answered_on_release():
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "stt.start", "id": "h1", "rate": 16000, "front": True, "hold": True})
        await relay.mic("h1", speech(400) + silence(1000) + speech(400))  # a pause while the button is held
        await asyncio.sleep(0.3)
        relay.early = [m["t"] for m in relay.msgs if m["t"] in ("stt.turn_end", "front.reply")]
        await relay.send({"t": "stt.end", "id": "h1"})
        await relay.until(lambda: relay.of("tts.end") and relay.of("stt.final", id="h1"), timeout=3)

    relay, fake, _ = asyncio.run(run(scenario))
    assert relay.early == []
    s = fake.sessions[0]
    assert s["commits"] == 1 and 24 * 1700 <= s["appended"] <= 24 * 1900  # all of it reached the model, one turn
    assert relay.of("front.reply")[0]["stt"] == "h1"


def test_the_next_listen_is_not_ended_by_the_last_turn():
    # live: the follow up listen ended after 1.7 s of nobody speaking: the detector was still in the
    # first turn's speech (Molty ended that turn itself) and its late end of turn hit the new listen
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True, "no_speech_ms": 8000})
        await relay.mic("s1", speech(800))
        await relay.send({"t": "stt.end", "id": "s1"})
        await relay.until(lambda: relay.of("tts.end"), timeout=3)
        await relay.send({"t": "stt.start", "id": "s2", "rate": 16000, "front": True, "no_speech_ms": 3000})
        await relay.mic("s2", silence(2500))
        await asyncio.sleep(0.3)
        relay.early = relay.of("stt.turn_end", id="s2") + relay.of("front.reply", stt="s2")
        await relay.mic("s2", silence(700))
        await relay.until(lambda: relay.of("stt.turn_end", id="s2"), timeout=3)

    relay, fake, _ = asyncio.run(run(scenario))
    assert relay.early == []
    assert relay.of("stt.turn_end", id="s2")[0]["reason"] == "no_speech"
    assert not relay.of("front.reply", stt="s2")



async def _turn(relay, sid: str, ms: int = 500):
    """One person's turn the model ends; the relay ends the listen after it, as it does."""
    await relay.send({"t": "stt.start", "id": sid, "rate": 16000, "front": True})
    await relay.mic(sid, speech(ms) + silence(700))
    await relay.until(lambda: relay.of("front.reply", stt=sid) and relay.of("tts.end", id=relay.of("front.reply", stt=sid)[0]["id"]))
    await relay.send({"t": "stt.end", "id": sid})




def test_a_new_turn_wins_the_answer_to_the_turn_before_is_context():
    async def scenario(relay, fake, bridge):
        await _turn(relay, "s1")  # handed off
        await _turn(relay, "s2")  # the person speaks again before the agent answered
        await relay.send({"t": "tts", "id": "t1", "text": "You have two new emails.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))

    relay, fake, bridge = asyncio.run(run(scenario, fake_kw={"transcript": "any new emails?"}))
    # A handed-off turn's agent answer is still voiced even if the person spoke again meanwhile.
    assert "absorbed" not in relay.of("tts.end", id="t1")[0] and "t1" in relay.audio
    creates = fake.sessions[0]["creates"]
    assert len(relay.of("front.reply")) == 2 and [_kind(c) for c in creates] == ["read", "read", "read"]  # two hand-offs + the late agent answer
    assert "You have two new emails." in _last(fake.sessions[0])  # the late answer is the talker's context







def test_word_cues_and_texts_line_up_with_the_whole_line():
    # the relay forwards each tts.text as the device's say_text (whole words, each continuing the last):
    # cue i must be word i of that text, for every word, whatever its punctuation
    line = "Hey Juan! It's 3:45, you've got 2 e-mails (both from Ana)... want them?"

    async def scenario(relay, fake, bridge):
        await relay.send({"t": "tts", "id": "t1", "text": line, "front": "inner", "exact": True})
        await relay.until(lambda: relay.of("tts.end", id="t1"))
        await relay.send({"t": "tts", "id": "t2", "text": "Hey Juan, all good.", "front": "inner", "exact": True})
        await relay.until(lambda: relay.of("tts.end", id="t2"))

    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"final": lambda w: w.replace("Hey", "Hi", 1).replace("  ", " ")}))
    for sid, said in (("t1", line), ("t2", "Hey Juan, all good.")):
        ws = relay.of("tts.word", id=sid)  # a word placed again (its phrase measured whole) comes again
        assert list(dict.fromkeys(w["i"] for w in ws)) == list(range(len(said.split())))
        assert [{w["i"]: w["text"] for w in ws}[i] for i in range(len(said.split()))] == said.split()
        texts = [m["text"] for m in relay.of("tts.text", id=sid)]
        for a, b in zip(texts, texts[1:]):
            assert b == a or b.startswith(a + " ")
        assert texts[-1] == said  # a final transcript that restates earlier words never replaces them


def test_every_word_is_cued_from_its_audio_before_that_audio_goes_on():
    # the owner: "the text we show on the screen is synchronized with the voice talking: it has to be perfect".
    # The fake speaks each word as its own burst (its true starts logged): the cues must find them, and each
    # word's first cue must come before the audio frame holding its start
    line = "Ok, got it: You have the team standup at ten and the dentist at three. Then nothing until 6, enjoy the evening."

    async def scenario(relay, fake, bridge):
        await relay.send({"t": "tts", "id": "t1", "text": line, "front": "inner"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))

    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"bursts": True}))
    truth = next(e["starts"] for e in fake.log if e.get("ev") == "words")  # seconds from the response's first sample
    last = {w["i"]: round(w["start_s"] * 16000) for w in relay.of("tts.word", id="t1")}
    assert sorted(last) == list(range(len(line.split())))
    errs = [abs(last[i] / 16000 - t) * 1000 for i, t in enumerate(truth)]
    assert max(errs) <= 80 and sum(errs) / len(errs) <= 30, [round(e) for e in errs]
    sent, first = 0, {}
    for ev in relay.order:
        if ev[1] != "t1":
            continue
        if ev[0] == "bin":
            sent = ev[2] + ev[3]
        elif ev[0] == "word" and ev[2] not in first:
            first[ev[2]] = ev[3]
            assert ev[3] >= sent, f"word {ev[2]} cued at {ev[3]} after its audio went on (sent {sent})"


def test_every_word_is_placed_on_its_sound_whatever_the_voice_does_with_its_pauses():
    # live 2026-11-28 (run 11): "Okay: That was me..." had a word placed a whole pause away (+960 ms): a long pause
    # after the bridge, a comma read straight on, a pause no punctuation marks, a breath before the words
    line = "Okay: That was me answering a turn twice, Juan. Sorry, it should be fixed now."

    async def scenario(relay, fake, bridge):
        await relay.send({"t": "tts", "id": "t1", "text": line, "front": "inner"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))

    from molty_voice.fake_realtime import SHAPES
    for shapes in [(x,) for x in SHAPES] + [SHAPES]:
        relay, fake, _ = asyncio.run(run(scenario, fake_kw={"bursts": True, "shapes": shapes}))
        truth = next(e["starts"] for e in fake.log if e.get("ev") == "words")
        last = {w["i"]: round(w["start_s"] * 16000) for w in relay.of("tts.word", id="t1")}
        errs = [round((last[i] / 16000 - t) * 1000) for i, t in enumerate(truth)]
        assert max(map(abs, errs)) <= 80, (shapes, errs)


def test_a_line_within_its_budget_is_cued_once_every_word_before_its_audio():
    # the owner: "the text we show on the screen is synchronized with the voice: it has to be perfect". A line is
    # held until its audio is all here (live ~7x faster than it plays), aligned once, then sent: no cue ever moves
    from molty_voice.fake_realtime import SHAPES

    line = "Okay: That was me answering a turn twice, Juan. Sorry, it should be fixed now."

    async def scenario(relay, fake, bridge):
        await relay.send({"t": "tts", "id": "t1", "text": line, "front": "inner"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))

    for shapes in ((), SHAPES):
        relay, fake, _ = asyncio.run(run(scenario, fake_kw={"bursts": True, "shapes": shapes}))
        sent, cued = 0, {}
        for e in relay.order:
            if e[1] != "t1":
                continue
            if e[0] == "bin":
                sent = e[2] + e[3]
            elif e[0] == "word":
                assert e[2] not in cued, f"word {e[2]} cued again (moved)"
                assert e[3] >= sent, f"word {e[2]} cued at {e[3]} after audio up to {sent} went on"
                cued[e[2]] = e[3]
        truth = next(e["starts"] for e in fake.log if e.get("ev") == "words")
        assert max(abs(cued[i] / 16000 - t) * 1000 for i, t in enumerate(truth)) <= 80


def test_after_the_opener_no_word_is_cued_before_its_own_sound(tmp_path):
    # live 2026-11-28 (run 11): "Mm, your calendar, let me check.": "your" showed 0.69 s early, cued inside the
    # opener's audio before the line's audio was there, its correction too late
    async def scenario(relay, fake, bridge):
        await asyncio.sleep(0.6)
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True, "text_later": True})
        await relay.mic("s1", speech(500) + silence(700))
        await relay.until(lambda: relay.of("front.reply", stt="s1") and relay.of("tts.end", id=relay.of("front.reply", stt="s1")[0]["id"]))
        await relay.send({"t": "stt.end", "id": "s1"})

    book = tmp_path / "realtime-usage.json"
    for heard, out in (("what is on my calendar today?", ""), ("is the FPS faster now?", "AGENT: the FPS")):
        relay, fake, _ = asyncio.run(run(scenario, cfg_extra={"realtime_opener": True}, usage_path=book,
                                         fake_kw={"transcript": heard, "classify": lambda h, o=out: o, "bursts": True, "shapes": ("breath",)}))
        rid = relay.of("front.reply", stt="s1")[0]["id"]
        line = [e for e in fake.log if e.get("ev") == "words" and e["words"][0] != brief.OPENER][-1]
        opener = sum(e[3] for e in relay.order if e[0] == "bin" and e[1] == rid) - round(line["total_s"] * 16000)
        first = {}
        for e in relay.order:
            if e[0] == "word" and e[1] == rid:
                first.setdefault(e[2], e[3])
        said = relay.of("tts.text", id=rid)[-1]["text"].split()
        lead = len(said) - len(line["words"])  # the opener's word, when there was one
        assert sorted(first) == list(range(len(said))) and lead in (0, 1), (said, first, line["words"])
        for i, t in enumerate(line["starts"]):  # the line's words: each first cue at its own sound, never before
            k = lead + i
            assert first[k] >= opener + round(t * 16000) - 0.08 * 16000, (heard, k, first[k], opener + round(t * 16000))
        assert lead == 1 or heard.startswith("what")  # the second run: the opener was rendered by then


def test_every_turn_end_gets_its_one_reply_even_when_the_listen_ends_at_once():
    # live 2026-11-27 (run 5, turn 2): the model ended the turn, the relay ended the listen at once (turn detection
    # off), and no reply ever came; then the agent's line for the turn before was said instead
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
        await relay.mic("s1", speech(500) + silence(700))
        await relay.until(lambda: relay.of("stt.turn_end", id="s1"))
        await relay.send({"t": "stt.end", "id": "s1"})  # as the relay does, at once
        await relay.until(lambda: relay.of("front.reply", stt="s1") and relay.of("tts.end", id=relay.of("front.reply", stt="s1")[0]["id"]), timeout=3)

    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"auto_create_ms": 300}))
    assert len(relay.of("front.reply", stt="s1")) == 1 and len(fake.sessions[0]["creates"]) == 1


def _ends(order: str):
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
        if order == "model_first":
            await relay.mic("s1", speech(500) + silence(700))
            await relay.until(lambda: relay.of("stt.turn_end", id="s1"))
        else:
            await relay.mic("s1", speech(600))  # still speaking when Molty's end comes
        await relay.send({"t": "stt.end", "id": "s1"})  # the device's end of the same turn, at once
        await relay.until(lambda: relay.of("front.reply", stt="s1") and relay.of("tts.end", id=relay.of("front.reply", stt="s1")[0]["id"]), timeout=3)
        await asyncio.sleep(0.3)

    return scenario


def test_the_models_end_and_the_devices_end_of_one_turn_give_one_commit_and_one_reply_either_order():
    # live 2026-11-27 (rig run, turn 3 "Hmm"): the model ended the turn and 2 ms later Molty's end came; the box
    # committed again (empty: an error), that error failed the reply, and the reply was then cancelled: no answer
    for order, kw in (("model_first", {"commit_event_ms": 60}), ("device_first", {"ends_together": True})):
        relay, fake, _ = asyncio.run(run(_ends(order), fake_kw={"transcript": "hmm", **kw}))
        s = fake.sessions[0]
        replies = relay.of("front.reply", stt="s1")
        assert len(replies) == 1, order
        end = relay.of("tts.end", id=replies[0]["id"])[0]
        assert "error" not in end and replies[0]["id"] in relay.audio, order  # it was said
        assert s["commits"] == 1 and len(s["creates"]) == 1 and s["cancels"] == 0, order




def test_a_provider_message_quoting_a_key_never_reaches_the_log():
    from molty_voice.realtime import scrub
    assert scrub("Incorrect API key provided: sk-proj-****************Yufp. You can find") == "Incorrect API key provided: [key]. You can find"



def _td(sess: dict) -> dict:
    return [u["audio"]["input"]["turn_detection"] for u in sess["updates"] if ((u.get("audio") or {}).get("input") or {}).get("turn_detection")][0]


def _last(sess: dict) -> str:
    return [u["instructions"] for u in sess["updates"] if "instructions" in u][-1]


def _kind(create: dict) -> str:
    """decide (the text-only classifier), talk (the talker, in the conversation) or read (a composed line read aloud)."""
    if create.get("output_modalities") == ["text"]:
        assert create["conversation"] == "none" and create["instructions"] == brief.CLASSIFY and create["max_output_tokens"] <= 200
        return "decide"
    if "conversation" not in create:
        assert create["tool_choice"] == "none" and create["max_output_tokens"] == brief.SELF_MAX_TOKENS and "input" not in create
        return "talk"
    _read(create)
    return "read"


def _read(create: dict) -> str:
    """What a response was asked to read aloud (a composed line, or the agent's)."""
    assert create["conversation"] == "none" and create["instructions"] == brief.READ_ALOUD and create["tool_choice"] == "none"
    return create["input"][0]["content"][0]["text"]


def test_a_turn_is_decided_first_with_judgement_and_checked():
    # live 2026-11-28 (run 8): a pure reader only ever said "let me check on that": a turn is now decided first by one
    # small text-only request, SELF (the talker answers as the agent) or AGENT: <their words> (a composed holding line)
    async def scenario(relay, fake, bridge):
        await _turn(relay, "s1")

    cases = (("What is on my calendar today?", "AGENT: my calendar", ["decide", "read"], "your calendar"),
             ("It seems that you are speaking twice.", "AGENT: speaking twice", ["decide", "read"], "speaking twice"),
             ("What is on my calendar today?", "AGENT: the weather", ["decide", "read"], "your calendar"),  # not their words: by template
             ("What is on my calendar today?", "Sure! Your calendar is empty.", ["decide", "read"], "your calendar"),  # not a decision: by template
             ("do you remember what we just talked about?", "SELF", ["decide", "talk"], None),
             ("Hey Molty, how is it going?", None, ["talk"], None),  # a chit-chat question: no need to ask
             ("do you know who you are?", None, ["read"], "identity"),  # any phrasing: composed, the paired name
             ("OK, bye.", None, ["read"], "small talk"),  # greetings and goodbyes: composed (generated ones ran long live)
             ("hum", None, ["read"], brief.ACK))
    for heard, out, kinds, topic in cases:
        relay, fake, _ = asyncio.run(run(scenario, cfg_extra={"realtime_prefilter": kinds[0] != "decide"},  # the classifier itself
                                         fake_kw={"transcript": heard, "classify": lambda h, o=out: o}))
        s = fake.sessions[0]
        assert s["updates"][0]["instructions"].startswith("You are ") and s["updates"][0]["tools"] == []
        assert _td(s)["create_response"] is False
        assert [_kind(c) for c in s["creates"]] == kinds, heard
        if kinds[0] == "decide":
            assert s["creates"][0]["input"][0]["content"][0]["text"].endswith(f"THE PERSON NOW: {heard}")
        rid = relay.of("front.reply", stt="s1")[0]["id"]
        end = relay.of("tts.end", id=rid)[0]
        assert end.get("wait", False) is (topic is not None and topic not in (brief.ACK, "identity", "small talk")), heard
        if topic == "identity":
            assert _read(s["creates"][-1]) == "I'm your agent's voice."  # no name paired in this test
        elif topic == "small talk":
            assert _read(s["creates"][-1]) in ("See you.", "Bye!", "Bye for now.")
        elif topic is not None:
            line = _read(s["creates"][-1])
            assert line == brief.ACK if topic == brief.ACK else line in [brief.holding_line(heard, n, topic) for n in range(3)], (heard, line)
            assert relay.of("tts.plan", id=rid)[0]["text"] == line
            assert relay.of("tts.text", id=rid)[-1]["text"] == line  # said word for word
    assert brief.decision("AGENT: my calendar.", "what's on my calendar") == ("agent", "your calendar")
    assert brief.decision(" SELF\n", "hi") == ("self", "")
    assert brief.decision("AGENT", "what's on my calendar") == ("agent", "")


def test_no_words_is_never_a_hand_off_but_say_that_again():
    async def scenario(relay, fake, bridge):
        await _turn(relay, "s1")

    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"transcript": "what is on my calendar?", "transcribe_ms": 2500}))
    rid = relay.of("front.reply", stt="s1")[0]["id"]
    assert relay.of("tts.text", id=rid)[-1]["text"] == brief.AGAIN and "wait" not in relay.of("tts.end", id=rid)[0]


def test_a_late_transcript_is_waited_for_never_guessed():
    # live 2026-11-28: the transcript missed a 0.45 s deadline and greetings were handed off with "Okay, let me check."
    async def scenario(relay, fake, bridge):
        await _turn(relay, "s1")

    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"transcript": "Hey Molty!", "transcribe_ms": 900}))
    rid = relay.of("front.reply", stt="s1")[0]["id"]
    assert "wait" not in relay.of("tts.end", id=rid)[0] and _read(fake.sessions[0]["creates"][0]) in ("Hi!", "Hey there.")


def test_the_waiting_line_and_the_agents_answer_are_read_aloud_and_a_bridge_comes_first():
    async def scenario(relay, fake, bridge):
        await _turn(relay, "s1")
        await relay.send({"t": "tts", "id": "w1", "text": "", "front": "wait"})
        await relay.until(lambda: relay.of("tts.end", id="w1"))
        await relay.send({"t": "tts", "id": "t1", "text": "Standup at ten [happy] and the dentist at three.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))
        await relay.send({"t": "tts", "id": "t2", "text": "One more thing.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="t2"))
        await asyncio.sleep(0.1)

    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"transcript": "what is on my calendar today?"}))
    s = fake.sessions[0]
    creates = s["creates"]
    assert _read(creates[1]) in ("Still checking your calendar.", "Still on your calendar, one moment.")
    answer = _read(creates[2])
    assert answer.endswith(" Standup at ten and the dentist at three.") and answer.split(" Standup")[0] in brief.BRIDGES
    assert relay.of("tts.text", id="t1")[-1]["text"] == answer and "faithful" not in relay.of("tts.end", id="t1")[0]
    assert relay.of("tts.end", id="t2")[0].get("absorbed") is True and len(creates) == 3  # no longer waiting: context
    # the answer is the talker's own speech in the conversation, and both lines its background, with their question
    assert any("Standup at ten and the dentist at three." in i for i in s["items"])
    last = _last(s)
    assert 'asked "what is on my calendar today?", answered: Standup at ten and the dentist at three.' in last and "One more thing." in last


def test_an_answer_read_without_its_facts_is_reported():
    async def scenario(relay, fake, bridge):
        await _turn(relay, "s1")
        await relay.send({"t": "tts", "id": "t1", "text": "You have the team standup at ten and the dentist at three.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))

    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"transcript": "what is on my calendar?", "misread": lambda t: "I can't see your calendar." if "standup" in t else t}))
    assert relay.of("tts.end", id="t1")[0].get("faithful") is False


def test_the_agent_speaking_up_between_conversations_is_read_and_a_plain_tts_too():
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "tts", "id": "t1", "text": "Your next meeting is at 3 pm. [happy]", "front": "inner"})
        await relay.send({"t": "tts", "id": "t3", "text": "hi"})  # plain tts (the front off)
        await relay.until(lambda: len(relay.of("tts.end")) == 2)

    relay, fake, _ = asyncio.run(run(scenario))
    assert [_read(c) for c in fake.sessions[0]["creates"]] == ["Your next meeting is at 3 pm.", "hi"]
    assert relay.of("tts.text", id="t1")[-1]["text"] == "Your next meeting is at 3 pm."


def test_who_the_talker_speaks_for_is_known_from_the_first_turn_and_context_opens_no_session():
    # the owner: "tell the voice who the agent being invoked is: the realtime agent should know"
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "front.context", "text": "Dude", "name": True})  # the relay's pairing record
        await relay.send({"t": "front.context", "text": "A cat on Juan's desk.", "persona": True})
        await relay.send({"t": "front.context", "text": "Juan is testing tonight.", "facts": True})
        await relay.send({"t": "tts", "id": "t0", "text": "Mrrp.", "front": "inner", "turn": "s9"})
        await relay.until(lambda: relay.of("tts.end", id="t0"))
        await asyncio.sleep(0.2)
        relay.sessions_then = len(fake.sessions)
        await _turn(relay, "s1")

    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"transcript": "Sorry, is this Dude?"}))
    assert relay.sessions_then == 0 and relay.of("tts.end", id="t0")[0].get("absorbed") is True
    head = fake.sessions[0]["updates"][0]["instructions"]
    assert head.startswith("You are Dude, talking with the person") and "A cat on Juan's desk." in head
    assert "Juan is testing tonight." not in head  # the fresh facts: only for a turn that asks what it is doing (test_remit)
    assert "- Mrrp." in head and "Dude talks like this" in head
    assert _read(fake.sessions[0]["creates"][0]) in ("Yep, it's Dude.", "It's Dude.", "Yep, Dude here.")  # "is this Dude?": at once


def test_who_are_you_in_any_phrasing_with_only_the_name_known_is_answered_at_once():
    # live 2026-11-28 (run 9): "do you know who you are?" was handed off ("Mm, let me check that.") in both runs
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "front.context", "text": "Dude", "name": True})
        await _turn(relay, "s1")

    for heard in ("do you know who you are?", "who are you?", "what's your name?", "is this Dude?"):  # ("are you a cat?": the body's)
        relay, fake, _ = asyncio.run(run(scenario, fake_kw={"transcript": heard, "classify": lambda h: "AGENT"}))
        s = fake.sessions[0]
        assert s["updates"][0]["instructions"].startswith("You are Dude, talking with the person") and "Fresh facts" not in s["updates"][0]["instructions"]
        assert [_kind(c) for c in s["creates"]] == ["read"] and "Dude" in _read(s["creates"][0]), heard  # never the classifier
        assert "wait" not in relay.of("tts.end", id=relay.of("front.reply", stt="s1")[0]["id"])[0]
    assert not brief.asks_identity("are you sure?", "Dude") and not brief.asks_identity("is this working?", "Dude")


def test_a_classifier_that_said_nothing_still_names_the_task():
    # live 2026-11-28 (run 9): the decision ran out of tokens on reasoning (said nothing): every hand-off said "let me check that"
    async def scenario(relay, fake, bridge):
        await _turn(relay, "s1")

    relay, fake, _ = asyncio.run(run(scenario, cfg_extra={"realtime_prefilter": False}, fake_kw={"transcript": "What is on my calendar today?", "classify": lambda h: ""}))
    s = fake.sessions[0]
    assert _read(s["creates"][-1]) in [brief.holding_line("What is on my calendar today?", n) for n in range(3)] and "calendar" in _read(s["creates"][-1])
    assert s["creates"][0]["max_output_tokens"] >= 200  # room for the 2.x models' reasoning
    assert any(u.get("reasoning") == {"effort": "minimal"} for u in s["updates"])


def test_a_goodbye_while_the_agent_is_on_an_answer_keeps_waiting_for_it():
    async def scenario(relay, fake, bridge):
        await _turn(relay, "s1")  # handed off
        await _turn(relay, "s2")  # "okay, bye."
        await relay.send({"t": "tts", "id": "t1", "text": "Standup at ten.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))

    script = [{"heard": "what is on my calendar today?", "handoff": True}, {"heard": "okay, bye.", "said": "Bye!"}]
    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"script": script}))
    assert "absorbed" not in relay.of("tts.end", id="t1")[0] and "t1" in relay.audio  # its answer still comes


def test_the_opener_plays_only_with_its_whole_line_known(tmp_path):
    # live 2026-11-28 (run 10): an opener played while the turn was decided left "\u2026" on the glass (the device
    # takes a say's text once): it now waits for its line, and that line's text comes before any of its audio
    async def scenario(relay, fake, bridge):
        await asyncio.sleep(0.6)  # the session opens at the first listen: the opener renders then
        await _turn(relay, "s1")

    book = tmp_path / "realtime-usage.json"
    opener = {"realtime_opener": True}
    relay, fake, _ = asyncio.run(run(scenario, cfg_extra=opener, fake_kw={"transcript": "is the FPS faster now?", "classify": lambda h: "AGENT: the FPS"}, usage_path=book))
    creates = fake.sessions[0]["creates"]
    assert _read(creates[0]) == brief.OPENER and (tmp_path / "opener-marin.pcm").exists()
    assert [_kind(c) for c in creates[1:]] == ["decide", "read"]
    line = _read(creates[2])
    assert "FPS" in line and line[0].islower()  # follows the opener without its first word
    rid = relay.of("front.reply", stt="s1")[0]["id"]
    assert relay.of("tts.plan", id=rid)[0]["text"] == f"{brief.OPENER} {line}" == relay.of("tts.text", id=rid)[-1]["text"]
    mine = [e[0] for e in relay.order if e[1] == rid]
    assert mine.index("plan") < mine.index("bin")  # the whole text before the first sound
    # a second run with the same voice renders nothing; a turn plainly the agent's needs no classifier
    relay, fake, _ = asyncio.run(run(scenario, cfg_extra=opener, fake_kw={"transcript": "what is on my calendar today?"}, usage_path=book))
    assert [_kind(c) for c in fake.sessions[0]["creates"]] == ["read"]
    # a talker reply and an identity answer have no opener (run 10: "Mm, Dude, yes.")
    for heard, extra in (("do you think so?", {}), ("who are you?", {})):
        relay, fake, _ = asyncio.run(run(scenario, cfg_extra=opener, fake_kw={"transcript": heard, "classify": lambda h: "SELF"}, usage_path=book))
        assert not relay.of("tts.text")[-1]["text"].startswith(brief.OPENER), heard
        assert all("instructions" not in c for c in fake.sessions[0]["creates"] if "conversation" not in c)


def test_with_a_device_that_takes_text_later_the_opener_covers_the_decision(tmp_path):
    # the 1.46 firmware has say_text: the opener sounds at the turn's end, the line's whole text follows it
    # (before any of the line's audio), so the glass shows "Mm," then the rest, never "\u2026"
    async def scenario(relay, fake, bridge):
        await asyncio.sleep(0.6)
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True, "text_later": True})
        await relay.mic("s1", speech(500) + silence(700))
        await relay.until(lambda: relay.of("front.reply", stt="s1") and relay.of("tts.end", id=relay.of("front.reply", stt="s1")[0]["id"]))
        await relay.send({"t": "stt.end", "id": "s1"})

    book = tmp_path / "realtime-usage.json"
    for out, kinds in (("AGENT: the FPS", ["decide", "read"]), ("SELF", ["decide", "talk"])):
        relay, fake, _ = asyncio.run(run(scenario, cfg_extra={"realtime_opener": True},
                                         fake_kw={"transcript": "is the FPS faster now?", "classify": lambda h, o=out: o}, usage_path=book))
        creates = [c for c in fake.sessions[0]["creates"] if not (c.get("instructions") == brief.READ_ALOUD and _read(c) == brief.OPENER)]  # not its render
        assert [_kind(c) for c in creates] == kinds
        rid = relay.of("front.reply", stt="s1")[0]["id"]
        mine = [e for e in relay.order if e[1] == rid]
        texts = [m["text"] for m in relay.of("tts.text", id=rid)]
        assert mine[0][0] in ("bin", "word") and texts[0] == brief.OPENER  # the opener first, with its own text
        assert all(b == a or b.startswith(a + " ") for a, b in zip(texts, texts[1:])) and texts[-1].startswith(brief.OPENER + " ")
        if kinds[1] == "read":
            k = next(i for i, e in enumerate(mine) if e[0] == "plan")
            opener_n = max(e[2] + e[3] for e in mine[:k] if e[0] == "bin")
            assert all(e[2] >= opener_n for e in mine[k:] if e[0] == "bin")  # the line's audio comes after its text
            assert relay.of("tts.plan", id=rid)[0]["text"] == texts[-1]
        else:
            assert creates[-1]["instructions"].endswith(brief.AFTER_OPENER)  # it goes on after "Mm,"


def test_the_fixed_lines_are_rendered_once_and_then_sound_with_no_request(tmp_path):
    # live 2026-11-28 (run 11): a hum's "Mm-hm?" and "Yep, Dude here." were the slowest lines (1.0 to 1.1 s)
    async def scenario(relay, fake, bridge):
        await relay.send({"t": "front.context", "text": "Dude", "name": True})
        await asyncio.sleep(0.8)  # the session opens at the first listen: the fixed lines render then
        await _turn(relay, "s1")

    book = tmp_path / "realtime-usage.json"
    clips = {"realtime_clips": True}
    async def first(relay, fake, bridge):
        await scenario(relay, fake, bridge)
        for _ in range(150):  # rendered after the turn (never while it is open)
            if len(list(tmp_path.glob("line-marin-*.pcm"))) >= 5:
                break
            await asyncio.sleep(0.1)

    relay, fake, _ = asyncio.run(run(first, cfg_extra=clips, fake_kw={"transcript": "hmm."}, usage_path=book))
    rendered = {_read(c) for c in fake.sessions[0]["creates"]}
    assert {brief.ACK, brief.AGAIN, "Yep, it's Dude."} <= rendered and len(list(tmp_path.glob("line-marin-*.pcm"))) == 5
    for heard, line in (("hmm.", brief.ACK), ("who are you?", None)):
        relay, fake, _ = asyncio.run(run(scenario, cfg_extra=clips, fake_kw={"transcript": heard}, usage_path=book))
        rid = relay.of("front.reply", stt="s1")[0]["id"]
        said = relay.of("tts.text", id=rid)[-1]["text"]
        assert said not in [_read(c) for c in fake.sessions[0]["creates"]]  # its line from its audio on disk: no request
        assert said == line if line else said.startswith(("Yep", "It's")) and "Dude" in said
        assert relay.audio.get(rid) and relay.of("tts.end", id=rid)[0]["ms"]["first_audio"] < 50
        assert {w["i"] for w in relay.of("tts.word", id=rid)} == set(range(len(said.split())))


def test_plainly_the_agents_turn_is_handed_off_without_the_classifier():
    # live 2026-11-28 (run 10, turn 7): the classifier said SELF and the talker said "I don't remember that request."
    async def scenario(relay, fake, bridge):
        await _turn(relay, "s1")

    for heard in ("Thanks, and what was the last thing I asked you to remember?", "When is my next meeting?", "Did I get any email?"):
        relay, fake, _ = asyncio.run(run(scenario, fake_kw={"transcript": heard, "classify": lambda h: "SELF"}))
        assert [_kind(c) for c in fake.sessions[0]["creates"]] == ["read"], heard
        assert relay.of("tts.end", id=relay.of("front.reply", stt="s1")[0]["id"])[0].get("wait") is True
    assert "remember" in brief.CLASSIFY and "I don't know" in brief.CLASSIFY


def test_a_talker_reply_that_starts_to_say_it_does_not_know_is_handed_off_unheard():
    async def scenario(relay, fake, bridge):
        await _turn(relay, "s1")

    relay, fake, _ = asyncio.run(run(scenario, fake_kw={"transcript": "do you think it will work?", "classify": lambda h: "SELF",
                                                         "script": [{"heard": "do you think it will work?", "said": "I don't know that one, Juan, sorry."}]}))
    rid = relay.of("front.reply", stt="s1")[0]["id"]
    texts = [m["text"] for m in relay.of("tts.text", id=rid)]
    assert texts and not any("know" in t for t in texts), texts  # none of it reached Molty
    assert relay.of("tts.end", id=rid)[0].get("wait") is True and len(relay.of("tts.end", id=rid)) == 1
    assert [_kind(c) for c in fake.sessions[0]["creates"]] == ["decide", "talk", "read"]
    assert any(e[0] == "bin" for e in relay.order if e[1] == rid)  # the holding line's audio, only


def test_chit_chat_starts_at_the_turns_end_and_anything_else_cancels_it_unheard():
    async def scenario(relay, fake, bridge):
        await _turn(relay, "s1")

    speculate = {"realtime_speculate": True}
    relay, fake, _ = asyncio.run(run(scenario, cfg_extra=speculate, fake_kw={"transcript": "how is it going?", "transcribe_ms": 500}))
    s = fake.sessions[0]
    assert [_kind(c) for c in s["creates"]] == ["talk"]  # the one started at the turn's end is the reply
    create = next(e for e in fake.log if e.get("ev") == "create")
    assert create["kind"] == "reply" and not create["speaking"]
    rid = relay.of("front.reply", stt="s1")[0]["id"]
    assert relay.audio.get(rid) and relay.of("tts.end", id=rid)[0].get("wait") is None
    # the agent's turn: the talker started, then was cancelled before a sound; the holding line is all Molty says
    relay, fake, _ = asyncio.run(run(scenario, cfg_extra=speculate, fake_kw={"transcript": "what is on my calendar today?", "transcribe_ms": 500}))
    rid = relay.of("front.reply", stt="s1")[0]["id"]
    assert [_kind(c) for c in fake.sessions[0]["creates"]] == ["talk", "read"]
    assert relay.of("tts.text", id=rid)[-1]["text"] in [brief.holding_line("what is on my calendar today?", n) for n in range(3)]
    assert len(relay.of("tts.end", id=rid)) == 1 and relay.of("tts.end", id=rid)[0]["wait"] is True


def test_composed_lines():
    h = brief.holding_line
    assert h("What is on my calendar today?") == "Okay, your calendar, let me check."
    assert h("is the FPS faster now?", 1) == "The FPS faster, one moment."
    assert [brief.after_opener(h("what is on my calendar?", n)) for n in range(3)] == ["your calendar, let me check.", "your calendar, one moment.", "checking your calendar."]
    assert h("hmm what was that") == "Okay, let me check that."
    for heard in ("What is on my calendar today?", "It seems that you are speaking twice.", "Can you remind me to call Ana?"):
        for n in range(3):
            assert brief.is_holding(h(heard, n), heard), h(heard, n)
    assert h("what is on my calendar?", 0, "your calendar") == "Okay, your calendar, let me check."
    assert brief.kinds("Hey Molty, how is it going?") == ["greeting", "how"] and brief.kinds("what time is it?") is None
    assert brief.is_hum("Hmm.") and not brief.is_hum("okay, bye") and brief.is_goodbye("Okay, bye.")
    assert brief.after_opener("Okay, your calendar, let me check.") == "your calendar, let me check."
    assert brief.still_line("what is on my calendar today?") == "Still checking your calendar."
    ok = brief.faithful
    assert ok("You have the team standup at ten.", "Got it: You have the team standup at 10.")[0]
    assert not ok("You have the team standup at ten.", "I can't see your calendar.")[0]
    assert not brief.is_holding("Okay, your calendar, let me check.Okay, your calendar, let me check.", "my calendar")


def test_late_agent_answer_to_handed_turn_still_speaks_after_new_turn_and_idle_close():
    # Live 2026-12-01: Grokbot answered a handed-off turn after a second turn or front.end(idle)
    # cleared _waiting_for, and the front silently absorbed both answers as context.
    async def scenario_after_new_turn(relay, fake, bridge):
        await _turn(relay, "s1")  # handed off
        await _turn(relay, "s2")  # follow-up turn before agent finishes s1
        await relay.send({"t": "tts", "id": "t1", "text": "Here is Grokbot's real answer.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))
        await relay.send({"t": "tts", "id": "t2", "text": "Duplicate follow-up.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="t2"))

    script = [{"heard": "check my open roles", "handoff": True}, {"heard": "how is it going?", "said": "Doing well!"}]
    relay, _, _ = asyncio.run(run(scenario_after_new_turn, fake_kw={"script": script}))
    assert "absorbed" not in relay.of("tts.end", id="t1")[0] and "t1" in relay.audio
    assert relay.of("tts.end", id="t2")[0].get("absorbed") is True

    async def scenario_after_idle_close(relay, fake, bridge):
        await _turn(relay, "s1")  # handed off
        await relay.send({"t": "front.end", "reason": "idle"})
        await asyncio.sleep(0.05)
        await relay.send({"t": "tts", "id": "t1", "text": "Grokbot finished after idle close.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))

    relay2, _, _ = asyncio.run(run(scenario_after_idle_close, fake_kw={"script": [{"heard": "check my open roles", "handoff": True}]}))
    assert "absorbed" not in relay2.of("tts.end", id="t1")[0] and "t1" in relay2.audio
