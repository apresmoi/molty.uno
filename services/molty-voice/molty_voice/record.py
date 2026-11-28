"""`molty-voice run --record DIR`: every realtime session the box opens, written to DIR as one JSONL file.

Line one is {"meta": {...}} (the model, the voice, the wall clock at the open); then one line per event, in order:
{"t": seconds since the open (monotonic), "dir": "in" | "out", "ev": the event}. "in" is the provider's (kept whole,
its audio too: what molty_voice/replay.py plays back), "out" the box's, its microphone audio cut down to each
chunk's boundary ({"type": "input_audio_buffer.append", "samples": n}). The key is in the connection's header,
never in an event; a provider error's message is scrubbed of any key it quotes, as the log is.

Next to them, box-<time>.jsonl (BoxLog): what the box sent the relay and when ({"k": "out", "v": message}: every word
cue, text and end; {"k": "frame", "v": {s, seq, n}}: every audio frame, n samples), what it got ({"k": "in"}), and in a
drive (molty_voice/drive.py) the synthetic person's turns, what the agent was told and the voice's true word starts.
The report (molty_voice/report.py) reads it beside the device's log.
"""

from __future__ import annotations

import base64
import json
import time
from pathlib import Path


def _out(raw: str) -> dict:
    ev = json.loads(raw)
    if ev.get("type") == "input_audio_buffer.append":
        return {"type": ev["type"], "samples": len(base64.b64decode(ev.get("audio") or "")) // 2}
    return ev


def _in(raw: str) -> dict:
    ev = json.loads(raw)
    if ev.get("type") == "error" and isinstance(ev.get("error"), dict):
        from .realtime import scrub

        ev["error"]["message"] = scrub(str(ev["error"].get("message") or ""))
    return ev


class RecordingSocket:
    """The provider socket, every event through it written down; the rest of the socket as is."""

    def __init__(self, ws, path: Path, meta: dict):
        self._ws, self._t0 = ws, time.monotonic()
        self._f = open(path, "w", encoding="utf-8")
        self._write({"meta": meta})

    def _write(self, line: dict) -> None:
        self._f.write(json.dumps(line, separators=(",", ":")) + "\n")
        self._f.flush()

    def _log(self, way: str, ev: dict) -> None:
        if not self._f.closed:
            self._write({"t": round(time.monotonic() - self._t0, 4), "dir": way, "ev": ev})

    async def send(self, raw: str) -> None:
        self._log("out", _out(raw))
        await self._ws.send(raw)

    async def __aiter__(self):
        try:
            async for raw in self._ws:
                if isinstance(raw, str):
                    self._log("in", _in(raw))
                yield raw
        finally:
            self._f.close()

    async def close(self, *a, **kw):
        await self._ws.close(*a, **kw)
        self._f.close()

    def __getattr__(self, name):
        return getattr(self._ws, name)


class BoxLog:
    """One JSONL of the box's side: {"t": monotonic seconds, "k": kind, "v": payload}; line one {"meta": {wall, mono}}."""

    def __init__(self, folder: str | Path):
        folder = Path(folder).expanduser()
        folder.mkdir(parents=True, exist_ok=True)
        self.path = folder / f"box-{time.strftime('%Y%m%d-%H%M%S')}.jsonl"
        self._f = open(self.path, "w", encoding="utf-8")
        self._f.write(json.dumps({"meta": {"wall": time.time(), "mono": time.monotonic()}}) + "\n")

    def note(self, k: str, v) -> None:
        self._f.write(json.dumps({"t": round(time.monotonic(), 4), "k": k, "v": v}, separators=(",", ":")) + "\n")
        self._f.flush()


def recording(connect, folder: str | Path, meta: dict):
    """`connect`, each session it opens recorded to `folder`/session-<time>-<n>.jsonl."""
    folder = Path(folder).expanduser()
    n = [0]

    async def rec_connect(url, **kw):
        ws = await connect(url, **kw)
        folder.mkdir(parents=True, exist_ok=True)
        n[0] += 1
        path = folder / f"session-{time.strftime('%Y%m%d-%H%M%S')}-{n[0]:03d}.jsonl"
        return RecordingSocket(ws, path, {**meta, "opened": time.time()})

    return rec_connect
