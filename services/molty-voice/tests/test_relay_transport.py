"""Tests for molty_voice's guarded relay transport and fake_agent private-mode boundaries."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

from molty_voice import cli, fake_agent
from molty_voice.relay_transport import PairError, PrivateGuardError, pair_token, post_json

DEVICE = "molty-k7m2q9xa4c"
OTHER_DEVICE = "molty-m9p3r8wb2d"
KID = "0123456789abcdef"
PRIV_TOKEN = DEVICE + "." + "A" * 43
LEGACY_TOKEN = DEVICE + "." + "B" * 43
OTHER_TOKEN = OTHER_DEVICE + "." + "C" * 43
SYNTHETIC_INVITE = "mi1." + "X" * 43


def _counting_relay():
    hits: list[dict] = []

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _handle(self, method: str):
            length = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(length) if length else b""
            hits.append({"method": method, "path": self.path, "body": raw.decode("utf-8", "replace")})
            data = json.dumps({"ok": True, "result": {}}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self._handle("GET")

        def do_POST(self):
            self._handle("POST")

        def do_DELETE(self):
            self._handle("DELETE")

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, hits, f"http://127.0.0.1:{srv.server_port}"


def _write_private_link(links_dir: Path, relay: str, device: str = DEVICE, kid: str = KID, tok: str = PRIV_TOKEN) -> None:
    links_dir.mkdir(parents=True, exist_ok=True)
    link_obj = {
        "v": 1,
        "relay": relay,
        "device_id": device,
        "kid": kid,
        "root": "R" * 43,
        "name": "priv-agent",
        "paired_at": "2026-12-06T00:00:00Z",
    }
    (links_dir / f"{device}-{kid}.json").write_text(json.dumps(link_obj) + "\n")
    (links_dir / f"{device}-{kid}.token").write_text(tok + "\n")


def test_fake_agent_code_rejects_private_invite_with_zero_http_sends(tmp_path, monkeypatch):
    monkeypatch.setenv("MOLTY_CONFIG_DIR", str(tmp_path / "cfg"))
    srv, hits, base = _counting_relay()
    try:
        with pytest.raises(PairError):
            fake_agent.token(tmp_path, base, DEVICE, SYNTHETIC_INVITE)
        with pytest.raises(PairError):
            pair_token(base, DEVICE, SYNTHETIC_INVITE, "fake agent")
        with pytest.raises(PairError):
            pair_token(base, DEVICE, "bad code!", "fake agent")
        with pytest.raises(PairError):
            cli.pair_token(base, DEVICE, SYNTHETIC_INVITE, "fake agent")
    finally:
        srv.shutdown()
    assert hits == []
    assert not (tmp_path / fake_agent.TOKEN_FILE).exists()


def test_fake_agent_dir_and_sends_refuse_private_and_orphaned_material_with_zero_http_sends(tmp_path, monkeypatch):
    cfg_dir = tmp_path / "molty-cfg"
    monkeypatch.setenv("MOLTY_CONFIG_DIR", str(cfg_dir))
    srv, hits, base = _counting_relay()
    try:
        skill_dir = tmp_path / "skill"
        skill_dir.mkdir()
        (skill_dir / "env").write_text(f"MOLTY_DEVICE={DEVICE}\nMOLTY_RELAY={base}\n")
        (skill_dir / "token").write_text(LEGACY_TOKEN + "\n")

        # 1. Complete private link in MOLTY_CONFIG_DIR blocks agent_dir, token(), pair_token(), and FakeAgent sends.
        _write_private_link(cfg_dir / "links", base)
        with pytest.raises(PrivateGuardError):
            fake_agent.agent_dir(skill_dir, base, DEVICE)
        with pytest.raises(PrivateGuardError):
            fake_agent.token(tmp_path, base, DEVICE, None, str(skill_dir))
        with pytest.raises(PrivateGuardError):
            pair_token(base, DEVICE, "K7M2W9C4", "fake agent")
        with pytest.raises(PrivateGuardError):
            fake_agent.FakeAgent(base, DEVICE, LEGACY_TOKEN, [])
        with pytest.raises(PrivateGuardError):
            post_json(f"{base}/v1/devices/{DEVICE}/talk", {"say": "CANARY", "listen": True}, 5, token=LEGACY_TOKEN)
        with pytest.raises(PrivateGuardError):
            post_json(f"{base}/v1/devices/{DEVICE}/cmd", {"name": "listen", "args": {}}, 5, token=LEGACY_TOKEN)

        # 2. Orphaned .token file (missing .json) also blocks with zero sends.
        (cfg_dir / "links" / f"{DEVICE}-{KID}.json").unlink()
        with pytest.raises(PrivateGuardError):
            fake_agent.agent_dir(skill_dir, base, DEVICE)
        with pytest.raises(PrivateGuardError):
            post_json(f"{base}/v1/devices/{DEVICE}/talk", {"say": "CANARY"}, 5, token=LEGACY_TOKEN)
        with pytest.raises(PrivateGuardError):
            post_json(f"{base}/v1/devices/{OTHER_DEVICE}/talk", {"say": "CANARY"}, 5, token=PRIV_TOKEN)

        # 3. Orphaned .state.json alone also blocks with zero sends.
        (cfg_dir / "links" / f"{DEVICE}-{KID}.token").unlink()
        (cfg_dir / "links" / f"{DEVICE}-{KID}.state.json").write_text('{"sc":"abc","sc_verified_at_ms":1}\n')
        with pytest.raises(PrivateGuardError):
            fake_agent.agent_dir(skill_dir, base, DEVICE)
        with pytest.raises(PrivateGuardError):
            post_json(f"{base}/v1/devices/{DEVICE}/talk", {"say": "CANARY"}, 5, token=LEGACY_TOKEN)

        # 4. Private material inside skill_dir/links itself also blocks even when MOLTY_CONFIG_DIR is empty.
        (cfg_dir / "links" / f"{DEVICE}-{KID}.state.json").unlink()
        _write_private_link(skill_dir / "links", base)
        with pytest.raises(PrivateGuardError):
            fake_agent.agent_dir(skill_dir, base, DEVICE)

        # 5. Saved fake-agent.json is also blocked when private material exists.
        (tmp_path / fake_agent.TOKEN_FILE).write_text(json.dumps({"device_id": DEVICE, "token": LEGACY_TOKEN}))
        _write_private_link(cfg_dir / "links", base)
        with pytest.raises(PrivateGuardError):
            fake_agent.token(tmp_path, base, DEVICE, None)

        # 6. FakeAgent._say re-checks at send time even if private material appears after init.
        for p in (cfg_dir / "links").iterdir():
            p.unlink()
        for p in (skill_dir / "links").iterdir():
            p.unlink()
        agent = fake_agent.FakeAgent(base, DEVICE, LEGACY_TOKEN, [])
        _write_private_link(cfg_dir / "links", base)
        with pytest.raises(PrivateGuardError):
            asyncio.run(agent._say(0.0, "CANARY_SCRIPT_LINE", "t1"))
    finally:
        srv.shutdown()
    assert hits == []


def test_post_json_rejects_nonempty_read_bodies_and_misplaced_invites(tmp_path, monkeypatch):
    cfg_dir = tmp_path / "molty-cfg"
    monkeypatch.setenv("MOLTY_CONFIG_DIR", str(cfg_dir))
    srv, hits, base = _counting_relay()
    try:
        _write_private_link(cfg_dir / "links", base)
        for bad_body in ({"text": "CANARY"}, {}, "CANARY", [1, 2], 42, True):
            with pytest.raises(PrivateGuardError):
                post_json(f"{base}/v1/devices/{DEVICE}/events?wait_s=0", bad_body, 5, method="GET", token=PRIV_TOKEN)
        with pytest.raises(PrivateGuardError):
            post_json(f"{base}/v1/devices/{OTHER_DEVICE}/talk", {"say": f"leak {SYNTHETIC_INVITE}"}, 5, token=OTHER_TOKEN)
    finally:
        srv.shutdown()
    assert hits == []


def test_unreadable_links_dir_fails_closed(tmp_path, monkeypatch):
    if os.geteuid() == 0:
        pytest.skip("root bypasses chmod 000")
    cfg_dir = tmp_path / "molty-cfg"
    links_dir = cfg_dir / "links"
    links_dir.mkdir(parents=True)
    monkeypatch.setenv("MOLTY_CONFIG_DIR", str(cfg_dir))
    srv, hits, base = _counting_relay()
    try:
        links_dir.chmod(0o000)
        with pytest.raises(PrivateGuardError):
            pair_token(base, DEVICE, "K7M2W9C4", "fake agent")
    finally:
        links_dir.chmod(stat.S_IRWXU)
        srv.shutdown()
    assert hits == []
