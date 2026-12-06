#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Independently recomputes all non-AEAD derivations (SHA-256, HMAC-SHA256,
# HKDF-SHA256, ADs, headers, canonical JSON, padded plaintexts and envelope
# lengths) in tools/e2e-fixture/vectors.json from tools/e2e-fixture/noise-nnpsk0.json
# and (h, k1, k2) using Python stdlib only. AEAD ciphertexts/tags are verified
# independently by Node and Go vector replay tests.

import base64
import hashlib
import hmac
import json
import math
import pathlib
import sys


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(text: str) -> bytes:
    pad = "=" * ((4 - len(text) % 4) % 4)
    raw = base64.urlsafe_b64decode(text + pad)
    if b64url_encode(raw) != text:
        raise ValueError(f"non-canonical base64url: {text!r}")
    return raw


def hkdf_sha256(salt: bytes, ikm: bytes, info: bytes, length: int = 32) -> bytes:
    if len(salt) == 0:
        salt = b"\x00" * 32
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    out = b""
    t = b""
    counter = 1
    while len(out) < length:
        t = hmac.new(prk, t + info + bytes([counter]), hashlib.sha256).digest()
        out += t
        counter += 1
    return out[:length]


def _format_float(f: float) -> str:
    if not math.isfinite(f) or abs(f) > 9007199254740991:
        raise ValueError(f"float out of safe range: {f!r}")
    if f == 0.0:
        return "0"
    if f.is_integer():
        return str(int(f))
    sign = "-" if f < 0 else ""
    s = repr(abs(f))
    if "e" in s or "E" in s:
        mant, exp_s = s.lower().split("e")
        exp = int(exp_s)
    else:
        int_p, frac_p = s.split(".")
        if int_p != "0":
            exp = len(int_p) - 1
            mant = int_p[0] + "." + (int_p[1:] + frac_p).rstrip("0")
        else:
            nz = len(frac_p) - len(frac_p.lstrip("0"))
            exp = -(nz + 1)
            rem = frac_p[nz:]
            mant = rem[0] + ("." + rem[1:] if len(rem) > 1 else "")
    digits = mant.replace(".", "")
    if -6 <= exp < 21:
        if exp < 0:
            return f"{sign}0.{'0' * (-exp - 1)}{digits}"
        int_digits = exp + 1
        if int_digits >= len(digits):
            return f"{sign}{digits}{'0' * (int_digits - len(digits))}"
        return f"{sign}{digits[:int_digits]}.{digits[int_digits:]}"
    rest = f".{digits[1:]}" if len(digits) > 1 else ""
    return f"{sign}{digits[0]}{rest}e-{abs(exp)}"


def _encode_canonical(obj) -> str:
    if obj is None:
        return "null"
    if isinstance(obj, bool):
        return "true" if obj else "false"
    if isinstance(obj, int):
        if abs(obj) > 9007199254740991:
            raise ValueError(f"int out of safe range: {obj!r}")
        return str(obj)
    if isinstance(obj, float):
        return _format_float(obj)
    if isinstance(obj, str):
        return json.dumps(obj, ensure_ascii=False)
    if isinstance(obj, list):
        return "[" + ",".join(_encode_canonical(x) for x in obj) + "]"
    if isinstance(obj, dict):
        items = sorted(obj.items(), key=lambda kv: kv[0].encode("utf-8"))
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + _encode_canonical(v) for k, v in items) + "}"
    raise TypeError(f"unsupported JSON value: {type(obj)}")


def canonical_json(obj) -> bytes:
    return _encode_canonical(obj).encode("utf-8")


def pad64(raw: bytes) -> bytes:
    padded_len = math.ceil(len(raw) / 64) * 64
    return raw + b"\x00" * (padded_len - len(raw))


def check_eq(label: str, got, want) -> None:
    if got != want:
        raise AssertionError(f"{label} mismatch:\n  got:  {got!r}\n  want: {want!r}")


def main() -> None:
    here = pathlib.Path(__file__).resolve().parent
    fx = json.loads((here / "noise-nnpsk0.json").read_text("utf-8"))
    vec = json.loads((here / "vectors.json").read_text("utf-8"))

    # Cross-check shared inputs with the flynn/noise fixture.
    check_eq("device_id", vec["device_id"], fx["device_id"])
    check_eq("psk", vec["psk"], fx["psk"])
    check_eq("h", vec["h"], fx["h"])
    check_eq("invite", vec["invite"], fx["invite"])

    psk = bytes.fromhex(fx["psk"])
    check_eq("invite format", "mi1." + b64url_encode(psk), vec["invite"])

    invite_id = hashlib.sha256(b"molty/1 invite" + psk).digest()[:8]
    check_eq("invite_id (fixture)", invite_id.hex(), fx["invite_id"])
    check_eq("invite_id (vectors)", invite_id.hex(), vec["invite_id"])

    device_id_bytes = fx["device_id"].encode("ascii")
    prologue = b"molty-pair/1\x00" + device_id_bytes + b"\x00" + invite_id
    check_eq("prologue (fixture)", prologue.hex(), fx["prologue"])
    check_eq("prologue (vectors)", prologue.hex(), vec["prologue"])

    h = bytes.fromhex(vec["h"])
    k1 = bytes.fromhex(vec["k1"])
    k2 = bytes.fromhex(vec["k2"])

    root = hkdf_sha256(h, k1 + k2, b"molty/1 root", 32)
    check_eq("root", root.hex(), vec["root"])
    check_eq("root_b64", b64url_encode(root), vec["root_b64"])

    kid = hashlib.sha256(b"molty/1 kid" + h).digest()[:8]
    check_eq("kid", kid.hex(), vec["kid"])

    k_conf = hkdf_sha256(b"", root, b"molty/1 confirm", 32)
    k_rcpt = hkdf_sha256(b"", root, b"molty/1 receipt", 32)
    k_sc = hkdf_sha256(b"", root, b"molty/1 sc", 32)
    k_notes = hkdf_sha256(b"", root, b"molty/1 notes", 32)
    check_eq("k_conf", k_conf.hex(), vec["k_conf"])
    check_eq("k_rcpt", k_rcpt.hex(), vec["k_rcpt"])
    check_eq("k_sc", k_sc.hex(), vec["k_sc"])
    check_eq("k_notes", k_notes.hex(), vec["k_notes"])

    crid = bytes.fromhex(vec["crid"])
    conf_tag = hmac.new(k_conf, b"molty/1 confirm" + h + crid, hashlib.sha256).digest()
    check_eq("confirm", b64url_encode(crid + conf_tag), vec["confirm"])

    rcpt_ok_tag = hmac.new(k_rcpt, b"molty/1 receipt" + h + crid + b"\x01" + kid, hashlib.sha256).digest()
    check_eq("receipt_ok", b64url_encode(b"\x01" + rcpt_ok_tag), vec["receipt_ok"])

    rcpt_rej_tag = hmac.new(k_rcpt, b"molty/1 receipt" + h + crid + b"\x00" + kid, hashlib.sha256).digest()
    check_eq("receipt_reject", b64url_encode(b"\x00" + rcpt_rej_tag), vec["receipt_reject"])

    # sc.get
    sc = bytes.fromhex(fx["sc"])
    q = bytes.fromhex(vec["sc_get"]["q_hex"])
    sc_t = hmac.new(
        k_sc,
        b"molty/1 sc" + bytes([len(device_id_bytes)]) + device_id_bytes + kid + q + sc,
        hashlib.sha256,
    ).digest()[:16]
    check_eq("sc_get.q", b64url_encode(q), vec["sc_get"]["q"])
    check_eq("sc_get.sc", b64url_encode(sc), vec["sc_get"]["sc"])
    check_eq("sc_get.t", b64url_encode(sc_t), vec["sc_get"]["t"])

    # Session keys
    k_a2d = hkdf_sha256(sc, root, b"molty/1 a2d", 32)
    k_d2a = hkdf_sha256(sc, root, b"molty/1 d2a", 32)
    check_eq("k_a2d", k_a2d.hex(), vec["session"]["k_a2d"])
    check_eq("k_d2a", k_d2a.hex(), vec["session"]["k_d2a"])

    # Blobs: verify k_msg, header, AD, padded plaintext and envelope lengths.
    for key, entry in vec["blobs"].items():
        n = bytes.fromhex(entry["n_hex"])
        rid = bytes.fromhex(entry["rid_hex"])
        name_bytes = entry["name"].encode("ascii")
        kind_byte = entry["kind_byte"]
        if key == "request":
            dir_byte = 0x01
            k_dir = k_a2d
            bind = b"\x00" * 16
            pt = pad64(canonical_json({"rid": b64url_encode(rid), "args": entry["args"]}))
        else:
            dir_byte = 0x02
            k_dir = k_d2a
            bind = rid
            pt = pad64(canonical_json(entry["data"]))

        k_msg = hkdf_sha256(n, k_dir, b"molty/1 msg", 32)
        header = bytes([0x01, kind_byte]) + kid + sc + n
        ad = (
            b"molty/1"
            + bytes([dir_byte, len(device_id_bytes)])
            + device_id_bytes
            + bytes([len(name_bytes)])
            + name_bytes
            + bind
            + header
        )
        check_eq(f"blobs.{key}.k_msg", k_msg.hex(), entry["k_msg"])
        check_eq(f"blobs.{key}.ad", ad.hex(), entry["ad"])
        check_eq(f"blobs.{key}.plaintext", pt.hex(), entry["plaintext"])
        raw_blob = b64url_decode(entry["blob"])
        check_eq(f"blobs.{key}.header", raw_blob[:42], header)
        check_eq(f"blobs.{key}.len", len(raw_blob), 42 + len(pt) + 16)

    # Notes record
    notes = vec["notes"]
    notes_n = bytes.fromhex(notes["n_hex"])
    notes_k_msg = hkdf_sha256(notes_n, k_notes, b"molty/1 msg", 32)
    notes_ad = b"molty/1 notes" + bytes([len(device_id_bytes)]) + device_id_bytes + kid
    notes_pt = pad64(canonical_json(notes["doc"]))
    check_eq("notes.k_msg", notes_k_msg.hex(), notes["k_msg"])
    check_eq("notes.ad", notes_ad.hex(), notes["ad"])
    check_eq("notes.plaintext", notes_pt.hex(), notes["plaintext"])
    raw_rec = b64url_decode(notes["record"])
    check_eq("notes.header", raw_rec[:17], b"\x01" + notes_n)
    check_eq("notes.len", len(raw_rec), 17 + len(notes_pt) + 16)

    # Canonical JSON edge-case vectors (UTF-8 key order, literal U+2028/U+2029, numbers)
    for i, entry in enumerate(vec["canonical_json"]):
        got_hex = canonical_json(entry["value"]).hex()
        check_eq(f"canonical_json[{i}]", got_hex, entry["hex"])

    print("verify_vectors.py: ok")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"verify_vectors.py: FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
