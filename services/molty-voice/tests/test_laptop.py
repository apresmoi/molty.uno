"""The laptop engine without a microphone, Apple's model or Pocket TTS: the silence rule, the sentence split, the word
placement, the ears' protocol against a fake helper process, the mouth on a fake model, and the bridge end to end."""

import asyncio
import json
import sys
import textwrap
import threading
import time
from pathlib import Path

import numpy as np
import pytest
from websockets.asyncio.server import serve

from molty_voice import cli, framing
from molty_voice.bridge import Bridge
from molty_voice.config import DEFAULT_VOICE, DEFAULT_VOICES, LAPTOP_VOICES, Config, save
from molty_voice.laptop import Ears, Laptop, LaptopError, Listen, Mouth, SilenceRule, adapt, place, sentences

DEVICE = "molty-k7m2q9xa4c"
TOKEN = DEVICE + "." + "A" * 43
RATE = 16000


def frames(level: float, seconds: float, rate: int = RATE) -> np.ndarray:
    """A steady tone at `level` (a person's voice to the energy gate), or silence at 0."""
    n = int(rate * seconds)
    return (level * np.sin(np.arange(n) * 2 * np.pi * 220 / rate)).astype(np.float32)


NOISE = 0.0005  # about -69 dBFS: the room before anyone speaks


def room(seconds: float) -> np.ndarray:
    return (NOISE * np.random.default_rng(1).standard_normal(int(RATE * seconds))).astype(np.float32)


# ---------------- the silence rule ----------------


def test_silence_rule_ends_the_turn_after_a_word_and_the_quiet():
    r = SilenceRule(0.3)
    r.audio(room(0.5))
    r.audio(frames(0.2, 0.8))
    r.heard("hello molty")
    assert r.check() is None  # still speaking
    r.audio(room(0.16))
    assert r.check() is None  # quiet, but not 300 ms yet
    r.audio(room(0.24))
    assert r.check() == "turn_end"
    r.audio(room(1.0))
    assert r.check() is None  # once


def test_silence_rule_a_short_turn_ends_before_its_words_come():
    r = SilenceRule(0.3)
    r.audio(room(0.5))
    r.audio(frames(0.2, 0.4))  # "yes": Apple writes it only later
    r.audio(room(0.4))
    assert r.check() == "turn_end"


def test_silence_rule_a_knock_is_not_a_turn_and_nobody_spoke_ends_it():
    r = SilenceRule(0.3, no_speech_s=2.0)
    r.audio(room(0.5))
    r.audio(frames(0.3, 0.08))  # one loud frame
    r.audio(room(1.0))
    assert r.check() is None
    r.audio(room(1.2))
    assert r.check() == "no_speech"
    r.heard("late word")
    r.audio(room(0.5))
    assert r.check() is None  # never both


def test_silence_rule_a_voice_under_the_gate_counts_from_its_words():
    r = SilenceRule(0.3)
    r.audio(room(2.0))  # Apple heard words the gate did not: the quiet starts at them, never at the listen's start
    r.heard("hi")
    assert r.check() is None
    r.audio(room(0.32))
    assert r.check() == "turn_end"


def test_silence_rule_without_no_speech_waits():
    r = SilenceRule(0.3)
    r.audio(room(5.0))
    assert r.check() is None


# ---------------- the mouth's pieces ----------------


def test_sentences_keep_every_token_in_order():
    text = 'Okay, your calendar is clear. So "let me check"! Two more? Yes… and then 3.5 km'
    got = sentences(text)
    assert [w for s in got for w in s] == text.split()
    assert [" ".join(s) for s in got] == ["Okay, your calendar is clear.", 'So "let me check"!', "Two more?", "Yes…", "and then 3.5 km"]
    assert sentences("  ") == []


def test_place_gives_one_start_per_word_in_order():
    gap, word = frames(0.0, 0.15), frames(0.3, 0.3)
    x = np.concatenate([gap, word, gap, word, gap, word, gap])
    starts = place(x, ["one", "two", "three"])
    assert len(starts) == 3 and starts == sorted(starts)
    for s, truth in zip(starts, [0.15, 0.6, 1.05]):
        assert abs(s / RATE - truth) < 0.1

    class Deaf:
        def starts(self, x, words):
            return None

    assert place(x, ["one", "two", "three"], Deaf()) == starts  # a line the aligner does not hear: the envelope

    class Sure:
        def starts(self, x, words):
            return [10, 20, 30]

    assert place(x, ["one", "two", "three"], Sure()) == [10, 20, 30]


class FakePocket:
    """Pocket TTS's surface: 24 kHz, a state per voice, audio in 80 ms chunks, a word of sound and a gap each."""

    sample_rate = 24000

    def __init__(self, delay: float = 0.0):
        self.lines, self.voices, self.delay, self.stopped = [], [], delay, 0

    def get_state_for_audio_prompt(self, voice):
        self.voices.append(voice)
        return {"voice": voice}

    def generate_audio_stream(self, state, text, stop=None):
        self.lines.append((state["voice"], text))
        x = np.concatenate([np.concatenate([np.zeros(2400, np.float32), np.full(7200, 0.3, np.float32)]) for _ in text.split()]
                           + [np.zeros(2400, np.float32)])
        for i in range(0, len(x), 1920):
            if stop is not None and stop.is_set():
                self.stopped += 1
                return
            time.sleep(self.delay)
            yield _Tensor(x[i : i + 1920])


class _Tensor:
    def __init__(self, x):
        self.x = x

    def numpy(self):
        return self.x


def test_mouth_streams_and_cues_every_word_once_in_order():
    m = Mouth()
    m.model = FakePocket()
    got, cues = [], []

    async def audio(x):
        got.append(x)

    async def word(w, s):
        cues.append((w, s))

    text = "Hello there. How are you today?"
    n = asyncio.run(m.synthesize(text, "alba", audio, on_word=word))
    assert n == sum(x.size for x in got) and got
    assert [w for w, _ in cues] == text.split()
    starts = [s for _, s in cues]
    assert starts == sorted(starts)
    # each word's sound starts 0.1 s into its 0.4 s slot; the second sentence after the first's 0.9 s of audio
    for i, s in enumerate(starts[:2]):
        assert abs(s - (0.1 + 0.4 * i)) < 0.06
    assert abs(starts[2] - (0.9 + 0.1)) < 0.06
    assert m.model.lines == [("alba", "Hello there."), ("alba", "How are you today?")]


def test_mouth_cancel_stops_the_line_and_the_next_one_goes():
    m = Mouth()
    m.model = FakePocket(delay=0.02)

    async def go():
        first = asyncio.Event()

        async def audio(x):
            first.set()

        t = asyncio.create_task(m.synthesize("a long line of many words to say slowly", "alba", audio))
        await first.wait()
        t.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t
        m.model.delay = 0.0
        return await asyncio.wait_for(m.synthesize("next.", "marius", audio), 5)

    assert asyncio.run(go()) > 0
    assert m.model.stopped == 1
    assert m.model.lines[-1] == ("marius", "next.")


def test_mouth_without_pocket_says_how_to_install(monkeypatch):
    monkeypatch.setitem(sys.modules, "pocket_tts", None)
    with pytest.raises(LaptopError, match=r"molty-voice\[laptop\]"):
        Mouth().load("alba")


# ---------------- the ears, against a fake helper ----------------

HELPER = '''
import json, sys
seen = {}
print(json.dumps({"t": "ready"}), flush=True)
for line in sys.stdin:
    m = json.loads(line)
    i = m.get("id")
    if m["t"] == "start":
        seen[i] = 0
    elif m["t"] == "audio" and i in seen:
        seen[i] += 1
        if seen[i] == 4:  # the words come a while after the voice, as Apple's do
            print(json.dumps({"t": "partial", "id": i, "text": "hello"}), flush=True)
    elif m["t"] == "end":
        if i == "l3":
            sys.exit(1)  # the helper dies mid-listen
        print(json.dumps({"t": "partial", "id": i, "text": "hello molty"}), flush=True)
        print(json.dumps({"t": "final", "id": i, "text": "hello molty."}), flush=True)
'''


@pytest.fixture
def helper(tmp_path) -> Path:
    exe = tmp_path / "ears"
    exe.write_text(f"#!{sys.executable}\n" + textwrap.dedent(HELPER))
    exe.chmod(0o755)
    return exe


def pcm(x: np.ndarray) -> bytes:
    return (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()


def test_ears_listen_partials_turn_end_and_final(helper):
    async def go():
        ears = Ears(exe=helper)
        seen = {"partials": [], "turn_end": 0}

        async def partial(t):
            seen["partials"].append(t)

        async def turn_end():
            seen["turn_end"] += 1

        trace = type("Trace", (), {"end": None, "ns": None})()
        # the kyutai engine's tuning comes along from the bridge and means nothing here
        s = Listen(ears, 0.3, on_word=partial, on_turn_end=turn_end, observer=trace, turn_end_threshold=0.6, prompt=None)
        await s.open()
        for x in (room(0.6), frames(0.2, 0.9), room(0.6)):
            for i in range(0, len(x), 4800):  # 300 ms frames, as Molty sends them
                await s.feed(pcm(x[i : i + 4800]))
        await asyncio.sleep(0.2)
        text = await s.finish()
        await s.close()
        await ears.stop()
        return text, seen, trace

    text, seen, trace = asyncio.run(go())
    assert text == "hello molty."
    assert seen["turn_end"] == 1
    assert "hello" in seen["partials"] and seen["partials"][-1] == "hello molty"
    assert trace.end["rule"] == "silence" and trace.end["held_s"] >= 0.3


def test_ears_failures_are_errors_never_empty(helper):
    async def go():
        ears = Ears(exe=helper)
        lap = Laptop(Config(engine="laptop"))
        lap.ears = ears
        out = []
        for n in range(3):  # l1, l2 fine (feed only), l3: the helper dies at its end
            s = lap.listen()
            await s.open()
            await s.feed(pcm(frames(0.2, 0.3)))
            if s.id == "l3":
                with pytest.raises(LaptopError):
                    await s.finish(timeout=2)
            else:
                out.append(await s.finish(timeout=2))
            await s.close()
        s = lap.listen()  # the helper starts again on the next listen
        await s.open()
        out.append(await s.finish(timeout=2))
        await s.close()
        await ears.stop()
        return out

    assert asyncio.run(go()) == ["hello molty.", "hello molty.", "hello molty."]


# ---------------- config, cli ----------------


def test_config_voices_per_engine():
    assert DEFAULT_VOICE == "alba-mackenna/casual.wav"  # Kyutai's "alba", the laptop's voice too
    assert "expresso/ex03-ex01_happy_001_channel1_334s.wav" in DEFAULT_VOICES  # the old default stays offered
    c = Config()
    assert (c.engine, c.laptop_voice, c.laptop_silence_ms) == ("kyutai", "alba", 300)
    a = adapt(Config(engine="laptop", laptop_voice="marius"))
    assert a.default_voice == "marius" and a.voices[0] == "marius" and sorted(a.voices) == sorted(LAPTOP_VOICES)


def test_run_refuses_a_drive_on_the_laptop_engine(tmp_path, capsys):
    p = tmp_path / "config.json"
    save(Config(relay="http://127.0.0.1:9", device_id=DEVICE, token=TOKEN), p)
    assert cli.main(["--config", str(p), "run", "--engine", "laptop", "--drive", "--live-ok"]) == 2
    assert "front" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        cli.main(["--config", str(p), "run", "--engine", "gpu"])


# ---------------- the bridge, end to end ----------------


def test_bridge_serves_the_relay_with_the_laptop_engine(helper):
    seen = {}

    async def relay(ws):
        seen["hello"] = json.loads(await ws.recv())
        await ws.send(json.dumps({"t": "voice.welcome", "device_id": DEVICE, "mode": "box", "voice": None}))
        await ws.send(json.dumps({"t": "tts", "id": "t1", "text": "Hi there. Bye.", "voice": "expresso/ex03-ex01_happy_001_channel1_334s.wav"}))
        await ws.send(json.dumps({"t": "tts", "id": "t2", "text": "Yo", "voice": "marius"}))
        audio, ends, words = {"t1": b"", "t2": b""}, {}, []
        while len(ends) < 2:
            m = await ws.recv()
            if isinstance(m, bytes):
                f = framing.decode(m)
                audio[f.s] += f.payload
            else:
                d = json.loads(m)
                if d["t"] == "tts.end":
                    ends[d["id"]] = d
                elif d["t"] == "tts.word":
                    words.append(d)
        seen.update(audio=audio, ends=ends, words=words)

        await ws.send(json.dumps({"t": "stt.start", "id": "s1", "rate": 16000, "no_speech_ms": 8000}))
        for seq, x in enumerate([room(0.3), room(0.3), frames(0.2, 0.3), frames(0.2, 0.3), frames(0.2, 0.3), room(0.3), room(0.3)]):
            await ws.send(framing.encode("s1", seq, pcm(x)))
        got = []
        while not any(d["t"] == "stt.turn_end" for d in got):
            m = await ws.recv()
            if isinstance(m, str):
                got.append(json.loads(m))
        await ws.send(json.dumps({"t": "stt.end", "id": "s1"}))
        while not any(d["t"] == "stt.final" for d in got):
            m = await ws.recv()
            if isinstance(m, str):
                got.append(json.loads(m))
        seen["stt"] = got
        await ws.close()

    async def go():
        async with serve(relay, "127.0.0.1", 0) as rs:
            port = rs.sockets[0].getsockname()[1]
            b = Bridge(Config(relay=f"http://127.0.0.1:{port}", device_id=DEVICE, token=TOKEN, name="laptop", engine="laptop"))
            b.local_speech.ears = Ears(exe=helper)
            b.local_speech.mouth.model = FakePocket()
            await asyncio.wait_for(b.serve_once(), 15)
            await b.local_speech.close()
            return b

    b = asyncio.run(go())
    assert seen["hello"] == {"t": "voice.hello", "name": "laptop", "version": "0.1.0", "voices": LAPTOP_VOICES, "stt": True, "tts": True}
    lines = b.local_speech.mouth.model.lines
    assert [x for x in lines if x[1] != "Yo"] == [("alba", "Hi there."), ("alba", "Bye.")]  # a Kyutai path: its own default
    assert ("marius", "Yo") in lines
    assert seen["ends"]["t1"] == {"t": "tts.end", "id": "t1"} and seen["ends"]["t2"] == {"t": "tts.end", "id": "t2"}
    assert [(w["i"], w["text"]) for w in seen["words"] if w["id"] == "t1"] == [(0, "Hi"), (1, "there."), (2, "Bye.")]
    made = (3 * 9600 + 2 * 2400) * 2 // 3  # 24 -> 16 kHz; at most the first 100 ms (its quiet lead) trimmed
    assert made - 1600 <= len(seen["audio"]["t1"]) // 2 <= made
    kinds = [d["t"] for d in seen["stt"]]
    assert "stt.partial" in kinds and kinds.index("stt.trace") < kinds.index("stt.turn_end")
    final = seen["stt"][-1]
    assert final["t"] == "stt.final" and final["text"] == "hello molty." and "final" in final["ms"]
