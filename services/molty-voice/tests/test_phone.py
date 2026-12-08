import asyncio
import json
import time
from contextlib import asynccontextmanager

import numpy as np
import pytest

from molty_voice import phone
from molty_voice.config import Config


@pytest.mark.parametrize(("en", "es", "previous", "expected"), [
    ("THEY MOTHER I'LL COLLECT", "¿Viene demorado el colectivo?", "en", ("¿Viene demorado el colectivo?", "es")),
    ("THE WEATHER LOOKS GOOD", "The weather looks", "es", ("THE WEATHER LOOKS GOOD", "en")),
    ("", "Hello", "es", ("Hello", "en")),
    ("", "Hola", "en", ("Hola", "es")),
    ("O K", "Okay", "es", ("Okay", "es")),
    ("DOLL", "Dale", "en", ("Dale", "en")),
    ("", "", "es", ("", "es")),
    ("OK I CAN TAKE A LOOK", "Okay", "es", ("OK I CAN TAKE A LOOK", "en")),
])
def test_select_transcript(en, es, previous, expected):
    assert phone.select_transcript(en, es, previous) == expected


def test_phone_stream_and_voice(monkeypatch):
    utterances = iter([
        ("SAID SAINTOI", "¿Qué estás haciendo?"),
        ("O K", "Okay"),
        ("WHAT ARE YOU UP TO", "What are you up"),
        ("DOLL", "Dale"),
    ])
    requests = []
    synthesis = []

    def complete(text, lang, *, prefill=False, timings=None):
        requests.append((text, lang, prefill))
        return "Okay"

    monkeypatch.setattr(phone, "complete", complete)

    def send_transcripts(writer, texts):
        for text in texts:
            writer.write(phone.framed(json.dumps({"text": text}).encode()))

    async def serve(reader, writer):
        try:
            command = await reader.readexactly(1)
            if command == b"L":
                hypotheses = next(utterances)
                while await phone.receive(reader):
                    send_transcripts(writer, hypotheses)
                    await writer.drain()
                send_transcripts(writer, hypotheses)
            elif command in (b"R", b"Q"):
                assert await phone.receive(reader) == bytes(19200)
                refined = "What are you up to?" if command == b"R" else "¿Qué estás mirando?"
                writer.write(phone.framed(refined.encode()))
            else:
                synthesis.append((command, (await phone.receive(reader)).decode()))
                writer.write(phone.framed(phone.HEADER.pack(24000)))
                writer.write(phone.framed(np.ones(240, dtype="<f4").tobytes()))
                writer.write(phone.framed(b""))
            await writer.drain()
        except asyncio.IncompleteReadError:
            # A successful final pass closes its streaming recognizer without flushing it.
            pass
        finally:
            writer.close()
            await writer.wait_closed()

    async def run():
        server = await asyncio.start_server(serve, phone.HOST, 0)
        async with server:
            monkeypatch.setattr(phone, "SPEECH_PORT", server.sockets[0].getsockname()[1])
            cfg = phone.adapt(Config(engine="phone"))
            assert cfg.voices == ["alba", "daniela"]
            engine = phone.Phone(cfg)
            engine.final_commands = {"en": b"R", "es": b"Q"}
            events = []

            async def partial(text):
                events.append(text)

            async def turn_end():
                events.append("end")

            async def audio(samples):
                assert samples.shape == (240,)

            cases = [
                ("¿Qué estás haciendo?", "¿Qué estás mirando?", "es", "El registro quedó guardado.", b"S"),
                ("Okay", "Okay", "es", "I am still listening.", b"E"),
                ("WHAT ARE YOU UP TO", "What are you up to?", "en", "Dale", b"E"),
                ("Dale", "Dale", "en", "Te escucho.", b"S"),
            ]
            for heard, transcript, lang, spoken, command in cases:
                events.clear()
                listen = engine.listen(on_word=partial, on_turn_end=turn_end)
                try:
                    await listen.open()
                    await listen.feed(bytes(9600))
                    await listen.feed(bytes(9600))
                    assert await listen.finish() == transcript
                finally:
                    await listen.close()
                assert events == [heard, "end"]
                assert engine.lang == lang
                assert (await engine.opener(transcript))["text"] == "Okay"
                assert requests[-2:] == [(heard, lang, True), (transcript, lang, False)]
                expected = phone.speech_chunks(spoken) if command == b"S" else (spoken,)
                assert await engine.synthesize(spoken, cfg.default_voice, audio) == 240 * len(expected)
                assert synthesis[-len(expected):] == [(command, part) for part in expected]

    asyncio.run(run())


@pytest.mark.parametrize(("line", "chunks"), [
    ("Dale, mirá.", ("Dale, mirá.",)),
    ("All systems ready.", ("All systems", "ready.")),
    ("One check remains, then we ship.", ("One check remains,", "then we ship.")),
    ("El registro quedó guardado.", ("El registro", "quedó guardado.")),
])
def test_speech_chunks(line, chunks):
    assert phone.speech_chunks(line) == chunks


def test_talker_prefill_matches_generation_prefix(monkeypatch):
    payloads = []

    def request(path, data):
        assert path == "/completion"
        payloads.append(data)
        return {"content": "0"}

    monkeypatch.setattr(phone, "request", request)
    phone.complete("hola", "es", prefill=True)
    assert phone.complete("hola, buen día", "es") == "Te escucho."
    warm, reply = payloads
    assert reply["prompt"].startswith(warm["prompt"])
    assert warm["n_predict"] == 0
    assert warm["cache_prompt"] and reply["cache_prompt"]
    assert reply["n_predict"] == 1
    assert reply["grammar"] == 'root ::= "0" | "1" | "2"'


@pytest.mark.parametrize(("protocol", "final_commands"), [
    (b"phone-2", {}),
    (b"phone-3", {"en": b"R"}),
    (b"phone-4", {"en": b"R", "es": b"Q"}),
    (b"phone-5", {"en": b"Q", "es": b"Q"}),
])
def test_phone_selects_spanish_voice_and_warms_each_holding_line_once(monkeypatch, protocol, final_commands):
    selected = []
    rendered = []

    @asynccontextmanager
    async def connected(command):
        if command.startswith(b"V"):
            selected.append(command[1:])
        reader = asyncio.StreamReader()
        reader.feed_data(phone.framed(protocol if command == b"H" else b"ready"))
        reader.feed_eof()
        yield reader, None

    monkeypatch.setattr(phone, "speech", connected)
    monkeypatch.setattr(phone, "request", lambda path: {"status": "ok"})
    cfg = phone.adapt(Config(engine="phone", phone_spanish_voice="alternate"))
    assert cfg.voices == ["alba", "alternate"]
    engine = phone.Phone(cfg)

    async def render(text, lang, on_audio):
        rendered.append((lang, text))
        await on_audio(np.ones(240, dtype=np.float32))
        return 240

    async def run():
        monkeypatch.setattr(engine, "_synthesize", render)
        await engine.warm()
        await engine.warm()
        assert engine.final_commands == final_commands
        assert selected == [phone.framed(b"alternate")] * 2
        assert rendered == [(lang, line) for lang, lines in phone.HOLDING_LINES.items() for line in lines]
        original = list(rendered)

        async def receive(samples):
            assert samples.size == 240

        assert engine.lang == "en"
        assert await engine.synthesize("A ver.", "alba", receive) == 240
        assert rendered == original

    asyncio.run(run())


def test_phone_stream_recovers_after_a_pause_in_a_held_turn(monkeypatch):
    engine = phone.Phone(phone.adapt(Config(engine="phone")))
    engine.final_commands = {"en": b"R"}
    heard = iter(["Let me think", "Let me think", "Let me think about tomorrow"])
    sent = []

    async def turn_end():
        pass

    listen = engine.listen(on_turn_end=turn_end)

    async def exchange(pcm):
        sent.append(pcm)
        return next(heard), "en"

    async def prefill(text, lang):
        pass

    monkeypatch.setattr(listen, "_exchange", exchange)
    monkeypatch.setattr(engine, "prefill", prefill)

    async def run():
        voiced = (np.ones(4800, dtype="<i2") * 3000).tobytes()
        quiet = bytes(9600)
        await listen.feed(voiced)
        await listen.feed(quiet)
        assert listen.rule.fired
        assert sent == [voiced]
        await listen.feed(voiced)
        assert sent == [voiced, quiet, voiced]
        assert listen.text == "Let me think about tomorrow"
        await listen.close()

    asyncio.run(run())


def test_slow_phone_talker_uses_a_cached_line(monkeypatch):
    def slow(*args, **kw):
        time.sleep(0.1)
        return "Too late."

    monkeypatch.setattr(phone, "complete", slow)
    monkeypatch.setattr(phone, "TALKER_DEADLINE", 0.01)
    timings = {}
    assert asyncio.run(phone.holding_reply("Hola, ¿cómo andás?", "es", timings)) == ("Un momento.", False)
    assert timings["first_clause_ms"] >= 10
    assert "first_token_ms" not in timings


def test_phone_final_transcript_does_not_wait_for_speculative_prefill(monkeypatch):
    async def run():
        listen = phone.Phone(phone.adapt(Config(engine="phone"))).listen()

        async def exchange(pcm):
            assert pcm == b""
            return "¿Qué estás haciendo?", "es"

        monkeypatch.setattr(listen, "_exchange", exchange)
        listen.prefill = asyncio.create_task(asyncio.Event().wait())
        try:
            assert await asyncio.wait_for(listen.finish(), 0.1) == "¿Qué estás haciendo?"
            assert not listen.prefill.done()
        finally:
            await listen.close()

    asyncio.run(run())


@pytest.mark.parametrize("final", ["Dale, mirá el PR del repo.", ""])
@pytest.mark.parametrize("partial", ["", "Fine, let's go"])
def test_phone_refines_when_spanish_is_clear_only_at_stream_end(monkeypatch, final, partial):
    async def run():
        engine = phone.Phone(phone.adapt(Config(engine="phone")))
        engine.final_commands = {"en": b"R", "es": b"Q"}
        listen = engine.listen()
        listen.text = partial
        listen.pcm.extend(bytes(9600))
        audio = bytes(listen.pcm)
        requests = []

        async def exchange(pcm):
            assert pcm == b""
            return "Tal es mira el perdedor", "es"

        @asynccontextmanager
        async def connected(command):
            assert command[1:] == phone.framed(audio)
            requests.append(command[:1])
            reader = asyncio.StreamReader()
            reader.feed_data(phone.framed(final.encode() if command[:1] == b"Q" else b""))
            yield reader, None

        monkeypatch.setattr(listen, "_exchange", exchange)
        monkeypatch.setattr(phone, "speech", connected)
        assert await listen.finish() == (final or "Tal es mira el perdedor")
        assert engine.lang == "es"
        assert requests == ([b"R", b"Q"] if partial else [b"Q"])

    asyncio.run(run())


def test_masked_phone_talker_keeps_quiet_and_recalls_brief(monkeypatch):
    cfg = Config(engine="phone", phone_mask_holds=True)
    engine = phone.Phone(cfg)
    monkeypatch.setattr(phone, "contextual_hold", lambda *_: "<quiet>")
    assert asyncio.run(engine.opener("Well, I was just..."))["text"] == ""
    monkeypatch.setattr(phone, "contextual_hold", lambda *_: "<recall>repo</recall>")
    brief = "MAY SAY: The repo was Cedar.\nNEVER: Other project names.\n"
    result = asyncio.run(engine.opener("What was the repo?", brief=brief))
    assert result["move"] == "<recall>repo</recall>"
    assert result["text"] == "The repo was Cedar"
