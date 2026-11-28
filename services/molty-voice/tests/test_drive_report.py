"""`run --fake --drive` (molty_voice/drive.py) and `molty-voice report` (molty_voice/report.py)."""

import asyncio
import json

import numpy as np

from molty_voice import drive
from molty_voice.report import report

SR = 16000


class Front:
    def __init__(self):
        self.got: dict[str, bytearray] = {}

    async def listen_audio(self, mid, pcm16):
        self.got.setdefault(mid, bytearray()).extend(pcm16)


def test_the_drive_feeds_each_turn_after_its_pause_and_notes_its_speech(monkeypatch):
    monkeypatch.setattr(drive, "TAIL_S", 0.3)
    notes = []
    turns = [{"heard": "hello there", "pause_s": 0.2}, {"heard": "bye", "pause_s": 0.1}]
    d = drive.Driver(Front(), turns, voice="bursts", note=lambda k, v: notes.append(v))

    async def go():
        d.listen("s1")
        await asyncio.sleep(2.0)
        d.stop("s1")
        return d.front.got["s1"]

    pcm = np.frombuffer(bytes(asyncio.run(go())), "<i2")
    loud = np.nonzero(np.abs(pcm) > 1000)[0]
    assert abs(loud[0] / SR - 0.2) < 0.02  # the pause first, then the person speaks
    assert d.next == 1  # the turn is spoken: the next listen gets turn 2
    ends = [n for n in notes if "speech_end" in n]
    starts = [n for n in notes if "speech_start" in n]
    assert starts[0]["heard"] == "hello there" and starts[0]["listen"] == "s1" and ends[0]["turn"] == 1
    assert 0.6 < ends[0]["speech_end"] - starts[0]["speech_start"] < 0.9  # the buzz: 0.32 s a word


def box_log(tmp, rows):
    (tmp / "box-1.jsonl").write_text(json.dumps({"meta": {}}) + "\n" + "\n".join(json.dumps({"t": t, "k": k, "v": v}) for t, k, v in rows) + "\n")


def drive_rows(late_cue=False, told=True, twice=False):
    """Two turns: a small-talk reply, then a hand-off (holding line, the agent's answer)."""
    r = [(10.0, "in", {"t": "stt.start", "id": "s1", "front": True}), (10.6, "drive", {"turn": 1, "listen": "s1", "heard": "hi", "speech_start": 10.6}),
         (11.0, "drive", {"turn": 1, "listen": "s1", "speech_end": 11.0}),
         (11.3, "out", {"t": "front.reply", "id": "f1", "stt": "s1"}),
         (11.31, "out", {"t": "tts.word", "id": "f1", "i": 0, "start_s": 0.1}), (11.31, "out", {"t": "tts.word", "id": "f1", "i": 1, "start_s": 0.5}),
         (11.32, "frame", {"s": "f1", "seq": 0, "n": 16000}), (11.4, "out", {"t": "tts.text", "id": "f1", "text": "Hey Juan!", "final": True}),
         (11.5, "out", {"t": "tts.end", "id": "f1"}),
         (13.0, "in", {"t": "stt.start", "id": "s2", "front": True}), (13.6, "drive", {"turn": 2, "listen": "s2", "heard": "my calendar?", "speech_start": 13.6}),
         (14.0, "drive", {"turn": 2, "listen": "s2", "speech_end": 14.0}),
         (14.2, "out", {"t": "front.reply", "id": "f2", "stt": "s2"}), (14.21, "out", {"t": "tts.word", "id": "f2", "i": 0, "start_s": 0.0}),
         (14.22, "frame", {"s": "f2", "seq": 0, "n": 16000}), (14.3, "out", {"t": "tts.text", "id": "f2", "text": "Mm, your calendar, let me check.", "final": True}),
         (14.4, "out", {"t": "tts.end", "id": "f2", "wait": True}),
         (16.0, "in", {"t": "tts", "id": "a1", "front": "inner", "turn": "s2"}),
         (16.1, "frame", {"s": "a1", "seq": 0, "n": 32000}), (16.2 if late_cue else 16.05, "out", {"t": "tts.word", "id": "a1", "i": 1, "start_s": 0.4}),
         (16.3, "out", {"t": "tts.text", "id": "a1", "text": "Mm, your calendar, let me check." if twice else "Standup at ten.", "final": True}),
         (16.4, "out", {"t": "tts.end", "id": "a1"})]
    for turn_id, heard, said in (("j1", "hi", "Hey Juan!"), ("j2", "my calendar?", "Mm, your calendar, let me check.")):
        r.append((12.0, "agent", {"got": heard, "turn_id": turn_id, "front": {"said": said, "waiting": False} if told else None}))
    return r


def device_log(tmp, *, stall=False, tail=False, late_text=False, overlap=False):
    lines = ["1 100.000 [j_a] EVT audio.say start ms=1000", "2 101.100 [j_a] EVT audio.say end ESP_OK took=1100ms frames=4 bytes=32000",
             "3 101.100 [j_a] EVT audio.cues sound=40 w0: 100:-:52 500:300:451", "4 101.100 [j_a] EVT audio.text -:2",
             "5 101.150 EVT say words=2 spoken=2",
             "6 103.000 [j_b] EVT audio.say start ms=1000", "7 104.100 [j_b] EVT audio.say end ESP_OK took=1100ms frames=4 bytes=32000",
             "8 104.100 [j_b] EVT audio.cues sound=40 w0: 0:-:0", "9 104.100 [j_b] EVT audio.text -:6",
             f"10 104.150 EVT say words={6} spoken=6",
             f"11 {104.0 if overlap else 105.000} [j_c] EVT audio.say start ms=2000",
             "12 107.100 [j_c] EVT audio.say end ESP_OK took=2100ms frames=7 bytes=64000",
             f"13 107.100 [j_c] EVT audio.cues sound=40 w0: 0:-:0 400:-:{900 if stall else 351} 700:-:{900 if stall else 651} 1000:-:{1950 if tail else 951}{'e' if tail else ''}",
             f"14 107.100 [j_c] EVT audio.text {'-:2 1200:3' if late_text else '-:3'}",
             f"15 107.150 EVT say words=3 spoken={2 if tail else 3}"]
    p = tmp / "device.txt"
    p.write_text("\n".join(lines) + "\n")
    return p


def test_a_clean_drive_passes_all_three_and_times_each_turn(tmp_path):
    box_log(tmp_path, drive_rows())
    text, ok = report(tmp_path, device_log(tmp_path))
    head = text.splitlines()[:3]
    assert ok and all(" PASS " in h for h in head), text
    assert "7 words" in head[0] and "100% within 80 ms" in head[0]
    # Molty's first sound on the box's clock by the fastest say: turn 1 the base (its first frame), turn 2 alike
    assert " 1  hi " in text and "  320  " in text and "yes" in text


def test_each_symptom_fails_and_says_which_side(tmp_path):
    box_log(tmp_path, drive_rows(late_cue=True, told=False, twice=True))
    text, ok = report(tmp_path, device_log(tmp_path, stall=True, tail=True, late_text=True, overlap=True))
    head = text.splitlines()[:3]
    assert not ok and all(" FAIL " in h for h in head), text
    assert "the box sent its cue" in text  # a box-side late cue
    assert "stall: the words stopped" in text or "burst" in text
    assert "shown only after the audio ended" in text and "text left after the audio: 1 of 3" in text
    assert "its text reached Molty at 1200 ms" in text  # the relay's say_text came after the word's sound
    assert "voiced twice" in text and "began before its holding line ended" in text
    assert "the agent got the words but not what the front said" in text


def test_a_drive_ignores_molty_s_mic_and_the_box_log_has_every_message_and_frame(tmp_path):
    from test_realtime import DEVICE, KEY, TOKEN, Relay, speech
    from websockets.asyncio.server import serve

    from molty_voice.bridge import Bridge
    from molty_voice.config import Config
    from molty_voice.fake_realtime import FakeRealtime

    class Drive:
        def __init__(self):
            self.calls = []

        def listen(self, mid):
            self.calls.append(("listen", mid))

        def stop(self, mid):
            self.calls.append(("stop", mid))

        def ended(self, why):
            self.calls.append(("ended", why))

    async def go():
        async with FakeRealtime() as fake:
            relay = Relay()
            async with serve(relay.handler, "127.0.0.1", 0) as rs:
                cfg = Config(relay=f"http://127.0.0.1:{rs.sockets[0].getsockname()[1]}", device_id=DEVICE, token=TOKEN, engine="realtime",
                             realtime_key=KEY, realtime_url=fake.url, realtime_opener=False, realtime_speculate=False, realtime_clips=False,
                             realtime_align="energy", realtime_record=str(tmp_path))
                b = Bridge(cfg)
                b.drive = Drive()
                task = asyncio.create_task(b.serve_once())
                await asyncio.wait_for(b.connected.wait(), 5)
                await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
                await relay.mic("s1", speech(600))  # Molty's own mic: ignored
                await relay.send({"t": "tts", "id": "t1", "text": "Hello there.", "front": "plain"})
                await relay.until(lambda: relay.of("tts.end", id="t1"))
                await relay.send({"t": "stt.end", "id": "s1"})
                await relay.send({"t": "front.end", "reason": "stop_phrase"})
                await asyncio.sleep(0.3)
                await relay.ws.close()
                await asyncio.wait_for(task, 5)
            return b, fake

    b, fake = asyncio.run(go())
    assert b.drive.calls == [("listen", "s1"), ("stop", "s1"), ("ended", "stop_phrase")]
    assert sum(s["appended"] for s in fake.sessions) == 0  # nothing of Molty's mic reached the provider
    rows = [json.loads(x) for x in next(tmp_path.glob("box-*.jsonl")).read_text().splitlines()[1:]]
    assert any(r["k"] == "in" and r["v"]["t"] == "stt.start" for r in rows)
    assert any(r["k"] == "out" and r["v"]["t"] == "tts.end" and r["v"]["id"] == "t1" for r in rows)
    assert sum(r["v"]["n"] for r in rows if r["k"] == "frame" and r["v"]["s"] == "t1") > 0


def test_a_live_drive_needs_live_ok_and_ends_after_the_script(tmp_path, monkeypatch, capsys):
    from molty_voice import cli
    from molty_voice.config import Config, save

    path = tmp_path / "config.json"
    save(Config(relay="http://r", device_id="molty-k7m2q9xa4c", token="molty-k7m2q9xa4c." + "A" * 43), path)
    built = []
    monkeypatch.setattr(cli, "Bridge", lambda *a, **kw: built.append(1))
    monkeypatch.setenv("MOLTY_REALTIME_KEY", "a-real-key-would-cost")
    assert cli.main(["--config", str(path), "run", "--drive", "--fake-voice", "bursts"]) == 2
    assert "--live-ok" in capsys.readouterr().err and not built  # nothing opened, nothing spent

    # the script said and no end from the conversation: the drive stops by itself AFTER_LAST_S later
    monkeypatch.setattr(drive, "AFTER_LAST_S", 0.3)

    async def go():
        d = drive.Driver(Front(), [{"heard": "hi"}], start=lambda: asyncio.sleep(0))
        d.next = 1
        t0 = asyncio.get_running_loop().time()
        await d.run(timeout_s=30)
        return asyncio.get_running_loop().time() - t0

    assert asyncio.run(go()) < 2


def test_a_live_transcript_is_matched_to_its_turn_and_a_wrong_one_is_flagged(tmp_path):
    from molty_voice.fake_agent import same

    assert same("what's up?", "What's up.") == 1.0 and same("what is on my calendar today?", "what's on my calendar") < 1
    rows = drive_rows()
    for r in rows:
        if r[1] == "agent" and r[2]["got"] == "hi":
            r[2]["got"] = "Hi!"  # a live transcript: still turn 1
        if r[1] == "agent" and r[2]["got"] == "my calendar?":
            r[2]["got"] = "the weather tomorrow"  # heard wrong
    box_log(tmp_path, rows)
    text, ok = report(tmp_path, device_log(tmp_path))
    assert not ok and "turn 2: the agent got 'the weather tomorrow' for 'my calendar?' (a wrong transcript)" in text
    assert not [x for x in text.splitlines() if x.startswith("  thinker: turn 1")]  # "Hi!" is turn 1's words


def test_a_refused_key_is_the_reason_everywhere_and_never_the_key(tmp_path, caplog):
    from test_realtime import KEY, Relay, speech
    from websockets.asyncio.server import serve

    from molty_voice.bridge import Bridge
    from molty_voice.config import Config
    from molty_voice.fake_realtime import FakeRealtime

    async def go():
        async with FakeRealtime(error="token_invalidated") as fake:
            relay = Relay()
            async with serve(relay.handler, "127.0.0.1", 0) as rs:
                cfg = Config(relay=f"http://127.0.0.1:{rs.sockets[0].getsockname()[1]}", device_id="molty-k7m2q9xa4c", token="molty-k7m2q9xa4c." + "A" * 43,
                             engine="realtime", realtime_key=KEY, realtime_url=fake.url, realtime_opener=False, realtime_clips=False, realtime_align="energy",
                             realtime_record=str(tmp_path))
                b = Bridge(cfg)
                task = asyncio.create_task(b.serve_once())
                await asyncio.wait_for(b.connected.wait(), 5)
                await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
                await relay.mic("s1", speech(300))
                await relay.until(lambda: relay.of("stt.final", id="s1"))
                await relay.ws.close()
                await asyncio.wait_for(task, 5)
            return relay, b

    relay, b = asyncio.run(go())
    assert "token_invalidated: Your API key has been invalidated." in relay.of("stt.final", id="s1")[0]["error"]
    assert any(r.levelname == "WARNING" and "token_invalidated" in r.getMessage() for r in caplog.records)
    assert b.front.fatal == "token_invalidated: Your API key has been invalidated."
    assert KEY not in caplog.text and KEY not in "".join(p.read_text() for p in tmp_path.iterdir())
    # ...and the report says so first, never a guess about the firmware
    (tmp_path / "device.txt").write_text("")
    text, ok = report(tmp_path, tmp_path / "device.txt")
    assert not ok and text.splitlines()[0] == "run      FAIL  provider: token_invalidated: Your API key has been invalidated."
    assert "the run died" in text.splitlines()[1] and "firmware" not in text


def test_a_drive_stops_at_once_when_the_provider_refuses_it():
    class Dead(Front):
        fatal = ""

    front = Dead()
    d = drive.Driver(front, [{"heard": "hi"}, {"heard": "bye"}], start=lambda: asyncio.sleep(0))

    async def go():
        asyncio.get_running_loop().call_later(0.3, setattr, front, "fatal", "token_invalidated: Your API key has been invalidated.")
        t0 = asyncio.get_running_loop().time()
        await d.run(timeout_s=300)
        return asyncio.get_running_loop().time() - t0

    assert asyncio.run(go()) < 2 and d.failed == "provider: token_invalidated: Your API key has been invalidated."


def test_check_key_says_ok_or_the_provider_s_error_and_never_the_key(tmp_path, monkeypatch, capsys):
    from molty_voice import cli
    from molty_voice.fake_realtime import FakeRealtime

    monkeypatch.setenv("MOLTY_REALTIME_KEY", "sk-proj-secretsecret1234")
    for error, rc, said in ((None, 0, "ok: the provider accepted the key"), ("token_invalidated", 1, "failed: token_invalidated: Your API key")):
        async def serve_it():
            async with FakeRealtime(error=error) as fake:
                return await asyncio.to_thread(cli.main, ["--config", str(tmp_path / "none.json"), "check-key", "--realtime-url", fake.url])

        assert asyncio.run(serve_it()) == rc
        out = capsys.readouterr()
        assert said in out.out + out.err and "secretsecret" not in out.out + out.err


def test_a_hum_heard_as_a_hum_is_no_wrong_transcript_but_other_words_are(tmp_path):
    from molty_voice.report import hears

    assert hears("hmm.", "Hm?") == 1.0 and hears("hmm.", "Mm-hm.") == 1.0 and hears("hmm.", "uh") == 1.0
    assert hears("hmm.", "hello there") < 0.5 and hears("what's up?", "Hm?") < 0.5
    rows = drive_rows()
    for r in rows:
        if r[1] == "drive" and r[2].get("heard") == "hi":
            r[2]["heard"] = "hmm."
        if r[1] == "agent" and r[2]["got"] == "hi":
            r[2]["got"] = "Hm?"
    box_log(tmp_path, rows)
    text, ok = report(tmp_path, device_log(tmp_path))
    assert ok and "hmm. (hum: Hm?)" in text, text
    for r in rows:
        if r[1] == "agent" and r[2]["got"] == "Hm?":
            r[2]["got"] = "Hello."  # the live cloud STT's guess: a wrong transcript, still flagged
    box_log(tmp_path, rows)
    text, ok = report(tmp_path, device_log(tmp_path))
    assert not ok and "the agent got 'Hello.' for 'hmm.' (a wrong transcript)" in text
