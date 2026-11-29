"""A stand-in realtime provider: the server side of the realtime WebSocket events the front uses.

For the bridge's tests, the local end-to-end run (tools/sim `molty-sim front`) and `molty-voice run --fake` (the
real Molty, no key): it speaks the same event names and shapes as the real API (molty_voice/realtime.py lists them),
with a plain energy detector as its turn detection, a tone, bursts or macOS speech as its voice, and a script's words
(load_script: each turn the person ends is the script's next one). Never used by `molty-voice run` unless `--fake`,
or `--realtime-url` points at it.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import time
from pathlib import Path

import numpy as np
from websockets.asyncio.server import serve

RATE = 24000
_log = logging.getLogger("molty_voice.fake_realtime")
_log.setLevel(logging.WARNING)  # its handshake log would show the Authorization header it was sent


TALKER = Path(__file__).with_name("talker.yaml")  # the default script: the talker, a hand-off, the agent's answers


def script_turn(t: dict) -> dict:
    """A script's turn (talker.yaml, tools/sim/scenarios/front-*.yaml) as the fake plays it: {heard, said, handoff,
    topic, auto_create_ms?} (its classifier says AGENT: topic for a handoff)."""
    return {"heard": t["heard"], "said": t.get("said") or "Okay!", "handoff": t.get("front") == "handoff", "topic": t.get("topic") or "",
            **({"auto_create_ms": t["auto_create_ms"]} if t.get("auto_create_ms") is not None else {})}


def agent_lines(t: dict) -> list[tuple[float, str]]:
    """A script turn's agent lines: (seconds after its utterance, what the agent says in reply)."""
    a = t.get("agent") or []
    return [(float(x["after_s"]), str(x["say"])) for x in ([a] if isinstance(a, dict) else a)]


def load_script(path: str | Path | None = None) -> tuple[str, list[dict]]:
    """(the agent's name, the turns): each script_turn's, plus `agent` (agent_lines) and `pause_s` (the quiet before the
    person speaks, from the listen's start). Default: TALKER."""
    import yaml  # molty-voice[fake]

    d = yaml.safe_load(Path(path or TALKER).read_text())
    return d.get("agent", "fake agent"), [{**script_turn(t), "agent": agent_lines(t), "pause_s": float(t.get("pause_s", 0.6))} for t in d["turns"]]


SHAPES = ("bridge_pause", "no_comma_pause", "extra_pause", "breath")


def spoken_words(text: str, seed: int = 0, shapes: tuple[str, ...] | None = None) -> tuple[np.ndarray, list[float]]:
    """Speech-like audio for `text` at RATE (each word a voiced burst its syllables long at a pace that varies,
    run together or with a short gap, a pause after punctuation), and each word's true start (seconds): the
    ground truth the word cues are measured against. `shapes`, as the live voice did (None: each by chance):
    bridge_pause (a long pause after a first word ending in punctuation, "Okay:"), no_comma_pause (the first
    comma read straight on), extra_pause (a pause no punctuation marks, mid phrase), breath (a breath before the
    first word)."""
    from .cues import syllables

    rng = np.random.default_rng(seed)
    if shapes is None:
        shapes = tuple(x for x in SHAPES if rng.random() < 0.3)
    words = text.split()
    commas = [i for i, w in enumerate(words[1:-1], 1) if w.endswith(",")]
    plain = [i for i, w in enumerate(words[1:-1], 1) if not re.search(r"[,.;:!?]$", w)]
    glued = commas[0] if commas and "no_comma_pause" in shapes else -1
    extra = int(rng.choice(plain)) if plain and "extra_pause" in shapes else -1
    pace, out, starts = rng.uniform(0.17, 0.26), [np.zeros(int(0.06 * RATE), np.float32)], []
    if "breath" in shapes:
        out.append((0.03 * rng.standard_normal(int(0.2 * RATE)) * np.hanning(int(0.2 * RATE))).astype(np.float32))
        out.append(np.zeros(int(0.25 * RATE), np.float32))
    t = sum(x.size for x in out)
    for i, w in enumerate(words):
        n = int(max(0.1, max(syllables(w), 0.5) * pace * rng.uniform(0.75, 1.3)) * RATE)
        starts.append(t / RATE)
        x = np.arange(n)
        voiced = np.sin(x * 2 * np.pi * rng.uniform(140, 260) / RATE) + 0.3 * rng.standard_normal(n)
        out.append((voiced * np.hanning(n) ** 0.5 * rng.uniform(0.5, 1.0) * 0.3).astype(np.float32))
        if i == 0 and "bridge_pause" in shapes and re.search(r"[,.;:!?]$", w):
            gap = rng.uniform(0.8, 1.1)
        elif re.search(r"[,.;:!?]$", w) and i != glued or i == extra:
            gap = rng.uniform(0.2, 0.36)
        else:
            gap = rng.uniform(0.0, 0.05) if rng.random() < 0.5 else 0.0
        out.append((0.002 * rng.standard_normal(int(gap * RATE))).astype(np.float32))
        t += n + int(gap * RATE)
    return np.concatenate(out), starts


class FakeRealtime:
    def __init__(self, *, first_audio_ms: int = 300, speed: float = 7.0, silence_ms: int = 500, transcript: str | None = None,
                 reply=None, threshold: float = 0.02, final=None, script=None, auto_create_ms: int = 0, recite: bool = True,
                 commit_event_ms: int = 0, ends_together: bool = False, misread=None, transcribe_ms: int = 250, classify=None,
                 decide_ms: int = 120, bursts: bool = False, shapes: tuple[str, ...] | None = None, voice=None, on_words=None,
                 error: str | None = None):
        self.first_audio_ms = first_audio_ms
        self.speed = speed  # audio is generated this many times faster than real time (live: about 7x)
        self.silence_ms = silence_ms
        self.transcript = transcript  # what the "person" said (None: "hello molty")
        # (transcript) -> (words to say, call hand_to_agent?)
        # a question it cannot answer: a holding line echoing the person's words, handed to the agent (brief.BRIEF)
        self.reply = reply or (lambda heard: (f"Ok, let me see... {heard.rstrip('?')}, one sec.", True) if "?" in heard or "what" in heard.lower() else ("Hi there!", False))
        # a scripted conversation: each committed turn takes the next {heard, said, handoff} (then transcript / reply)
        self.script = list(script or [])
        self.turn = 0
        # as a model seen live: an auto response (create_response) comes this late, and turn detection
        # switched off before it (session.update turn_detection null) loses it
        self.auto_create_ms = auto_create_ms
        # as a model seen live: background sent as a system item ("Inner voice context: ...") is said with the next answer
        self.recite = recite
        # the turn detection commits at once, but its `committed` event reaches the client this late (2 ms live:
        # enough for the device's end of the same turn to arrive first). A commit of an empty buffer is an error.
        self.commit_event_ms = commit_event_ms
        # the device's end and the model's own end of one turn together: when turn detection is switched off
        # mid speech, the model has just ended the turn itself (speech_stopped, its commit) before that
        self.ends_together = ends_together
        # a read-aloud request (out of band, its own input): what the model says for the text (live: it changed facts)
        self.misread = misread or (lambda text: text)
        self.transcribe_ms = transcribe_ms
        # the decision request: (what the person said) -> its line ("SELF" / "AGENT: <words>"); it answers this late
        self.classify = classify or (lambda heard: f"AGENT: {' '.join(re.findall(r'my [a-z]+', heard.lower())[:1]) or ''}".strip(": ")
                                     if "?" in heard and not re.search(r"who are you|how are you|what's up|how is it going", heard.lower()) else "SELF")
        self.decide_ms = decide_ms
        self.bursts = bursts  # speak words as speech-like bursts (spoken_words), their true starts logged ("words")
        # (text) -> (audio at RATE, each word's start in seconds) or None: real speech with known word starts (the
        # rig's --voice say: macOS's synthesizer), logged as "words" like the bursts; None: the bursts
        self.voice = voice
        # a provider refusing the key, as live (2026-11-28): this error code on the first frames, then close 3000
        self.error = error
        self.on_words = on_words  # called with each "words" entry (a line's words and their true starts) as it is logged
        self.shapes = shapes  # spoken_words' shapes for every line (None: each by chance)  # the input transcript comes this long after the commit (0.18 to 0.41 s live)
        self.final = final or (lambda words: words)  # the output transcript's done event (a model may restate it)
        self.threshold = threshold
        self.sessions: list[dict] = []
        # what happened when, for a rig's checks: open / close {active} / create {kind, speaking}
        self.log: list[dict] = []
        self.port = 0
        self._server = None
        self._conns: set = set()  # the open sessions (drop() closes them, as a provider that fails)

    async def __aenter__(self):
        self._server = await serve(self.handler, "127.0.0.1", 0, max_size=1 << 24, logger=_log).__aenter__()
        self.port = self._server.sockets[0].getsockname()[1]
        return self

    async def __aexit__(self, *exc):
        await self._server.__aexit__(*exc)

    async def drop(self) -> None:
        """The provider closes every open session (a crash, a restart on its side)."""
        for ws in list(self._conns):
            await ws.close(1011, "provider error")

    @property
    def url(self) -> str:
        return f"ws://127.0.0.1:{self.port}/v1/realtime"

    async def handler(self, ws):
        sess = {"auth": bool(ws.request.headers.get("authorization")), "path": ws.request.path, "updates": [], "items": [], "creates": [],
                "appended": 0, "commits": 0, "clears": 0, "closed": False, "cancels": 0}
        self.sessions.append(sess)
        self._conns.add(ws)
        self.log.append({"t": time.monotonic(), "ev": "open"})
        # vad: the turn detection's settings (None: off, push to talk). Its speech state lives across
        # commits and clears, as a real detector's does: only a new turn_detection resets it.
        st = {"buf": [], "speech": False, "quiet": 0, "audio_ms": 0, "start_ms": 0, "active": None, "n": 0, "create": True, "vad": None,
              "heard": "", "auto": None, "recited": 0, "pending_ms": 0}
        lock = asyncio.Lock()

        async def send(ev):
            async with lock:
                await ws.send(json.dumps(ev))

        if self.error:
            await send({"type": "error", "error": {"type": "invalid_request_error", "code": self.error, "message": "Your API key has been invalidated."}})
            sess["closed"] = True
            return await ws.close(3000, "invalid key")
        await send({"type": "session.created", "session": {"type": "realtime"}})

        def nid(p):
            st["n"] += 1
            return f"{p}_{st['n']}"

        async def commit(by_vad: bool, event_id: str | None = None):
            if not by_vad and st["pending_ms"] < 100:
                sess["empty_commits"] = sess.get("empty_commits", 0) + 1
                await send({"type": "error", "error": {"type": "invalid_request_error", "code": "input_audio_buffer_commit_empty", "event_id": event_id,
                                                       "message": f"buffer too small. Expected at least 100ms of audio, but buffer only has {st['pending_ms']}ms of audio."}})
                return
            item = nid("item")
            if by_vad:
                st["speech"], st["quiet"] = False, 0
            sess["commits"] += 1
            st["buf"], st["pending_ms"] = [], 0
            if by_vad and self.commit_event_ms:
                await asyncio.sleep(self.commit_event_ms / 1000)
            await send({"type": "input_audio_buffer.committed", "item_id": item, "previous_item_id": None})
            turn = self.script[self.turn] if self.turn < len(self.script) else None
            self.turn += 1
            heard = turn["heard"] if turn else self.transcript if self.transcript is not None else "hello molty"
            delay = (turn or {}).get("auto_create_ms", self.auto_create_ms)
            st["heard"] = heard
            if by_vad and st["create"]:  # a client's own commit never makes a response by itself

                async def auto():
                    await asyncio.sleep(delay / 1000)
                    st["auto"] = None
                    await respond(heard, None)
                st["auto"] = asyncio.create_task(auto())

            async def transcribe():
                await asyncio.sleep(self.transcribe_ms / 1000)
                for w in heard.split():
                    await send({"type": "conversation.item.input_audio_transcription.delta", "item_id": item, "content_index": 0, "delta": w + " "})
                await send({"type": "conversation.item.input_audio_transcription.completed", "item_id": item, "content_index": 0, "transcript": heard})
            asyncio.create_task(transcribe())

        async def respond(heard: str, req: dict | None):
            if st["active"] is not None:
                await send({"type": "error", "error": {"type": "invalid_request_error", "code": "conversation_already_has_active_response",
                                                       "message": "Conversation already has an active response in progress"}})
                return
            rid = nid("resp")
            meta = (req or {}).get("metadata") or None
            st["active"] = rid
            await send({"type": "response.created", "response": {"id": rid, "status": "in_progress", "metadata": meta}})
            instr = (req or {}).get("instructions") or ""
            given = [c.get("text", "") for i in (req or {}).get("input") or [] for c in i.get("content") or [] if c.get("type") == "input_text"]
            kind = ("auto" if req is None else "inner" if given else "reply" if not instr
                    else "wait" if "still working" in instr else "plain")
            if (req or {}).get("output_modalities") == ["text"]:
                # the box's decision request: one line of text, no audio (`classify`, or the script's front for the turn)
                now = " ".join(given).rsplit("THE PERSON NOW: ", 1)[-1].strip()
                self.log.append({"t": time.monotonic(), "ev": "create", "kind": "decide", "speaking": st["speech"], "input": " ".join(given)})
                turn = next((t for t in self.script if t["heard"] == now), None)
                out = self.classify(now) if turn is None else ("AGENT: " + (turn.get("topic") or "")).strip(": ") if turn.get("handoff") else "SELF"
                await asyncio.sleep(self.decide_ms / 1000)
                await send({"type": "response.output_text.delta", "response_id": rid, "item_id": nid("out"), "delta": out})
                await send({"type": "response.output_text.done", "response_id": rid, "text": out})
                st["active"] = None
                return await send({"type": "response.done", "response": {"id": rid, "status": "completed", "metadata": meta, "output": [],
                                                                          "usage": {"output_token_details": {"text_tokens": 3}}}})
            self.log.append({"t": time.monotonic(), "ev": "create", "kind": kind, "speaking": st["speech"]})
            m = re.search(r"word for word, and nothing else: (.*)$", instr, re.S)
            tool = False
            if given:
                words = self.misread(" ".join(given).strip())
            elif m:
                words = m.group(1).strip()
            elif "still working on the person's request" in instr:
                words = "Still on it, one moment."
            elif req is not None and sess["items"] and sess["items"][-1].startswith("Inner voice: "):
                words = "Okay, that's a neat vibe, let me translate that briefly."  # what a model did with a bare system message
            else:
                heard = heard or st["heard"]
                turn = next((t for t in self.script if t["heard"] == heard), None)
                words, tool = (turn["said"], bool(turn.get("handoff"))) if turn else self.reply(heard)
            if self.recite and instr and not given:
                pending = [i[len("Inner voice context: "):] for i in sess["items"][st["recited"]:] if isinstance(i, str) and i.startswith("Inner voice context: ")]
                st["recited"] = len(sess["items"])
                words = " ".join(pending + [words]).strip()
            await asyncio.sleep(self.first_audio_ms / 1000)
            n = max(1, len(words.split()))
            sent = 0
            for item, text in [(nid("out"), words)]:
                parts = text.split()
                if (self.bursts or self.voice) and parts:
                    got = await asyncio.to_thread(self.voice, text) if self.voice else None
                    audio, at = got if got is not None else spoken_words(text, len(self.log), self.shapes)
                    self.log.append({"t": time.monotonic(), "ev": "words", "rid": rid, "words": parts, "starts": at, "total_s": audio.size / RATE})
                    if self.on_words:
                        self.on_words(self.log[-1])
                    at = [int(x * RATE) for x in at]
                else:  # a 220 Hz tone, 300 ms a word
                    at = [i * int(RATE * 0.3) for i in range(len(parts))]
                    audio = np.sin(np.arange(int(RATE * 0.3 * len(parts))) * 2 * np.pi * 220 / RATE).astype(np.float32) * 0.18
                total = audio.size
                said = 0
                for k in range(0, total, RATE // 10):
                    if st["active"] != rid:
                        break
                    # the words' text runs a little ahead of their audio (two words), as a model's text does
                    while said < len(parts) and (said < 2 or at[said - 2] <= k):
                        await send({"type": "response.output_audio_transcript.delta", "response_id": rid, "item_id": item, "delta": parts[said] + " "})
                        said += 1
                    pcm = (audio[k:k + RATE // 10] * 32767).astype("<i2").tobytes()
                    await send({"type": "response.output_audio.delta", "response_id": rid, "item_id": item, "delta": base64.b64encode(pcm).decode()})
                    sent += len(pcm) // 2
                    await asyncio.sleep(0.1 / self.speed)
                if st["active"] != rid:
                    break
                await send({"type": "response.output_audio_transcript.done", "response_id": rid, "item_id": item, "transcript": self.final(text)})
            cancelled = st["active"] != rid
            st["active"] = None
            out = [{"type": "function_call", "name": tool if isinstance(tool, str) else "hand_to_agent", "call_id": "call_1", "arguments": "{}"}] if tool else []
            await send({"type": "response.done", "response": {"id": rid, "status": "cancelled" if cancelled else "completed", "metadata": meta, "output": out,
                                                              "usage": {"input_token_details": {"audio_tokens": st["audio_ms"] // 100, "text_tokens": 300, "cached_tokens_details": {"audio_tokens": 0}},
                                                                        "output_token_details": {"audio_tokens": sent * 20 // RATE, "text_tokens": n}}}})

        try:
            async for raw in ws:
                ev = json.loads(raw)
                t = ev.get("type")
                if t == "session.update":
                    sess["updates"].append(ev["session"])
                    inp = (ev["session"].get("audio") or {}).get("input") or {}
                    if "turn_detection" in inp:
                        td = inp["turn_detection"]
                        was_speaking = st["vad"] is not None and st["speech"]
                        st["vad"], st["speech"], st["quiet"] = td, False, 0
                        st["create"] = bool(td.get("create_response", True)) if isinstance(td, dict) else False
                        if td is None and self.ends_together and was_speaking:
                            await send({"type": "input_audio_buffer.speech_stopped", "audio_end_ms": st["audio_ms"], "item_id": "pending"})
                            st["pending_ms"] = 0
                            asyncio.create_task(commit(True))
                        if td is None and st["auto"] is not None:  # turned off before its auto response: lost
                            st["auto"].cancel()
                            st["auto"] = None
                    await send({"type": "session.updated", "session": ev["session"]})
                elif t == "input_audio_buffer.append":
                    pcm = np.frombuffer(base64.b64decode(ev["audio"]), dtype="<i2").astype(np.float32) / 32768
                    sess["appended"] += len(pcm)
                    for i in range(0, len(pcm), RATE // 50):  # 20 ms steps
                        w = pcm[i : i + RATE // 50]
                        st["audio_ms"] += 20
                        st["pending_ms"] += 20
                        if st["vad"] is None:
                            continue
                        loud = float(np.sqrt(np.mean(w * w))) > self.threshold if w.size else False
                        if loud and not st["speech"]:
                            st["speech"], st["quiet"] = True, 0
                            await send({"type": "input_audio_buffer.speech_started", "audio_start_ms": st["audio_ms"], "item_id": "pending"})
                        elif st["speech"]:
                            st["quiet"] = 0 if loud else st["quiet"] + 20
                            if st["quiet"] >= self.silence_ms:
                                await send({"type": "input_audio_buffer.speech_stopped", "audio_end_ms": st["audio_ms"], "item_id": "pending"})
                                st["pending_ms"], st["speech"], st["quiet"] = 0, False, 0  # committed now, server side; its event may come later
                                asyncio.create_task(commit(True))
                elif t == "input_audio_buffer.commit":
                    await commit(False, ev.get("event_id"))
                elif t == "input_audio_buffer.clear":
                    sess["clears"] += 1
                    st["buf"], st["pending_ms"] = [], 0
                elif t == "conversation.item.create":
                    item = ev.get("item") or {}
                    if item.get("type") == "message":
                        sess["items"].append(item["content"][0]["text"])
                    else:
                        sess["items"].append(item.get("type"))
                elif t == "response.create":
                    sess["creates"].append(ev.get("response") or {})
                    asyncio.create_task(respond("", ev.get("response") or {}))
                elif t == "conversation.item.delete":
                    sess.setdefault("deleted", []).append(ev.get("item_id"))
                elif t == "response.cancel":
                    sess["cancels"] += 1
                    if st["active"] is None:  # as the real one: a cancel with nothing in flight is an error event
                        await send({"type": "error", "error": {"type": "invalid_request_error", "code": "response_cancel_not_active",
                                                               "message": "Cancellation failed: no active response found"}})
                    st["active"] = None
        finally:
            self._conns.discard(ws)
            sess["closed"] = True
            self.log.append({"t": time.monotonic(), "ev": "close", "active": st["active"] is not None})
