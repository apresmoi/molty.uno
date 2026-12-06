"""Guarded HTTP transport and pairing boundary for molty-voice.

Single outbound relay choke point for Python callers under services/molty-voice.
Enforces:
- strict device ID, legacy link code, and token validation before any network call;
- rejection of misplaced private invites (mi1.*) anywhere in URL or body;
- rejection of nonempty bodies on GET/HEAD/DELETE requests;
- fail-closed local private-material guard: refuses plaintext sends and legacy
  pairing whenever intact, incomplete, corrupt, or orphaned private link material
  exists for the target device or token;
- no automatic HTTP redirects (never forward credentials on redirect).
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from . import __version__

DEVICE_ID_PATTERN = r"molty-(?:[a-z2-9]{10}|[0-9a-f]{32})"
DEVICE_ID_RE = re.compile(rf"^{DEVICE_ID_PATTERN}$")
TOKEN_RE = re.compile(rf"^{DEVICE_ID_PATTERN}\.[A-Za-z0-9_-]{{43}}$")
LINK_CODE_RE = re.compile(r"^[A-Z2-9]{8}$")
KID_RE = re.compile(r"^[0-9a-f]{16}$")
INVITE_RE = re.compile(r"mi1\.[A-Za-z0-9_-]{8,}")
JOB_ID_RE = re.compile(rf"^{DEVICE_ID_PATTERN}\.j_[A-Za-z0-9_-]{{1,32}}$")
JOB_PATH_RE = re.compile(rf"^/v1/jobs/{DEVICE_ID_PATTERN}\.j_[A-Za-z0-9_-]{{1,32}}$")
DEV_EVENTS_RE = re.compile(rf"^/v1/devices/{DEVICE_ID_PATTERN}/events$")
DEV_UPDATES_RE = re.compile(rf"^/v1/devices/{DEVICE_ID_PATTERN}/updates$")
QUERY_KEY_RE = re.compile(r"^[a-z_]{1,16}$")
UINT_RE = re.compile(r"^(?:0|[1-9][0-9]*)$")
EVENT_SINCE_RE = re.compile(r"^e?[0-9]{1,15}$")
ACTIVITY_SINCE_RE = re.compile(r"^(?:a[0-9]{1,12}|[0-9]{1,15})$")
ACTIVITY_KINDS = frozenset({"call", "job", "device", "device_log", "pair", "voice_box", "settings", "trace"})

PAIR_WAIT_S = 25
PAIR_READ_S = 45


class PairError(RuntimeError):
    """Raised when pairing or credential validation fails."""


class PrivateGuardError(PairError):
    """Raised when an unsealed request or legacy pair is refused due to private material."""


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


_OPENER = urllib.request.build_opener(_NoRedirectHandler)


def http_base(relay: str) -> str:
    return re.sub(r"^ws(s?)://", r"http\1://", relay.strip().rstrip("/"))


def is_valid_device_id(value: Any) -> bool:
    return isinstance(value, str) and bool(DEVICE_ID_RE.match(value))


def is_valid_legacy_code(value: Any) -> bool:
    return isinstance(value, str) and bool(LINK_CODE_RE.match(value))


def is_valid_token(value: Any) -> bool:
    return isinstance(value, str) and bool(TOKEN_RE.match(value))


def _trim_single_line_ending(s: str) -> str:
    if s.endswith("\n"):
        s = s[:-1]
    if s.endswith("\r"):
        s = s[:-1]
    return s


def _has_misplaced_invite(value: Any, depth: int = 0) -> bool:
    if depth > 8:
        return False
    if isinstance(value, str):
        return bool(INVITE_RE.search(value)) or value.startswith("mi1.")
    if isinstance(value, dict):
        return any(_has_misplaced_invite(k, depth + 1) or _has_misplaced_invite(v, depth + 1) for k, v in value.items())
    if isinstance(value, (list, tuple)):
        return any(_has_misplaced_invite(x, depth + 1) for x in value)
    return False


def default_molty_config_dir(env: dict[str, str] | None = None) -> Path:
    src = os.environ if env is None else env
    override = src.get("MOLTY_CONFIG_DIR")
    if override:
        return Path(override)
    home = src.get("HOME")
    base = Path(home) if home else Path.home()
    return base / ".config" / "molty"


def _split_link_stem(stem: str) -> tuple[str, str]:
    idx = stem.rfind("-")
    if idx <= 0 or idx + 1 >= len(stem):
        return "", ""
    return stem[:idx], stem[idx + 1 :]


def scan_private_material(links_dir: Path) -> list[dict[str, Any]]:
    """Scan a links directory for complete, incomplete, corrupt, or orphaned private material.

    Propagates non-ENOENT errors so unreadable directories fail closed.
    """
    try:
        entries = sorted(os.scandir(links_dir), key=lambda e: e.name)
    except FileNotFoundError:
        return []

    by_stem: dict[str, dict[str, Any]] = {}

    def get_rec(stem: str) -> dict[str, Any]:
        rec = by_stem.get(stem)
        if rec is None:
            dev, kid = _split_link_stem(stem)
            rec = {
                "stem": stem,
                "stem_device": dev,
                "stem_kid": kid,
                "has_key_file": False,
                "key_file": "",
                "link_device": "",
                "link_kid": "",
                "key_err": None,
                "has_token_file": False,
                "token_file": "",
                "token": "",
                "token_err": None,
                "has_state_file": False,
                "state_file": "",
            }
            by_stem[stem] = rec
        return rec

    for ent in entries:
        name = ent.name
        if ent.is_dir() or name.startswith("."):
            continue
        if name.endswith(".state.json"):
            rec = get_rec(name[: -len(".state.json")])
            rec["has_state_file"] = True
            rec["state_file"] = name
        elif name.endswith(".json"):
            rec = get_rec(name[: -len(".json")])
            rec["has_key_file"] = True
            rec["key_file"] = name
        elif name.endswith(".token"):
            rec = get_rec(name[: -len(".token")])
            rec["has_token_file"] = True
            rec["token_file"] = name

    records: list[dict[str, Any]] = []
    for stem in sorted(by_stem):
        rec = by_stem[stem]
        if rec["has_key_file"]:
            try:
                parsed = json.loads((links_dir / rec["key_file"]).read_text(encoding="utf-8"))
                if not isinstance(parsed, dict):
                    raise ValueError("expected JSON object")
                dev = parsed.get("device_id")
                kid = parsed.get("kid")
                if isinstance(dev, str):
                    rec["link_device"] = dev
                if isinstance(kid, str):
                    rec["link_kid"] = kid
                if f"{rec['link_device']}-{rec['link_kid']}" != stem:
                    rec["key_err"] = ValueError(f"filename stem {stem} does not match link contents")
            except Exception as err:  # noqa: BLE001
                rec["key_err"] = err
        if rec["has_token_file"]:
            try:
                tok = _trim_single_line_ending((links_dir / rec["token_file"]).read_text(encoding="utf-8"))
                if not is_valid_token(tok):
                    rec["token_err"] = ValueError(f"invalid agent token format in {rec['token_file']}")
                else:
                    rec["token"] = tok
            except Exception as err:  # noqa: BLE001
                rec["token_err"] = err
        records.append(rec)
    return records


def _record_matches_device(rec: dict[str, Any], device: str) -> bool:
    if not device:
        return False
    return rec["link_device"] == device or rec["stem_device"] == device


def _record_matches_token(rec: dict[str, Any], token: str) -> bool:
    if not token or not rec["has_token_file"]:
        return False
    if rec["token_err"] is not None:
        return True
    return bool(rec["token"] and rec["token"] == token)


def _record_matches_kid(rec: dict[str, Any], kid: str) -> bool:
    if not kid:
        return False
    return rec["link_kid"] == kid or rec["stem_kid"] == kid


def _collect_links_dirs(extra_links_dirs: list[Path] | None = None, env: dict[str, str] | None = None) -> list[Path]:
    dirs: list[Path] = [default_molty_config_dir(env) / "links"]
    if extra_links_dirs:
        for d in extra_links_dirs:
            p = Path(d)
            if p not in dirs:
                dirs.append(p)
    return dirs


def assert_no_private_material(
    *,
    device: str = "",
    token: str = "",
    kid: str = "",
    extra_links_dirs: list[Path] | None = None,
    env: dict[str, str] | None = None,
    context: str = "unsealed request",
) -> None:
    """Refuse when any intact, incomplete, corrupt, or orphaned private material matches target."""
    for links_dir in _collect_links_dirs(extra_links_dirs, env):
        try:
            records = scan_private_material(links_dir)
        except OSError as err:
            raise PrivateGuardError(f"private_guard: refusing {context}: cannot scan private links ({err})") from err
        for rec in records:
            if token and _record_matches_token(rec, token):
                raise PrivateGuardError(f"private_guard: refusing {context}: token matches private material {rec['stem']}")
            if kid and _record_matches_kid(rec, kid):
                raise PrivateGuardError(f"private_guard: refusing {context}: kid matches private material {rec['stem']}")
            if device and _record_matches_device(rec, device):
                raise PrivateGuardError(f"private_guard: refusing {context}: device matches private material {rec['stem']}")


def _parse_strict_path_and_query(raw_path: str) -> tuple[str, dict[str, str] | None] | None:
    if not isinstance(raw_path, str) or not raw_path.startswith("/"):
        return None
    for ch in raw_path:
        code = ord(ch)
        if code < 0x21 or code >= 0x7F or ch in ("#", "\\"):
            return None
    if "?" not in raw_path:
        return raw_path, None
    clean_path, query_str = raw_path.split("?", 1)
    if not query_str or "?" in query_str:
        return None
    params: dict[str, str] = {}
    for seg in query_str.split("&"):
        if "=" not in seg:
            return None
        raw_key, raw_val = seg.split("=", 1)
        if not QUERY_KEY_RE.match(raw_key) or raw_key in params or not raw_val:
            return None
        decoded = urllib.parse.unquote(raw_val)
        if not decoded or any(ord(c) < 0x20 or ord(c) >= 0x7F for c in decoded):
            return None
        params[raw_key] = decoded
    return clean_path, params


def _is_metadata_read_request(raw_path: str) -> bool:
    parsed = _parse_strict_path_and_query(raw_path)
    if parsed is None:
        return False
    clean_path, params = parsed
    if DEV_UPDATES_RE.match(clean_path):
        return params is None
    if DEV_EVENTS_RE.match(clean_path):
        if params is None:
            return True
        for k, v in params.items():
            if k == "wait_s":
                if not UINT_RE.match(v) or not (0 <= int(v) <= 25):
                    return False
            elif k == "since":
                if not EVENT_SINCE_RE.match(v):
                    return False
            else:
                return False
        return True
    if JOB_PATH_RE.match(clean_path):
        if params is None:
            return True
        for k, v in params.items():
            if k != "wait_s" or not UINT_RE.match(v) or not (0 <= int(v) <= 8):
                return False
        return True
    if clean_path == "/v1/activity":
        if params is None:
            return True
        for k, v in params.items():
            if k == "since":
                if not ACTIVITY_SINCE_RE.match(v):
                    return False
            elif k == "limit":
                if not UINT_RE.match(v) or not (1 <= int(v) <= 500):
                    return False
            elif k == "kind":
                parts = v.split(",")
                if not parts or len(parts) > len(ACTIVITY_KINDS) or not all(p in ACTIVITY_KINDS for p in parts):
                    return False
            elif k == "job":
                if not JOB_ID_RE.match(v):
                    return False
            elif k == "errors":
                if v not in ("true", "false", "1", "0"):
                    return False
            else:
                return False
        return True
    return False


def _device_from_relay_path(clean_path: str) -> str:
    if not clean_path.startswith("/v1/devices/"):
        return ""
    rest = clean_path[len("/v1/devices/") :]
    seg = rest.split("/", 1)[0]
    return urllib.parse.unquote(seg)


def _device_from_token(token: str | None) -> str:
    if not token or "." not in token:
        return ""
    prefix = token.split(".", 1)[0]
    return prefix if is_valid_device_id(prefix) else ""


def _guard_request(
    method: str,
    raw_path: str,
    body: Any,
    serialized: bytes | None,
    *,
    device_id: str = "",
    token: str | None = None,
    extra_links_dirs: list[Path] | None = None,
    env: dict[str, str] | None = None,
) -> None:
    m = method.upper()
    clean_path = raw_path.split("?", 1)[0].split("#", 1)[0]
    if _has_misplaced_invite(raw_path) or _has_misplaced_invite(body):
        raise PrivateGuardError("bad_invite: refusing to send a private invite secret to the relay")
    if token and _has_misplaced_invite(token):
        raise PrivateGuardError("bad_invite: refusing to send a private invite secret as a token")

    if m in ("GET", "HEAD"):
        if serialized is not None and len(serialized) > 0:
            raise PrivateGuardError(f"private_guard: refusing {m} {clean_path} with nonempty body")
        if body is not None:
            raise PrivateGuardError(f"private_guard: refusing {m} {clean_path} with body")
        if _is_metadata_read_request(raw_path):
            return
    elif m == "DELETE" and clean_path == "/v1/token" and "?" not in raw_path and serialized is None and body is None:
        return

    if m == "POST" and clean_path == "/v1/pair":
        if isinstance(body, dict) and "link_code" in body:
            if not is_valid_legacy_code(body.get("link_code")):
                raise PairError("invalid_args: link code must be 8 characters A-Z or 2-9")

    devices: set[str] = set()
    if device_id:
        devices.add(device_id)
    path_dev = _device_from_relay_path(clean_path)
    if path_dev:
        devices.add(path_dev)
    tok_dev = _device_from_token(token)
    if tok_dev:
        devices.add(tok_dev)
    if isinstance(body, dict) and isinstance(body.get("device_id"), str) and body["device_id"]:
        devices.add(body["device_id"])

    if not devices:
        assert_no_private_material(token=token or "", extra_links_dirs=extra_links_dirs, env=env, context=f"{m} {clean_path}")
    else:
        for dev in sorted(devices):
            assert_no_private_material(
                device=dev,
                token=token or "",
                extra_links_dirs=extra_links_dirs,
                env=env,
                context=f"{m} {clean_path}",
            )


def post_json(
    url: str,
    body: dict | None,
    timeout: float,
    method: str = "POST",
    token: str | None = None,
    *,
    device_id: str = "",
    extra_links_dirs: list[Path] | None = None,
    env: dict[str, str] | None = None,
) -> tuple[int, dict]:
    """Single guarded HTTP JSON transport for molty-voice relay calls."""
    m = method.upper()
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise PairError(f"invalid_args: invalid relay URL {url!r}")
    raw_path = parsed.path or "/"
    if parsed.query:
        raw_path = f"{raw_path}?{parsed.query}"
    if parsed.fragment:
        raw_path = f"{raw_path}#{parsed.fragment}"

    serialized = json.dumps(body).encode() if body is not None else None

    _guard_request(
        m,
        raw_path,
        body,
        serialized,
        device_id=device_id,
        token=token,
        extra_links_dirs=extra_links_dirs,
        env=env,
    )

    headers = {"user-agent": f"molty-voice/{__version__}"}
    if serialized is not None:
        headers["content-type"] = "application/json"
    if token:
        headers["authorization"] = f"Bearer {token}"

    req = urllib.request.Request(url, data=serialized, method=m, headers=headers)
    try:
        with _OPENER.open(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {"ok": False, "error": f"http_{e.code}"}


def pair_token(
    base: str,
    device: str,
    code: str,
    name: str,
    role: str | None = None,
    *,
    wait_s: int = PAIR_WAIT_S,
    read_s: float = PAIR_READ_S,
    extra_links_dirs: list[Path] | None = None,
    env: dict[str, str] | None = None,
) -> str:
    """Shared legacy pairing boundary for molty-voice.

    Validates device ID, 8-character legacy link code, and private-link absence before
    issuing any HTTP request to the relay.
    """
    if not is_valid_device_id(device):
        raise PairError(f"invalid_args: invalid device ID {device!r}")
    if not is_valid_legacy_code(code):
        raise PairError("invalid_args: link code must be 8 characters A-Z or 2-9")
    if not isinstance(name, str) or not name.strip():
        raise PairError("invalid_args: agent name is required")
    assert_no_private_material(device=device, extra_links_dirs=extra_links_dirs, env=env, context="POST /v1/pair")
    relay = http_base(base)
    try:
        status, out = post_json(
            f"{relay}/v1/pair",
            {"device_id": device, "link_code": code, "agent_name": name, **({"role": role} if role else {}), "wait_s": 0},
            30,
            device_id=device,
            extra_links_dirs=extra_links_dirs,
            env=env,
        )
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
                status, out = post_json(
                    f"{relay}/v1/pair",
                    {"device_id": device, "pair_id": pending["pair_id"], "wait_s": wait_s},
                    read_s,
                    device_id=device,
                    extra_links_dirs=extra_links_dirs,
                    env=env,
                )
                break
            except OSError as e:  # a read timeout or a dropped connection: the window is still open
                if time.monotonic() >= deadline:
                    raise PairError(f"pairing failed: no tap on Molty within its window ({type(e).__name__})") from e
