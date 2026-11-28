"""`run --record` / replay.py, and `run --fake` (the fake provider and the script's agent on the real Molty)."""

import asyncio
import json
import os
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import pytest
from test_realtime import KEY, TOKEN, DEVICE, Relay, silence, speech
from websockets.asyncio.server import serve

from molty_voice import cli, fake_agent
from molty_voice.bridge import Bridge
from molty_voice.config import Config, save
from molty_voice.fake_realtime import FakeRealtime, load_script
from molty_voice.replay import ReplayRealtime

LAUNCHER = Path(__file__).resolve().parents[1] / "examples" / "molty-fast"


async def converse(provider, scenario, **cfg_extra):
    relay = Relay()
    async with serve(relay.handler, "127.0.0.1", 0) as rs:
        cfg = Config(relay=f"http://127.0.0.1:{rs.sockets[0].getsockname()[1]}", device_id=DEVICE, token=TOKEN, name="laptop", engine="realtime",
                     realtime_key=KEY, realtime_url=provider.url, realtime_opener=False, realtime_speculate=False, realtime_clips=False,
                     realtime_align="energy", **cfg_extra)
        bridge = Bridge(cfg)
        task = asyncio.create_task(bridge.serve_once())
        await asyncio.wait_for(bridge.connected.wait(), 5)
        try:
            await scenario(relay)
        finally:
            await relay.ws.close()
            await asyncio.wait_for(task, 5)
    return relay


async def a_turn_and_an_answer(relay):
    """The person asks (a hand-off), then the agent's answer to that turn: the holding line, then the answer read aloud."""
    await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
    await relay.mic("s1", speech(600) + silence(800))
    await relay.until(lambda: relay.of("tts.end", wait=True))
    await relay.send({"t": "tts", "id": "a1", "text": "You have the standup at ten.", "front": "inner", "turn": "s1"})
    await relay.until(lambda: relay.of("tts.end", id="a1"), 10)


def said(relay) -> list[str]:
    return [m["text"] for m in relay.msgs if m["t"] == "tts.text" and m.get("final")]


def test_a_recorded_session_replays_to_the_same_conversation_and_never_holds_the_key(tmp_path):
    rec = tmp_path / "rec"

    async def go():
        async with FakeRealtime(transcript="what is on my calendar today?") as fake:
            first = await converse(fake, a_turn_and_an_answer, realtime_record=str(rec))
        sessions = sorted(rec.glob("session-*.jsonl"))
        async with ReplayRealtime(sessions) as rp:
            again = await converse(rp, a_turn_and_an_answer)
        return first, again, rp, sessions

    first, again, rp, sessions = asyncio.run(go())
    assert len(sessions) == 1
    text = sessions[0].read_text()
    assert KEY not in text
    lines = [json.loads(x) for x in text.splitlines()]
    assert "meta" in lines[0]
    appends = [r["ev"] for r in lines[1:] if r["ev"]["type"] == "input_audio_buffer.append"]
    assert appends and all(set(e) == {"type", "samples"} and e["samples"] > 0 for e in appends)  # chunk boundaries, never the mic audio
    assert any(r["dir"] == "in" and r["ev"]["type"] == "response.output_audio.delta" for r in lines[1:])
    assert said(first) and said(again) == said(first)  # the holding line, then the agent's answer, word for word
    assert [len(v) for v in again.audio.values()] == [len(v) for v in first.audio.values()]  # the same sound, line by line
    assert (rp.sessions, rp.misses, rp.unplayed) == (1, [], [])


def test_a_request_the_recording_never_answered_fails_at_once_and_is_counted(tmp_path, caplog):
    rec = tmp_path / "rec"

    async def one(relay):
        await relay.send({"t": "tts", "id": "t1", "text": "Hello there.", "front": "plain"})
        await relay.until(lambda: relay.of("tts.end", id="t1"))

    async def two(relay):
        await one(relay)
        await relay.send({"t": "tts", "id": "t2", "text": "And again.", "front": "plain"})
        await relay.until(lambda: relay.of("tts.end", id="t2"))

    async def go():
        async with FakeRealtime() as fake:
            await converse(fake, one, realtime_record=str(rec))
        async with ReplayRealtime(sorted(rec.glob("session-*.jsonl"))) as rp:
            relay = await converse(rp, two)
        return relay, rp

    relay, rp = asyncio.run(go())
    assert not relay.of("tts.end", id="t1")[0].get("error")
    assert relay.of("tts.end", id="t2")[0].get("error")  # failed, never hung
    assert len(rp.misses) == 1 and "response.create" in rp.misses[0]
    assert "reader failed" not in caplog.text  # a response with no audio at all ends its line, never the session


def test_the_default_script_is_the_talker():
    name, turns = load_script()
    assert name == "Dude" and len(turns) == 8
    assert [t["handoff"] for t in turns].count(True) == 3
    assert turns[5]["heard"] == "what is on my calendar today?" and turns[5]["agent"][0][1].startswith("You have the team standup")


def test_run_fake_needs_no_key_and_keeps_its_files_apart(tmp_path, monkeypatch):
    path = tmp_path / "config.json"
    save(Config(relay="http://r", device_id=DEVICE, token=TOKEN), path)
    before = path.read_text()
    for k in ("MOLTY_REALTIME_KEY", "OPENAI_API_KEY"):
        monkeypatch.delenv(k, raising=False)
    seen = []

    class FakeBridge:
        def __init__(self, cfg, usage_path=None, **_kw):
            seen.append((cfg, usage_path))

        async def run_forever(self):
            return None

    monkeypatch.setattr(cli, "Bridge", FakeBridge)
    assert cli.main(["--config", str(path), "run", "--engine", "realtime"]) == 2  # the real provider still needs the key
    assert cli.main(["--config", str(path), "run", "--engine", "realtime", "--fake", "--fake-voice", "bursts"]) == 0
    cfg, usage = seen[-1]
    assert cfg.realtime_url.startswith("ws://127.0.0.1:") and cfg.engine == "realtime"
    assert usage == tmp_path / "fake" / "realtime-usage.json"  # the opener, clips and minutes of the real voice untouched
    assert path.read_text() == before and not (tmp_path / fake_agent.TOKEN_FILE).exists()


def test_the_fake_agent_answers_a_scripted_utterance_in_reply_to_its_turn():
    calls, events = [], [[{"id": "e1", "type": "utterance", "data": {"turn_id": "turn-1", "text": "what is on my calendar today?"}}]]

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, out):
            data = json.dumps(out).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self._send({"ok": True, "events": events.pop(0) if events else []})

        def do_POST(self):
            calls.append((self.path, self.headers["authorization"], json.loads(self.rfile.read(int(self.headers["content-length"])))))
            self._send({"ok": True, "result": {"job": "j1", "status": "running"}})

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    turns = [{"heard": "what is on my calendar today?", "agent": [(0.0, "Standup at ten.")]}, {"heard": "hmm.", "agent": [(0.0, "Mrrp.")]}]

    async def go():
        task = asyncio.create_task(fake_agent.FakeAgent(f"http://127.0.0.1:{srv.server_port}", DEVICE, "agent-token", turns).run())
        for _ in range(100):
            if calls:
                break
            await asyncio.sleep(0.05)
        task.cancel()

    try:
        asyncio.run(go())
    finally:
        srv.shutdown()
    assert calls == [(f"/v1/devices/{DEVICE}/talk", "Bearer agent-token", {"say": "Standup at ten.", "listen": True, "in_reply_to": "turn-1"})]


@pytest.mark.skipif(shutil.which("zsh") is None, reason="the launcher is a zsh script")
def test_the_launcher_skips_the_keychain_for_fake(tmp_path):
    shim = tmp_path / "bin"
    shim.mkdir()
    (shim / "molty-voice").write_text(f'#!/bin/sh\necho "$@" > {tmp_path}/args\n')
    (shim / "security").write_text(f"#!/bin/sh\ntouch {tmp_path}/keychain\nexit 1\n")
    for f in shim.iterdir():
        f.chmod(0o755)
    env = {**os.environ, "PATH": f"{shim}:/usr/bin:/bin"}
    r = subprocess.run(["zsh", str(LAUNCHER), "--fake", "--script", "x.yaml"], env=env, capture_output=True, text=True, timeout=10)
    assert r.returncode == 0, r.stdout + r.stderr
    assert (tmp_path / "args").read_text().split() == ["run", "--engine", "realtime", "--fake", "--script", "x.yaml"]
    assert not (tmp_path / "keychain").exists()
    r = subprocess.run(["zsh", str(LAUNCHER)], env=env, capture_output=True, text=True, timeout=10)
    assert r.returncode == 1 and (tmp_path / "keychain").exists()  # without --fake: the key, or no start
    (shim / "security").write_text("#!/bin/sh\necho sk-test-key\n")  # a saved key: --check-key checks it, nothing runs
    r = subprocess.run(["zsh", str(LAUNCHER), "--check-key"], env=env, capture_output=True, text=True, timeout=10)
    assert r.returncode == 0 and (tmp_path / "args").read_text().split() == ["check-key"] and "sk-test-key" not in r.stdout + r.stderr


def pair_relay(answers):
    """A relay's /v1/pair: each POST takes the next (delay_s, http code, body), the last one again once all are used."""
    import time

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers["content-length"]))
            delay, code, out = answers.pop(0) if len(answers) > 1 else answers[0]
            time.sleep(delay)
            data = json.dumps(out).encode()
            try:
                self.send_response(code)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except OSError:
                pass  # the client gave up on this one

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


PENDING = {"ok": True, "status": "pending", "pair_id": "p_" + "a" * 22, "code": "4821", "expires_in_s": 120}


def test_a_resume_poll_slower_than_its_read_timeout_is_polled_again_within_the_tap_window(monkeypatch):
    monkeypatch.setattr(cli, "PAIR_READ_S", 0.3)
    srv = pair_relay([(0, 202, PENDING), (1.0, 202, PENDING), (0, 200, {"ok": True, "agent_token": "tok-1"})])
    try:
        assert cli.pair_token(f"http://127.0.0.1:{srv.server_port}", DEVICE, "K7M2W9C4", "fake agent") == "tok-1"
    finally:
        srv.shutdown()


def test_a_missed_tap_never_stops_the_fake_box(tmp_path, monkeypatch, caplog):
    srv = pair_relay([(0, 202, PENDING), (0, 408, {"ok": False, "error": "timeout"})])
    path = tmp_path / "config.json"
    save(Config(relay=f"http://127.0.0.1:{srv.server_port}", device_id=DEVICE, token=TOKEN), path)
    ran = []

    class FakeBridge:
        def __init__(self, cfg, **_kw):
            ran.append(cfg)

        async def run_forever(self):
            return None

    monkeypatch.setattr(cli, "Bridge", FakeBridge)
    try:
        rc = cli.main(["--config", str(path), "run", "--fake", "--fake-voice", "bursts", "--fake-agent-code", "K7M2W9C4"])
    finally:
        srv.shutdown()
    assert rc == 0 and ran  # the box ran, its mic path with it
    assert "fake agent: not paired (pairing failed: timeout)" in caplog.text
    assert not (tmp_path / fake_agent.TOKEN_FILE).exists()


def test_the_fake_agent_can_be_an_agent_paired_before_never_a_tap(tmp_path, capsys):
    d = tmp_path / "molty"
    d.mkdir()
    (d / "token").write_text("agent-secret-token-1234\n")
    (d / "env").write_text(f"MOLTY_DEVICE={DEVICE}\n")
    assert fake_agent.token(tmp_path, "https://r.example", DEVICE, None, str(d)) == "agent-secret-token-1234"
    (d / "env").write_text(f'export MOLTY_DEVICE="{DEVICE}"\nMOLTY_RELAY=https://r.example/\n')
    assert fake_agent.token(tmp_path, "https://r.example", DEVICE, None, str(d)) == "agent-secret-token-1234"
    for env in ("MOLTY_DEVICE=molty-otherdevice\n", f"MOLTY_DEVICE={DEVICE}\nMOLTY_RELAY=https://elsewhere.example\n"):
        (d / "env").write_text(env)
        with pytest.raises(cli.PairError):
            fake_agent.token(tmp_path, "https://r.example", DEVICE, None, str(d))
    assert not (tmp_path / fake_agent.TOKEN_FILE).exists()  # nothing copied


def test_a_drive_without_an_agent_stops_at_once_and_never_shows_the_token(tmp_path, monkeypatch, capsys):
    d = tmp_path / "molty"
    d.mkdir()
    (d / "token").write_text("agent-secret-token-1234\n")
    (d / "env").write_text("MOLTY_DEVICE=molty-otherdevice\n")
    path = tmp_path / "config.json"
    save(Config(relay="http://r", device_id=DEVICE, token=TOKEN), path)
    rc = cli.main(["--config", str(path), "run", "--fake", "--drive", "--fake-voice", "bursts", "--fake-agent-dir", str(d)])
    out = capsys.readouterr()
    assert rc == 3 and "--fake-agent-dir" in out.err
    assert "agent-secret-token-1234" not in out.out + out.err + (tmp_path / cli.LOG_NAME).read_text()


def test_a_progress_line_never_answers_the_turn_the_front_waits_for_and_a_repeat_is_context():
    async def flood(relay):
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
        await relay.mic("s1", speech(600) + silence(800))
        await relay.until(lambda: relay.of("tts.end", wait=True))
        await relay.send({"t": "tts", "id": "p1", "text": "Checking your calendar.", "front": "inner", "turn": "s1"})  # a [working] line
        await relay.until(lambda: relay.of("tts.end", id="p1"))
        await relay.send({"t": "tts", "id": "a1", "text": "You have the standup at ten.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="a1"), 10)
        await relay.send({"t": "front.end", "reason": "stop_phrase"})
        await asyncio.sleep(0.2)
        await relay.send({"t": "tts", "id": "a2", "text": "You have the standup at ten!", "front": "inner"})  # speaking up, the same
        await relay.until(lambda: relay.of("tts.end", id="a2"))

    async def go():
        async with FakeRealtime(transcript="what is on my calendar today?") as fake:
            return await converse(fake, flood)

    relay = asyncio.run(go())
    assert relay.of("tts.end", id="p1")[0].get("absorbed") is True  # progress: context, the front still waits
    assert not relay.of("tts.end", id="a1")[0].get("absorbed")  # the answer it waited for: voiced
    assert "standup at ten" in " ".join(said(relay))
    assert relay.of("tts.end", id="a2")[0].get("absorbed") is True  # the same answer again: never said twice


def test_progress_lines_are_told_from_answers():
    from molty_voice.brief import is_progress, same_line

    for t in ("Checking your calendar.", "Let me check my memory.", "Searching for that.", "One moment, looking it up."):
        assert is_progress(t), t
    for t in ("You have the team standup at ten and the dentist at three.", "Your calendar is not connected, so I cannot see it.",
              "Let me see: you have two meetings.", "One sec, it is at 3.", "Bye!"):
        assert not is_progress(t), t
    assert same_line("Bye!", "bye") and same_line("You have the standup at ten.", "You have the standup at ten!")
    assert not same_line("You have the standup at ten.", "The dentist moved to four.")


def test_after_a_front_line_that_answered_nothing_the_agents_answer_is_voiced_once():
    async def again_then_answer(relay):
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
        await relay.mic("s1", speech(600) + silence(800))
        await relay.until(lambda: relay.of("tts.end", id=(relay.of("front.reply") or [{}])[0].get("id")))
        assert "say that again" in " ".join(said(relay)).lower()  # the front heard no words
        await relay.send({"t": "tts", "id": "p1", "text": "Checking the open roles.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="p1"))
        await relay.send({"t": "tts", "id": "a1", "text": "Two roles are open at Fleet, one at Prime Intellect.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="a1"), 10)
        await relay.send({"t": "tts", "id": "a2", "text": "Fleet has two open roles and Prime Intellect one.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="a2"))

    async def go():
        async with FakeRealtime(transcript="") as fake:
            return await converse(fake, again_then_answer)

    relay = asyncio.run(go())
    assert relay.of("tts.end", id="p1")[0].get("absorbed") is True  # progress is never the answer
    assert not relay.of("tts.end", id="a1")[0].get("absorbed")  # the answer after "say that again": voiced
    assert relay.of("tts.end", id="a2")[0].get("absorbed") is True  # and only once


def test_a_working_line_never_answers_even_with_names_in_it():
    async def flood(relay):
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
        await relay.mic("s1", speech(600) + silence(800))
        await relay.until(lambda: relay.of("tts.end", wait=True))
        await relay.send({"t": "tts", "id": "w1", "text": "Got it: Checking open roles at Black Forest Labs, Prime Intellect, Fleet and the others.",
                          "front": "inner", "turn": "s1", "working": True})
        await relay.until(lambda: relay.of("tts.end", id="w1"))
        await relay.send({"t": "tts", "id": "a1", "text": "Fleet has two open roles.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="a1"), 10)

    async def go():
        async with FakeRealtime(transcript="which positions are open at Fleet?") as fake:
            return await converse(fake, flood)

    relay = asyncio.run(go())
    assert relay.of("tts.end", id="w1")[0].get("absorbed") is True
    assert not relay.of("tts.end", id="a1")[0].get("absorbed") and "Fleet has two open roles" in " ".join(said(relay))


def test_a_reply_that_begins_with_its_own_mm_after_the_opener_loses_it_sound_and_word():
    from molty_voice.config import Config
    from molty_voice.realtime import RealtimeFront, _Speech

    class Ctc:
        def prefix(self, x, words):
            return [0, 8000] + [None] * (len(words) - 2)  # "okay," starts 0.5 s into the reply's audio

    async def go():
        f = RealtimeFront(Config(realtime_key=KEY, realtime_align="energy"), lambda m: asyncio.sleep(0), lambda b: asyncio.sleep(0))
        f.ctc = Ctc()
        s = _Speech(sid="f1", kind="reply", talk=True, said="Mm, Mm, okay, I hear you", opener_end=1.0, prevet=[np.ones(16000, np.float32)])
        ok = await f._drop_interjection(s, False)
        plain = _Speech(sid="f2", kind="reply", talk=True, said="Mm, okay, I hear you", opener_end=1.0, prevet=[np.ones(16000, np.float32)])
        return ok, s, await f._drop_interjection(plain, False), plain

    ok, s, ok2, plain = asyncio.run(go())
    assert ok and s.said.startswith("Mm, okay, I hear you") and s.prevet[0].size == 8000 and s.dropped_word == "Mm,"
    assert ok2 and plain.said == "Mm, okay, I hear you" and plain.prevet[0].size == 16000  # no interjection of its own: untouched


def test_the_holding_line_is_plain_english_from_the_topics_head():
    from molty_voice import brief

    heard = "Man the positions about BlackForest, PrimeIntelX, Hemile, FleetAI, Hued."
    how, topic = brief.decision("AGENT: job positions (BlackForest, PrimeIntelX, Hemile, FleetAI, Hued)", heard)
    assert (how, topic) == ("agent", "the job positions")
    assert brief.holding_line(heard, 2, topic) == "Checking the job positions."
    assert brief.holding_line(heard, 2, None) == "Checking the positions."  # never "Checking the positions about."
    assert brief.decision("AGENT: Elon Musk", "what is up?") == ("agent", "")  # nothing the person said: a neutral line
    assert brief.holding_line("what is up?", 2, None) == "Let me check on that."


def test_only_a_substantive_agent_line_answers_a_turn_the_front_did_not():
    from molty_voice.brief import no_answer, substantive

    for t in ("Two roles are open at Fleet and one at Prime Intellect.", "You have the standup at ten.",
              "Your calendar is not connected, so I cannot see it. No invites for today in your email though."):
        assert substantive(t), t
    for t in ("Mrrp, I am listening.", "Bye Juan, purr.", "Not much, just lounging on your desk like a proper cat.", "Okay."):
        assert not substantive(t), t
    assert no_answer("Sorry, say that again?") and no_answer("Mm-hm?") and no_answer("Mm, okay, I hear you. I can't see other chats, just mine.")
    assert not no_answer("Hey Juan! All good on the desk.") and not no_answer("Yep, it's Dude.")
