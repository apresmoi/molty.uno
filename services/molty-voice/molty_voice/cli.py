"""molty-voice pair | run | unpair | check."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import logging
import os
import re
import sys
import time
import urllib.error
import urllib.request
from logging.handlers import RotatingFileHandler
from pathlib import Path

from . import __version__

from .bridge import Bridge, Fatal
from .config import Config, default_path, load, save

DEVICE_RE = re.compile(r"^molty-[a-z2-9]{10}$")
LINK_RE = re.compile(r"^[A-Z2-9]{8}$")


def http_base(relay: str) -> str:
    return re.sub(r"^ws(s?)://", r"http\1://", relay.strip().rstrip("/"))


def post_json(url: str, body: dict, timeout: float, method: str = "POST", token: str | None = None) -> tuple[int, dict]:
    data = json.dumps(body).encode()
    req = urllib.request.Request(url, data=data if method not in ("GET", "DELETE") else None, method=method, headers={"content-type": "application/json", "user-agent": f"molty-voice/{__version__}"})
    if token:
        req.add_header("authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {"ok": False, "error": f"http_{e.code}"}


LIVE_DRIVE_S = 300  # a live drive is stopped after this long, whatever is left of the script (the talker: ~90 s)


class PairError(RuntimeError):
    pass


PAIR_WAIT_S = 25  # each resume long-polls this long on the relay (docs/AGENT-LINK.md: POST /v1/pair, pair_id)
PAIR_READ_S = 45  # ...and is read this long at most; a slower answer is polled again, never an error


def pair_token(base: str, device: str, code: str, name: str, role: str | None = None) -> str:
    """Pairs with the device's link code (Molty shows a code: tap it): the new token. Raises PairError, also when
    nobody taps within the code's window (expires_in_s); a slow or dropped poll is polled again until then."""
    try:
        status, out = post_json(f"{base}/v1/pair", {"device_id": device, "link_code": code, "agent_name": name, **({"role": role} if role else {}), "wait_s": 0}, 30)
    except OSError as e:
        raise PairError(f"pairing failed: the relay did not answer ({type(e).__name__})") from e
    shown, deadline = False, None
    while True:
        if not out.get("ok"):
            raise PairError(f"pairing failed: {out.get('error', status)}{': ' + out['message'] if out.get('message') else ''}")
        if out.get("agent_token"):
            return out["agent_token"]
        if out.get("status") != "pending":
            raise PairError(f"unexpected answer from the relay (HTTP {status})")
        if not shown:
            print(f"Molty shows {out.get('code')}: tap Molty to accept the {name} (expires in {out.get('expires_in_s', 120)} s)...", flush=True)
            shown, deadline = True, time.monotonic() + float(out.get("expires_in_s") or 120) + 5
        pending = out
        while True:
            try:
                status, out = post_json(f"{base}/v1/pair", {"device_id": device, "pair_id": pending["pair_id"], "wait_s": PAIR_WAIT_S}, PAIR_READ_S)
                break
            except OSError as e:  # a read timeout or a dropped connection: the window is still open
                if time.monotonic() >= deadline:
                    raise PairError(f"pairing failed: no tap on Molty within its window ({type(e).__name__})") from e


def cmd_pair(a: argparse.Namespace) -> int:
    if not DEVICE_RE.match(a.device):
        print("--device must look like molty-xxxxxxxxxx", file=sys.stderr)
        return 2
    code = a.link_code.strip().upper()
    if not LINK_RE.match(code):
        print("--link-code is the 8-character code from Molty's console (agent page)", file=sys.stderr)
        return 2
    base = http_base(a.relay)
    try:
        token = pair_token(base, a.device, code, a.name, "voice")
    except PairError as e:
        print(str(e), file=sys.stderr)
        return 1
    path = Path(a.config) if a.config else default_path()
    cfg = load(path)
    cfg.relay, cfg.device_id, cfg.token, cfg.name = base, a.device, token, a.name
    save(cfg, path)
    print(f"paired with {a.device}. The token is stored in {path} (mode 0600). Start it with: molty-voice run")
    return 0


def cmd_unpair(a: argparse.Namespace) -> int:
    path = Path(a.config) if a.config else default_path()
    cfg = load(path)
    if not cfg.token:
        print("not paired", file=sys.stderr)
        return 1
    status, out = post_json(f"{http_base(cfg.relay)}/v1/token", {}, 20, method="DELETE", token=cfg.token)
    if not out.get("ok") and status != 401:
        print(f"the relay said: {out.get('error', status)}", file=sys.stderr)
        return 1
    cfg.token = ""
    save(cfg, path)
    print("unpaired; the token was revoked and removed")
    return 0


LOG_NAME = "molty-voice.log"


class _PrivateLog(RotatingFileHandler):
    """The run's log file, readable by its owner only (0600), rotated files too."""

    def _open(self):
        return os.fdopen(os.open(self.baseFilename, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding=self.encoding)


class _Redact(logging.Filter):
    """Belt and braces: no secret the run holds (token, key) ever reaches the file, whatever a line says."""

    def __init__(self, secrets: list[str]):
        super().__init__()
        self.secrets = [x for x in secrets if x and len(x) >= 8]

    def filter(self, record: logging.LogRecord) -> bool:
        msg = record.getMessage()
        for x in self.secrets:
            msg = msg.replace(x, "<redacted>")
        record.msg, record.args = msg, None
        return True


def log_to_file(path: Path, secrets: list[str], max_bytes: int = 1 << 20) -> logging.Handler:
    """Every run appends its log lines (molty_voice's, INFO and up: never audio) to `path`, next to the
    config, capped at two files of max_bytes (the current one and the one before)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    lg = logging.getLogger("molty_voice")
    for old in [x for x in lg.handlers if isinstance(x, _PrivateLog)]:
        lg.removeHandler(old)
        old.close()
    h = _PrivateLog(path, maxBytes=max_bytes, backupCount=1, encoding="utf-8")
    h.setLevel(logging.INFO)
    h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    h.addFilter(_Redact(secrets))
    lg.addHandler(h)
    if lg.getEffectiveLevel() > logging.INFO:
        lg.setLevel(logging.INFO)
    return h


def cmd_run(a: argparse.Namespace) -> int:
    path = Path(a.config) if a.config else default_path()
    cfg = load(path)
    for k in ("stt_url", "tts_url", "api_key", "default_voice", "name", "engine", "realtime_url", "realtime_model", "realtime_voice", "realtime_turn",
              "realtime_transcribe", "realtime_reasoning", "realtime_align", "realtime_record", "skills"):
        v = getattr(a, k, None)
        if v:
            setattr(cfg, k, v)
    if a.voices:
        cfg.voices = [v.strip() for v in a.voices.split(",") if v.strip()]
    if a.turn_end is not None:
        cfg.turn_end = a.turn_end
    if a.turn_end_skip is not None:
        cfg.turn_end_skip_steps = a.turn_end_skip
    if a.turn_end_hold is not None:
        cfg.turn_end_hold_s = max(0.0, a.turn_end_hold)
    if a.reflex is not None:
        cfg.reflex = a.reflex
    if a.opener is not None:
        cfg.opener = a.opener
    if a.no_stt:
        cfg.stt = False
    if a.no_tts:
        cfg.tts = False
    if a.relay:
        cfg.relay = http_base(a.relay)
    if not (cfg.relay and cfg.device_id and cfg.token):
        print(f"not paired: run `molty-voice pair` first (config: {path})", file=sys.stderr)
        return 2
    if a.daily_minutes is not None:
        cfg.realtime_daily_minutes = max(0.0, a.daily_minutes)
    if cfg.engine not in ("kyutai", "realtime"):
        print("--engine is kyutai or realtime", file=sys.stderr)
        return 2
    if a.drive and not a.fake and not a.live_ok:
        print("a drive without --fake talks to the real provider with your key, and costs money (about $0.05 for the talker "
              "script): add --live-ok to run it", file=sys.stderr)
        return 2
    if a.fake:  # the fake provider on this machine: no key at all (an in-memory stand-in, never saved)
        cfg.engine, cfg.realtime_key = "realtime", "fake-local-key"
    if cfg.engine == "realtime" and not cfg.front_key():
        print("the realtime engine needs your provider key: set MOLTY_REALTIME_KEY (or OPENAI_API_KEY) in this shell, "
              f"or put \"realtime_key\" in {path} (mode 0600)", file=sys.stderr)
        return 2
    if cfg.default_voice not in cfg.voices:
        cfg.voices.insert(0, cfg.default_voice)
    log_to_file(path.parent / LOG_NAME, [cfg.token, cfg.front_key(), cfg.api_key])
    logging.getLogger("molty_voice").info("molty-voice %s (%s engine) for %s via %s", __version__, cfg.engine, cfg.device_id, cfg.relay)
    try:
        asyncio.run(run_rig(cfg, path.parent, a) if a.fake or a.drive else Bridge(cfg, usage_path=path.parent / "realtime-usage.json").run_forever())
    except (Fatal, PairError) as e:
        print(str(e), file=sys.stderr)
        return 3
    except KeyboardInterrupt:
        return 0
    return 0


async def run_rig(cfg: Config, folder: Path, a: argparse.Namespace) -> None:
    """`run --fake` and `run --drive`, on the paired relay and the real Molty. --fake: the provider is the fake one on
    127.0.0.1 playing a script (default molty_voice/talker.yaml), its usage, opener and fixed lines in a `fake` folder of
    their own (nothing of the real voice touched). --drive: the person's side too (molty_voice/drive.py), recorded
    (record.BoxLog), the script's agent (molty_voice/fake_agent.py) opening and answering; it returns when the talk is
    over. A drive without --fake talks to the real provider (`--live-ok`): its session closes right after the script."""
    from . import fake_agent, say
    from .drive import Driver
    from .fake_realtime import FakeRealtime, load_script

    if a.fake_voice == "say" and not say.available():
        raise Fatal("--fake-voice say needs macOS and swiftc (or use --fake-voice bursts)")
    _, turns = load_script(a.script)
    lg = logging.getLogger("molty_voice")
    try:
        tok = await asyncio.to_thread(fake_agent.token, folder, cfg.relay, cfg.device_id, a.fake_agent_code, a.fake_agent_dir)
    except (PairError, OSError) as e:  # a missed tap never stops the box: it runs without the fake agent
        lg.warning("fake agent: not paired (%s): running without it; pair it on the next start", e)
        tok = None
    if not tok and not (a.fake_agent_code or a.fake_agent_dir):
        lg.info("fake agent: not paired (--fake-agent-code CODE pairs it once): the agent's answers come from your own agent, if any")
    if a.drive and not tok:
        raise Fatal("--drive needs the script's agent: --fake-agent-dir DIR (an agent paired before) or --fake-agent-code CODE (tap Molty once); it opens the conversation "
                    "and answers it; the box's own voice token is refused on every agent call")
    if a.drive and not cfg.realtime_record:
        cfg.realtime_record = str(folder / "drive" / time.strftime("%Y%m%d-%H%M%S"))
    if a.fake:
        (folder / "fake").mkdir(exist_ok=True)
    bridge = Bridge(cfg, usage_path=(folder / "fake" if a.fake else folder) / "realtime-usage.json")
    note = getattr(bridge, "note", None) or (lambda k, v: None)
    truth = (lambda e: note("truth", {k: e[k] for k in ("words", "starts", "total_s")}))
    async with (FakeRealtime(bursts=True, voice=say.speak if a.fake_voice == "say" else None, script=turns, on_words=truth)
                if a.fake else contextlib.nullcontext()) as fake:
        if fake:
            cfg.realtime_url = fake.url
            lg.info("fake provider at %s: %d scripted turns (%s), voice %s; past them, a short default line", fake.url, len(turns), a.script or "talker.yaml", a.fake_voice)
        else:
            lg.info("live drive: the real provider (%s, %s): %d scripted turns, then its session closes", cfg.realtime_model, cfg.realtime_url, len(turns))
        agent = fake_agent.FakeAgent(cfg.relay, cfg.device_id, tok, turns, note) if tok else None
        jobs = [asyncio.ensure_future(bridge.run_forever())] + ([asyncio.ensure_future(agent.run())] if agent else [])
        if not a.drive:
            return await asyncio.gather(*jobs)

        async def start():
            await bridge.connected.wait()
            await agent.open()

        bridge.drive = Driver(bridge.front, turns, wav_dir=a.wav, voice=a.fake_voice, note=note, start=start)
        try:
            await bridge.drive.run(timeout_s=600 if a.fake else LIVE_DRIVE_S)
            await asyncio.sleep(3)  # the conversation's last lines (an agent's goodbye) settle
        finally:
            await bridge.front.end("drive_done")  # the provider session closes now, never on its idle timer
            for j in jobs:
                j.cancel()
        print(f"drive record: {cfg.realtime_record}", flush=True)
        if bridge.drive.failed:
            raise Fatal(f"drive stopped: {bridge.drive.failed}")


def cmd_check(a: argparse.Namespace) -> int:
    """Speaks a line through TTS and hears it back through STT: no relay, no pairing needed."""
    cfg = load(Path(a.config) if a.config else None)
    if a.engine:
        cfg.engine = a.engine
    if cfg.engine == "realtime":
        return check_realtime(cfg)
    b = Bridge(cfg)
    for _ in range(3):  # the TTS now and then clips a line; the check is strict about the words
        asyncio.run(b._make_prompt())
        if b.stt_prompt is not None:
            print(f"ok: STT heard TTS say {cfg.stt_prompt!r}")
            return 0
    print(f"failed: is STT at {cfg.stt_url} and TTS at {cfg.tts_url} up? See the logs above.", file=sys.stderr)
    return 1


def check_realtime(cfg: Config) -> int:
    """Opens one realtime session, has it say a line, counts the audio: proves the key, the model and the voice."""
    from .realtime import RealtimeFront

    got = {"bytes": 0, "end": None, "text": ""}

    async def js(m: dict) -> None:
        if m.get("t") == "tts.end":
            got["end"] = m
        if m.get("t") == "tts.text":
            got["text"] = m.get("text", "")

    async def bn(b: bytes) -> None:
        got["bytes"] += len(b)

    async def go() -> None:
        f = RealtimeFront(cfg, js, bn)
        if not f.key:
            raise SystemExit("no key: set MOLTY_REALTIME_KEY (or OPENAI_API_KEY), or realtime_key in the config")
        await f.speak("check", "Hello, I am Molty.", "exact")
        for _ in range(200):
            if got["end"]:
                break
            await asyncio.sleep(0.1)
        await f.end("check")

    asyncio.run(go())
    end = got["end"] or {}
    if got["bytes"] and not end.get("error"):
        print(f"ok: the realtime model said {got['text']!r} ({got['bytes'] // 32} ms of audio; first audio {end.get('ms', {}).get('first_audio')} ms)")
        return 0
    print(f"failed: {end.get('error') or 'no audio'}; see the log lines above", file=sys.stderr)
    return 1


def cmd_check_key(a: argparse.Namespace) -> int:
    """Opens a realtime session and closes it at its first event: the provider's word on the key, nothing asked of the
    model (no tokens). Prints ok or the provider's error code and message; never the key."""
    from websockets.asyncio.client import connect

    from .realtime import _why, _ws_log, realtime_url, scrub

    cfg = load(Path(a.config) if a.config else None)
    if a.realtime_url:
        cfg.realtime_url = a.realtime_url
    key = cfg.front_key()
    if not key:
        print("no key: set MOLTY_REALTIME_KEY (or OPENAI_API_KEY), or realtime_key in the config", file=sys.stderr)
        return 2

    async def go() -> str | None:
        async with connect(realtime_url(cfg.realtime_url, cfg.realtime_model), additional_headers={"Authorization": f"Bearer {key}"},
                           open_timeout=10, logger=_ws_log) as ws:
            ev = json.loads(await asyncio.wait_for(ws.recv(), 10))
        err = ev.get("error") if ev.get("type") == "error" else None
        return f"{err.get('code') or err.get('type')}: {scrub(str(err.get('message') or ''))}" if isinstance(err, dict) else None

    try:
        err = asyncio.run(go())
    except Exception as e:  # noqa: BLE001 - never echo the request (it carries the key)
        err = f"could not open a session: {_why(e)}"
    if err:
        print(f"failed: {err}", file=sys.stderr)
        return 1
    print(f"ok: the provider accepted the key ({cfg.realtime_model})")
    return 0


def cmd_report(a: argparse.Namespace) -> int:
    from .report import report

    text, ok = report(a.record_dir, a.device_log)
    print(text)
    return 0 if ok else 1


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="molty-voice", description="Your own STT/TTS for molty.UNO: bridges a local Kyutai moshi-server to the relay.")
    p.add_argument("--config", help=f"config file (default {default_path()})")
    p.add_argument("-v", "--verbose", action="store_true")
    sub = p.add_subparsers(dest="cmd", required=True)

    pp = sub.add_parser("pair", help="pair this box with a Molty (tap Molty to accept)")
    pp.add_argument("--relay", required=True, help="relay origin, e.g. https://molty-relay.example.workers.dev")
    pp.add_argument("--device", required=True, help="device id, molty-xxxxxxxxxx")
    pp.add_argument("--link-code", required=True, help="the 8-character code from Molty's console")
    pp.add_argument("--name", default="voice box", help="name shown next to the code (default: voice box)")

    pr = sub.add_parser("run", help="connect to the relay and serve STT/TTS (reconnects on its own)")
    d = Config()
    pr.add_argument("--relay", help="override the paired relay origin")
    pr.add_argument("--stt-url", help=f"Kyutai STT websocket (default {d.stt_url})")
    pr.add_argument("--tts-url", help=f"Kyutai TTS websocket (default {d.tts_url})")
    pr.add_argument("--api-key", help="kyutai-api-key header (default public_token)")
    pr.add_argument("--default-voice", help=f"voice when the agent names none (default {d.default_voice})")
    pr.add_argument("--voices", help="comma-separated voices offered to the console")
    pr.add_argument("--name", help="name reported to the relay")
    pr.add_argument("--turn-end", type=float, help=f"end-of-turn threshold on the STT's pause prediction (default {d.turn_end}; 0 = off)")
    pr.add_argument("--turn-end-skip", type=int, help=f"model steps (80 ms) at a listen's start the end-of-turn rule ignores (default {d.turn_end_skip_steps})")
    pr.add_argument("--turn-end-hold", type=float, help=f"seconds a pause must last before it ends a turn mid-sentence, i.e. when the last word has no . ? ! (default {d.turn_end_hold_s}; 0 = end at the first paused step)")
    pr.add_argument("--opener", action=argparse.BooleanOptionalAction, default=None,
                    help=f"offer first words: a small Ollama model starts Molty's reply (default {d.opener})")
    pr.add_argument("--reflex", action=argparse.BooleanOptionalAction, default=None,
                    help=f"run Molty's reflex classifier on the CPU (needs molty-voice[reflex]; default {d.reflex})")
    pr.add_argument("--engine", choices=["kyutai", "realtime"], help=f"kyutai (local GPU STT + TTS) or realtime (a realtime voice model with your own key, no GPU; default {d.engine})")
    pr.add_argument("--realtime-model", help=f"realtime model (default {d.realtime_model})")
    pr.add_argument("--realtime-voice", help=f"realtime voice (default {d.realtime_voice})")
    pr.add_argument("--realtime-transcribe", help=f"the input transcription model (default {d.realtime_transcribe})")
    pr.add_argument("--realtime-reasoning", help=f"the 2.x models' reasoning effort, \"\" for none sent (default {d.realtime_reasoning})")
    pr.add_argument("--realtime-turn", choices=["semantic", "server"], help=f"how the model ends the person's turn (default {d.realtime_turn})")
    pr.add_argument("--realtime-url", help="realtime websocket (default the provider's; a local fake for tests)")
    pr.add_argument("--realtime-align", choices=["ctc", "energy"], help=f"how a line's words are placed on its voice: ctc (a small speech model, needs molty-voice[align]) or energy (default {d.realtime_align})")
    pr.add_argument("--daily-minutes", type=float, help=f"realtime minutes a day at most, 0 = no cap (default {d.realtime_daily_minutes})")
    pr.add_argument("--record", dest="realtime_record", metavar="DIR", help="write every realtime session's events to DIR, one JSONL each, to replay them (molty_voice/record.py; never the key)")
    pr.add_argument("--skills", metavar="DIR", help="Molty's skills folder (a checkout's skills/): the talker shows the person's chart with the astro skill's script (needs node; default the checkout this runs from)")
    pr.add_argument("--fake", action="store_true", help="the fake provider on this machine instead of the real one: no key, no cost; Molty's turns get a script's answers")
    pr.add_argument("--script", help="--fake: the conversation script (default the talker, molty_voice/talker.yaml)")
    pr.add_argument("--fake-voice", choices=["say", "bursts"], default="say", help="--fake: macOS speech (word sync judged on real words) or word-long bursts (default say)")
    pr.add_argument("--fake-agent-code", help="--fake: pair the script's agent once with this link code (Molty shows a code: tap it)")
    pr.add_argument("--fake-agent-dir", metavar="DIR", help="--fake: the script's agent is an agent paired before: DIR/env (MOLTY_DEVICE, MOLTY_RELAY) and DIR/token, as the molty skill keeps them (no tap)")
    pr.add_argument("--live-ok", action="store_true", help="--drive without --fake: yes, talk to the real provider with your key (it costs money)")
    pr.add_argument("--drive", action="store_true", help="the person's side too (with --fake, or live with --live-ok): each turn's audio fed to the front at the script's timing (Molty's mic ignored), recorded for `molty-voice report`; exits when the talk is over")
    pr.add_argument("--wav", metavar="DIR", help="--drive: the person's turns as DIR/t1.wav, t2.wav, ... (missing ones: macOS speech of the words)")
    pr.add_argument("--no-stt", action="store_true", help="serve TTS only")
    pr.add_argument("--no-tts", action="store_true", help="serve STT only")

    ck = sub.add_parser("check-key", help="the realtime key: open a session, close it at once (no tokens); ok or the provider's error")
    ck.add_argument("--realtime-url", help="realtime websocket (default the provider's)")
    rp = sub.add_parser("report", help="a drive as Molty played it: the three symptoms pass/fail, each turn, each late word and its side")
    rp.add_argument("record_dir", help="the drive's record folder (it prints it at the end)")
    rp.add_argument("device_log", help="the device's log over the drive (curl http://<molty>/api/log > file)")
    sub.add_parser("unpair", help="revoke this box's token and forget it")
    pc = sub.add_parser("check", help="test STT and TTS with a round trip (realtime: one spoken line), without the relay")
    pc.add_argument("--engine", choices=["kyutai", "realtime"], help="check this engine (default: the config's)")
    a = p.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if a.verbose else logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("websockets").setLevel(logging.WARNING)
    return {"pair": cmd_pair, "run": cmd_run, "unpair": cmd_unpair, "check": cmd_check, "check-key": cmd_check_key, "report": cmd_report}[a.cmd](a)
