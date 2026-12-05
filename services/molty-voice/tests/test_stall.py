"""Tests for the staged wait (molty_voice/stall.py) and talker gestures (tts.marks)."""

from __future__ import annotations

import asyncio
import json

from molty_voice import prefill, stall
from molty_voice.config import Config
from molty_voice.realtime import RealtimeFront


def test_stall_order_rotates_and_avoids_repeat():
    kinds = stall.order(0, "", 2, ask=True)
    assert len(kinds) == 4
    # never starts with last
    assert stall.order(0, kinds[0], 2, ask=True)[0] != kinds[0]
    # ask=False removes ask
    assert "ask" not in stall.order(1, "", 2, ask=False)
    assert stall.order(0, "", 0, ask=True) == []


def test_stall_pick_ask_only_first():
    lines = {"ask": "Just to be sure, do you mean work?", "remark": "Still thinking about it."}
    k1, l1 = stall.pick(["ask", "remark"], "", lines, first=True)
    assert k1 == "ask" and l1.endswith("?")
    # ask is skipped when not first move
    k2, l2 = stall.pick(["ask", "remark"], "", lines, first=False)
    assert k2 == "remark"
    # never picks last kind
    k3, l3 = stall.pick(["remark", "ask"], "remark", lines, first=True)
    assert k3 == "ask"


def test_stall_clean_enforces_rules_and_gestures():
    heard = "check my weekend calendar with Ana"
    # reflect must overlap heard words and not be a handover or question
    assert stall.clean("reflect", "Weekend calendar with Ana, got it. [nod]", heard) == "Weekend calendar with Ana, got it. [nod]"
    assert stall.clean("reflect", "Let me check that for you.", heard) == ""
    assert stall.clean("reflect", "Do you mean Saturday?", heard) == ""
    # ask must end with ? and not ask permission (unknown [tilt] dropped; known [peek] kept)
    assert stall.clean("ask", "Just to be sure, do you mean the weekend? [tilt]", heard) == "Just to be sure, do you mean the weekend?"
    assert stall.clean("ask", "Just to be sure, do you mean the weekend? [peek]", heard) == "Just to be sure, do you mean the weekend? [peek]"
    assert stall.clean("ask", "Want me to check the weekend?", heard) == ""
    # invented name rejected
    assert stall.clean("reflect", "Weekend calendar with Marcus, got it.", heard) == ""
    # duplicate line rejected
    assert stall.clean("remark", "Still thinking about it.", heard, said=["Still thinking about it."]) == ""
    # unknown gesture dropped, max one per sentence
    got = stall.clean("remark", "Still thinking [bogus] [nod] [happy] about it.", heard)
    assert got == "Still thinking [nod] about it."
    assert "[" not in prefill.spoken(got)


def test_stall_honest_and_templates():
    assert "agent" in stall.honest(False, 0).lower()
    assert "still" in stall.honest(True, 0).lower()
    assert stall.template("reflect", "check my calendar", 0)
    assert stall.template("remark", "check my calendar", 0)
    assert stall.template("aside", "check my calendar", 0)
    assert stall.template("ask", "check my calendar", 0) == ""


def test_asks_body_ignores_thinking_and_doing():
    from molty_voice import brief
    assert brief.asks_body("What are you?") is True
    assert brief.asks_body("Where are you?") is True
    assert brief.asks_body("Are you a cat?") is True
    assert brief.asks_body("What are you thinking about?") is False
    assert brief.asks_body("What are you doing?") is False
    assert brief.asks_body("What are you working on?") is False


class _FakeWS:
    """Minimal fake realtime socket that answers response.create with a short audio frame + done."""

    def __init__(self, emit_marks: list | None = None):
        self.sent: list[dict] = []
        self._q: asyncio.Queue = asyncio.Queue()
        self._seq = 0
        self.emit_marks = emit_marks

    async def send(self, raw: str) -> None:
        ev = json.loads(raw)
        self.sent.append(ev)
        t = ev.get("type")
        if t == "response.create":
            self._seq += 1
            rid = f"r{self._seq}"
            req = ev.get("response") or {}
            meta = req.get("metadata")
            given = " ".join(
                c.get("text", "") for i in req.get("input") or [] for c in i.get("content") or [] if c.get("type") == "input_text"
            )
            self._q.put_nowait({"type": "response.created", "response": {"id": rid, "status": "in_progress", "metadata": meta}})
            if req.get("output_modalities") == ["text"]:
                self._q.put_nowait({"type": "response.output_text.delta", "response_id": rid, "item_id": f"o{self._seq}", "delta": "AGENT"})
                self._q.put_nowait({"type": "response.output_text.done", "response_id": rid, "text": "AGENT"})
                self._q.put_nowait({"type": "response.done", "response": {"id": rid, "status": "completed", "metadata": meta, "output": [], "usage": {}}})
                return
            if self.emit_marks and not given:
                self._q.put_nowait({"type": "molty.marks", "response_id": rid, "marks": self.emit_marks})
            # 100 ms of audio (2400 samples at 24 kHz)
            import base64
            pcm = base64.b64encode(b"\x01\x00" * 2400).decode()
            txt = given or "Doing great here."
            self._q.put_nowait({"type": "response.output_audio.delta", "response_id": rid, "item_id": f"o{self._seq}", "delta": pcm})
            self._q.put_nowait({"type": "response.output_audio_transcript.done", "response_id": rid, "item_id": f"o{self._seq}", "transcript": txt})
            self._q.put_nowait({"type": "response.done", "response": {"id": rid, "status": "completed", "metadata": meta, "output": [], "usage": {}}})
        elif t == "molty.stall":
            self._q.put_nowait({"type": "molty.stall", "id": ev["id"], "lines": {"remark": "Still thinking through the schedule. [nod]"}})

    def __aiter__(self):
        return self

    async def __anext__(self):
        ev = await self._q.get()
        if ev is None:
            raise StopAsyncIteration
        return json.dumps(ev)

    async def close(self):
        self._q.put_nowait(None)


def test_staged_wait_schedule_and_cancel_and_marks():
    async def run():
        out_json: list[dict] = []

        async def send_json(m: dict) -> None:
            out_json.append(m)

        async def send_bin(b: bytes) -> None:
            pass

        cfg = Config(
            realtime_stall="staged",
            realtime_stall_moves_s=[0.12, 0.30],
            realtime_stall_honest_s=0.48,
            realtime_stall_gap_s=0.02,
            realtime_stall_ask=False,
            realtime_opener=False,
            realtime_clips=False,
            realtime_key="test",
        )
        ws = _FakeWS()
        front = RealtimeFront(cfg, send_json, send_bin, connect=lambda *a, **kw: asyncio.sleep(0, result=ws))
        front.stall_ok = True
        front._early = True
        assert await front._ensure()

        # Simulate a handed-off turn via needs_agent prefilter
        await front.listen_start("L1", True, 30.0)
        ws._q.put_nowait({"type": "input_audio_buffer.speech_started"})
        ws._q.put_nowait({"type": "input_audio_buffer.speech_stopped"})
        ws._q.put_nowait({"type": "input_audio_buffer.committed", "item_id": "it1"})
        ws._q.put_nowait({"type": "conversation.item.input_audio_transcription.completed", "item_id": "it1", "transcript": "what is on my weekend calendar?"})
        # Let holding line + 2 moves + honest line play
        await asyncio.sleep(0.85)
        says = [m for m in out_json if m.get("t") == "front.say"]
        marks = [m for m in out_json if m.get("t") == "tts.marks"]
        assert len(says) == 3  # 2 moves + 1 honest line, then quiet
        assert len(marks) >= 1 and marks[0]["marks"] == [[5, "nod"]]

        # No more lines after honest
        await asyncio.sleep(0.25)
        assert len([m for m in out_json if m.get("t") == "front.say"]) == 3

        # Agent answers -> clears waiting
        await front.speak("A1", "You have a picnic at 2pm.", mode="inner", turn="L1")
        await asyncio.sleep(0.15)
        assert front._waiting_for is None
        await front.close()

    asyncio.run(run())
