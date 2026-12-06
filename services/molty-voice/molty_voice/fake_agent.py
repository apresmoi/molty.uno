"""`molty-voice run --fake`'s scripted agent: the script's agent lines, through the relay, as a real agent says them.

An agent already paired with this Molty (`--fake-agent-dir DIR`: the molty skill's layout, DIR/env with
MOLTY_DEVICE and MOLTY_RELAY, DIR/token; nobody taps), else paired once as an agent of its own (`--fake-agent-code`:
Molty shows a code, tap it), its token kept next to the config (fake-agent.json, mode 0600, never in config.json). It reads its events as any agent does and answers each
utterance the script knows (by its words: the fake provider's transcript is the script's) with that turn's lines,
`after_s` later, in reply to it (REST talk). The front voices one only for the turn it handed off. What each utterance
told it (the person's words, what the front said, whether it waits) goes to the box log (`note`), for the report.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from pathlib import Path

from .relay_transport import (
    PairError,
    PrivateGuardError,
    assert_no_private_material,
    http_base,
    pair_token,
    post_json,
)

log = logging.getLogger("molty_voice")
TOKEN_FILE = "fake-agent.json"


def same(a: str, b: str) -> float:
    """How much of `a`'s words `b` has (0..1, case and punctuation aside): a transcript against its script line."""
    wa, wb = (set(re.findall(r"[a-z0-9']+", x.lower())) for x in (a, b))
    return len(wa & wb) / len(wa) if wa else float(not wb)


def agent_dir(d: str | Path, relay: str, device: str) -> str:
    """The token of an agent paired before (the molty skill's DIR/env and DIR/token), for this device and relay only."""
    d = Path(d).expanduser()
    env = {}
    for line in (d / "env").read_text().splitlines():
        k, _, v = line.removeprefix("export ").partition("=")
        env[k.strip()] = v.strip().strip("'\"")
    if env.get("MOLTY_DEVICE") != device:
        raise PairError(f"{d}/env is for {env.get('MOLTY_DEVICE') or 'no device'}, this box serves {device}")
    if env.get("MOLTY_RELAY") and http_base(env["MOLTY_RELAY"]) != http_base(relay):
        raise PairError(f"{d}/env names another relay than this box's")
    raw_tok = (d / "token").read_text()
    tok = raw_tok[:-1] if raw_tok.endswith("\n") else raw_tok
    if tok.endswith("\r"):
        tok = tok[:-1]
    if not tok or any(ch.isspace() for ch in tok):
        raise PairError(f"{d}/token is empty or malformed")
    assert_no_private_material(
        device=device,
        token=tok,
        extra_links_dirs=[d / "links"],
        context="loading legacy fake-agent skill credentials",
    )
    return tok


def token(folder: Path, relay: str, device: str, code: str | None, from_dir: str | None = None) -> str | None:
    """The fake agent's token for this device: an agent paired before (`from_dir`), kept from before, else paired now
    with `code`, else None."""
    if from_dir:
        return agent_dir(from_dir, relay, device)
    p = folder / TOKEN_FILE
    if p.exists():
        d = json.loads(p.read_text())
        if d.get("device_id") == device and d.get("token"):
            tok = d["token"]
            assert_no_private_material(
                device=device,
                token=tok,
                extra_links_dirs=[folder / "links"],
                context="loading saved fake-agent token",
            )
            return tok
    if not code:
        return None
    tok = pair_token(relay, device, code, "fake agent", extra_links_dirs=[folder / "links"])
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"device_id": device, "token": tok}, f)
    return tok


class FakeAgent:
    def __init__(
        self,
        relay: str,
        device: str,
        tok: str,
        turns: list[dict],
        note=None,
        *,
        extra_links_dirs: list[Path] | None = None,
    ):
        self.device = device
        self.extra_links_dirs = list(extra_links_dirs or [])
        assert_no_private_material(
            device=device,
            token=tok,
            extra_links_dirs=self.extra_links_dirs,
            context="initializing legacy fake agent",
        )
        self.base, self.tok, self.turns = f"{relay}/v1/devices/{device}", tok, turns
        self.relay = relay
        self.note = note or (lambda k, v: None)
        self._tasks: set[asyncio.Task] = set()
        self.n = 0  # turns heard so far: a live transcript that matches no script line is the next one

    def _spawn(self, coro) -> None:
        task = asyncio.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def heard(self, turn_id: str, text: str | None, front: dict | None, via: str = "utterance") -> None:
        """A turn of the person reached the agent (an utterance, or its own listen's result): logged, then its lines."""
        self.note("agent", {"got": text, "turn_id": turn_id, "front": front, "via": via})
        t = next((t for t in self.turns if same(t["heard"], text or "") >= 0.99), None) or (self.turns[self.n] if self.n < len(self.turns) else None)
        self.n += 1
        for after_s, line in t["agent"] if t else []:
            self._spawn(self._say(after_s, line, turn_id))

    async def _say(self, after_s: float, text: str, turn_id: str) -> None:
        await asyncio.sleep(after_s)
        status, out = await asyncio.to_thread(
            post_json,
            f"{self.base}/talk",
            {"say": text, "listen": True, "in_reply_to": turn_id},
            30,
            token=self.tok,
            device_id=self.device,
            extra_links_dirs=self.extra_links_dirs,
        )
        self.note("agent", {"said": text, "turn_id": turn_id, "status": status, "error": out.get("error")})
        log.info("fake agent: %r for %s: HTTP %s %s", text[:50], turn_id, status, out.get("error") or "")

    async def open(self) -> None:
        """Opens a conversation as an agent does: Molty listens (a front listen, hands-free after it). That listen's
        words come back as its job's result, not as an utterance: read there, they are the first turn."""
        for _ in range(30):
            status, out = await asyncio.to_thread(
                post_json,
                f"{self.base}/cmd",
                {"name": "listen", "args": {}},
                30,
                token=self.tok,
                device_id=self.device,
                extra_links_dirs=self.extra_links_dirs,
            )
            job = (out.get("result") or {}).get("job")
            if out.get("ok") and job:
                return self._spawn(self._first(job))
            log.info("fake agent: listen refused (HTTP %s %s), again in 2 s", status, out.get("error"))
            await asyncio.sleep(2)
        raise RuntimeError("the relay never let the fake agent open a listen")

    async def _first(self, job: str) -> None:
        while True:
            status, j = await asyncio.to_thread(
                post_json,
                f"{self.relay}/v1/jobs/{job}?wait_s=8",
                None,
                30,
                "GET",
                self.tok,
                device_id=self.device,
                extra_links_dirs=self.extra_links_dirs,
            )
            if j.get("status") in ("done", "failed") or status >= 400:
                r = j.get("result") or {}
                return self.heard(job, r.get("text") or r.get("heard"), r.get("front"), "listen job")

    async def run(self) -> None:
        log.info("fake agent: answering %d scripted turns", len(self.turns))
        while True:
            status, out = await asyncio.to_thread(
                post_json,
                f"{self.base}/events?wait_s=25",
                None,
                40,
                "GET",
                self.tok,
                device_id=self.device,
                extra_links_dirs=self.extra_links_dirs,
            )
            if status in (401, 403):
                log.warning("fake agent: the relay refused its token (HTTP %s): delete %s and pair it again", status, TOKEN_FILE)
                return
            if status >= 400:
                await asyncio.sleep(2)
                continue
            for e in out.get("events") or []:
                d = e.get("data") or {}
                if e.get("type") == "utterance" and d.get("turn_id"):
                    self.heard(d["turn_id"], d.get("text"), d.get("front"))
