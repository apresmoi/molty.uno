"""A recorded session played back as the provider: the server side of molty_voice/record.py's files.

Each connection the box opens gets the next recorded session. The provider's events are played with their
original timing, each counted from the box request it answered in the recording (its anchor): a listen's
turn detection switched on (speech_started, speech_stopped, committed, the transcript), a commit of the box's
own, or a response.create (that response's events, its metadata swapped for the new request's, so the box
knows it as its own). A request is matched to the recorded one with the same body, else to the next of its
kind; one with no recording left fails at once (`misses`). Recorded answers never asked for are `unplayed`.
`session.updated` is answered at once. For the sim's regression runs (`molty-sim front --replay DIR`).
"""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import time
from dataclasses import dataclass, field
from pathlib import Path

from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

_log = logging.getLogger("molty_voice.replay")
_log.setLevel(logging.WARNING)  # its handshake log would show the Authorization header it was sent


@dataclass
class Group:
    kind: str  # open | listen | commit | create
    t: float  # the anchor's time in the recording
    request: dict = field(default_factory=dict)  # create: the response.create's `response`
    event_id: str | None = None  # create: its event id (a provider error names it)
    events: list[tuple[float, dict]] = field(default_factory=list)  # (seconds after the anchor, provider event)


def _vad_on(ev: dict) -> bool:
    inp = ((ev.get("session") or {}).get("audio") or {}).get("input") or {}
    return inp.get("turn_detection") is not None


def _key(req: dict) -> str:
    return json.dumps({k: v for k, v in req.items() if k != "metadata"}, sort_keys=True)


def load(path: str | Path) -> list[Group]:
    """A recorded session's provider events, grouped by the box request each one answered."""
    groups, pending, of_rid = [Group("open", 0.0)], [], {}
    for line in Path(path).read_text().splitlines():
        r = json.loads(line)
        if "meta" in r:
            continue
        t, ev = r["t"], r["ev"]
        typ = ev.get("type")
        if r["dir"] == "out":
            if typ == "session.update" and _vad_on(ev):
                groups.append(Group("listen", t))
            elif typ == "input_audio_buffer.commit":
                groups.append(Group("commit", t))
            elif typ == "response.create":
                pending.append(Group("create", t, ev.get("response") or {}, ev.get("event_id")))
                groups.append(pending[-1])
            continue
        if typ == "session.updated":
            continue
        rid = ev.get("response_id") or (ev.get("response") or {}).get("id")
        err = ev.get("error") or {}
        if typ == "response.created" and pending:
            g = of_rid[rid] = pending.pop(0)
        elif typ == "error" and pending and (err.get("event_id") or "active_response" in str(err.get("code"))):
            # a refused request: its error is its whole answer (the box asks again later, a new anchor)
            eid = err.get("event_id")
            g = next((p for p in pending if eid and p.event_id == eid), pending[-1])
            pending.remove(g)
        else:
            g = of_rid.get(rid) or groups[-1]
        g.events.append((round(t - g.t, 4), ev))
    return groups


class ReplayRealtime:
    def __init__(self, sessions: list[str | Path]):
        self.recorded = [load(p) for p in sessions]
        self.sessions = 0  # connections served
        self.misses: list[str] = []  # requests with no recorded answer
        self.unplayed: list[str] = []  # recorded answers nobody asked for (at each close)
        self.log: list[dict] = []  # what a rig's checks read (the sim puts the recording's word truth here)
        self.port = 0
        self._server = None

    async def __aenter__(self):
        self._server = await serve(self.handler, "127.0.0.1", 0, max_size=1 << 24, logger=_log).__aenter__()
        self.port = self._server.sockets[0].getsockname()[1]
        return self

    async def __aexit__(self, *exc):
        await self._server.__aexit__(*exc)

    @property
    def url(self) -> str:
        return f"ws://127.0.0.1:{self.port}/v1/realtime"

    async def handler(self, ws):
        n = self.sessions
        self.sessions += 1
        groups = self.recorded[n] if n < len(self.recorded) else []
        if n >= len(self.recorded):
            self.misses.append(f"session {n + 1}: none recorded")
        left = {k: [g for g in groups if g.kind == k] for k in ("listen", "commit", "create")}
        lock = asyncio.Lock()
        tasks: list[asyncio.Task] = []

        async def send(ev):
            async with lock:
                await ws.send(json.dumps(ev))

        async def play(g: Group, meta=None):
            t0 = time.monotonic()
            try:
                for dt, ev in g.events:
                    await asyncio.sleep(max(0.0, t0 + dt - time.monotonic()))
                    if meta is not None and isinstance(ev.get("response"), dict):
                        ev = copy.deepcopy(ev)
                        ev["response"]["metadata"] = meta
                    await send(ev)
            except ConnectionClosed:
                pass

        def start(g: Group | None, what: str, meta=None):
            if g is None:
                self.misses.append(f"session {n + 1}: a {what} with nothing recorded for it")
                return
            tasks.append(asyncio.create_task(play(g, meta)))

        def take(kind: str, req: dict | None = None) -> Group | None:
            pool = left[kind]
            if not pool:
                return None
            if req is not None:
                key, mods = _key(req), req.get("output_modalities")
                g = next((g for g in pool if _key(g.request) == key), None) or next((g for g in pool if g.request.get("output_modalities") == mods), None)
            else:
                g = pool[0]
            if g is not None:
                pool.remove(g)
            return g

        start(groups[0] if groups else None, "session open")
        try:
            async for raw in ws:
                ev = json.loads(raw)
                typ = ev.get("type")
                if typ == "session.update":
                    await send({"type": "session.updated", "session": ev.get("session")})
                    if _vad_on(ev):
                        start(take("listen"), "listen")
                elif typ == "input_audio_buffer.commit":
                    start(take("commit"), "commit")
                elif typ == "response.create":
                    req = ev.get("response") or {}
                    g = take("create", req)
                    if g is None:
                        self.misses.append(f"session {n + 1}: a response.create with nothing recorded for it ({_key(req)[:120]})")
                        rid = f"resp_replay_{len(self.misses)}"
                        meta = req.get("metadata")
                        await send({"type": "response.created", "response": {"id": rid, "status": "in_progress", "metadata": meta}})
                        await send({"type": "response.done", "response": {"id": rid, "status": "failed", "metadata": meta, "output": []}})
                    else:
                        start(g, "response", req.get("metadata"))
        finally:
            for t in tasks:
                t.cancel()
            self.unplayed += [f"session {n + 1}: a recorded {k} answer never asked for" for k, pool in left.items() for g in pool if g.events]
