"""The pieces around the sim: the ssh tunnel to the box's Kyutai, a local `wrangler dev` relay, a
second molty-voice bridge (this repo's services/molty-voice/, its own config file) paired to the sim device.

Nothing here touches the box's services: the tunnel is a client connection to 127.0.0.1:8089/8090
on the box, and the bridge runs on this machine with its own --config (never the systemd one).
"""

from __future__ import annotations

import asyncio
import os
import re
import signal
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]  # the repo
RELAY_DIR = ROOT / "services" / "relay"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def port_open(port: int, host: str = "127.0.0.1") -> bool:
    try:
        with socket.create_connection((host, port), timeout=0.5):
            return True
    except OSError:
        return False


class Proc:
    """A child process whose output goes to a log file; stopped with SIGTERM (then SIGKILL)."""

    def __init__(self, name: str, args: list[str], log: Path, cwd: Path | None = None, env: dict | None = None):
        self.name, self.log = name, log
        self._f = open(log, "ab")
        self.p = subprocess.Popen(args, cwd=cwd, env={**os.environ, **(env or {})}, stdout=self._f, stderr=subprocess.STDOUT,
                                  stdin=subprocess.DEVNULL, start_new_session=True)

    def alive(self) -> bool:
        return self.p.poll() is None

    def text(self) -> str:
        return self.log.read_text(errors="replace") if self.log.exists() else ""

    def stop(self) -> None:
        if self.alive():
            try:
                os.killpg(self.p.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                self.p.wait(8)
            except subprocess.TimeoutExpired:
                os.killpg(self.p.pid, signal.SIGKILL)
        self._f.close()


async def wait_until(pred, timeout: float, what: str, proc: Proc | None = None) -> None:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return
        if proc is not None and not proc.alive():
            raise RuntimeError(f"{proc.name} exited while waiting for {what}; log: {proc.log}")
        await asyncio.sleep(0.2)
    raise TimeoutError(f"timed out waiting for {what}")


async def tunnel(host: str, tts_port: int, stt_port: int, log: Path) -> Proc | None:
    """ssh -N -L to the box's Kyutai TTS (8089) / STT (8090); None when both ports already answer."""
    if port_open(tts_port) and port_open(stt_port):
        return None
    p = Proc("ssh tunnel", ["ssh", "-N", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15",
                            "-L", f"{tts_port}:127.0.0.1:8089", "-L", f"{stt_port}:127.0.0.1:8090", host], log)
    await wait_until(lambda: port_open(tts_port) and port_open(stt_port), 20, "the ssh tunnel", p)
    return p


# The owner's Cloudflare account, the only one the cloud arm may use (`wrangler whoami` with it first).
CF_ACCOUNT_ENV = {"CLOUDFLARE_ACCOUNT_ID": "38a0038e733cdaa9970665670c22e842",
                  "XDG_CONFIG_HOME": str(Path.home() / ".config" / "wrangler-apresmoi")}


def cloud_config(dst: Path) -> Path:
    """A copy of the relay's wrangler.jsonc whose AI binding is remote in local dev (Workers AI runs
    only on Cloudflare): the relay itself still runs here, nothing is deployed."""
    import json

    src = (RELAY_DIR / "wrangler.jsonc").read_text()
    cfg = json.loads("\n".join(x for x in src.splitlines() if not x.strip().startswith("//")))
    cfg.pop("$schema", None)
    cfg["name"] = "molty-sim-relay"  # never the deployed worker's name: the remote AI session is its own preview
    cfg["main"] = str(RELAY_DIR / cfg["main"])
    cfg.pop("routes", None)
    cfg["ai"] = {"binding": "AI", "remote": True}
    cfg["vars"]["VOICE_PROVIDER"] = "workers-ai"
    for d in cfg.get("d1_databases", []):
        d["migrations_dir"] = str(RELAY_DIR / d["migrations_dir"])
    dst.write_text(json.dumps(cfg, indent=2))
    return dst


class RawMirror:
    """The repo's raw files as GitHub serves them (`/<ref>/<path>`), from this worktree: the local relay reads its
    catalog, skill version and talker cards here (RAW_MIRROR), so a run uses the files it tests, offline."""

    def __init__(self):
        import http.server
        import threading

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                rel = self.path.split("?")[0].lstrip("/").partition("/")[2]  # (any ref: this worktree)
                f = (ROOT / rel).resolve()
                if not f.is_relative_to(ROOT) or not f.is_file():
                    return self.send_error(404)
                data = f.read_bytes()
                self.send_response(200)
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}/"

    def stop(self) -> None:
        self.server.shutdown()


async def relay(state: Path, log: Path, port: int | None = None, cloud: Path | None = None, mirror: str | None = None) -> tuple[Proc, str]:
    """`wrangler dev --local` (workerd + local DO storage), VOICE_PROVIDER=box-only: only the box speaks.
    `cloud`: a run dir to put cloud_config() in; Workers AI speaks (remote binding, the owner's account).
    `mirror`: the repo's raw files from there (RawMirror), not GitHub."""
    wr = RELAY_DIR / "node_modules" / ".bin" / "wrangler"
    if not wr.exists():
        raise RuntimeError("relay deps missing: run `cd services/relay && pnpm install --frozen-lockfile` first")
    port = port or free_port()
    voice = ["--var", "VOICE_PROVIDER:box-only"] if cloud is None else ["-c", str(cloud_config(cloud / "wrangler.cloud.json"))]
    voice += ["--var", f"RAW_MIRROR:{mirror}"] if mirror else []
    p = Proc("wrangler dev", [str(wr), "dev", "--local", "--ip", "127.0.0.1", "--port", str(port), "--persist-to", str(state),
                              *voice, "--var", "REQUIRE_BOUND_DEVICE_ID:false", "--log-level", "info"], log, cwd=RELAY_DIR,
             env={"CI": "1", "WRANGLER_SEND_METRICS": "false", **(CF_ACCOUNT_ENV if cloud is not None else {})})

    def healthy():
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=1) as r:
                return r.status == 200
        except OSError:
            return False

    await wait_until(healthy, 90, "wrangler dev", p)
    return p, f"http://127.0.0.1:{port}"


def bridge_cmd(config: Path, *extra: str) -> list[str]:
    return [sys.executable, "-m", "molty_voice", "--config", str(config), *extra]


def pair_bridge(config: Path, relay_http: str, device: str, link_code: str, log: Path) -> None:
    r = subprocess.run(bridge_cmd(config, "pair", "--relay", relay_http, "--device", device, "--link-code", link_code, "--name", "voice box sim"),
                       capture_output=True, text=True, timeout=150)
    with open(log, "a") as f:
        f.write(r.stdout + r.stderr)
    if r.returncode != 0:
        raise RuntimeError(f"molty-voice pair failed (exit {r.returncode}); see {log}")


def set_config(config: Path, **keys) -> None:
    """Add keys to the sim bridge's own config (0600, in the run dir); the token in it is never read out."""
    import json

    d = json.loads(config.read_text())
    d.update(keys)
    fd = os.open(config, os.O_WRONLY | os.O_TRUNC)
    with os.fdopen(fd, "w") as f:
        json.dump(d, f)


async def bridge(config: Path, log: Path, stt_url: str, tts_url: str, tuning: list[str]) -> Proc:
    p = Proc("molty-voice", bridge_cmd(config, "run", "--stt-url", stt_url, "--tts-url", tts_url, *tuning), log)
    await wait_until(lambda: "connected to the relay" in p.text(), 30, "the bridge to connect", p)
    return p


BRIDGE_LINE = re.compile(r"^(\S+ \S+) \w+ (.*)$")
