#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Independently recomputes every derivation AND AES-256-GCM ciphertext/tag
# (SHA-256, HMAC-SHA256, HKDF-SHA256, AES-256-GCM, ADs, headers, canonical JSON,
# padded plaintexts) in tools/e2e-fixture/vectors.json from
# tools/e2e-fixture/noise-nnpsk0.json and (h, k1, k2) using Python stdlib only.

import base64
import hashlib
import hmac
import json
import math
import pathlib
import struct
import sys

# ---- Minimal FIPS 197 AES-256 + NIST SP 800-38D GCM (Python stdlib only) ----

_SBOX = (
    0x63,0x7C,0x77,0x7B,0xF2,0x6B,0x6F,0xC5,0x30,0x01,0x67,0x2B,0xFE,0xD7,0xAB,0x76,
    0xCA,0x82,0xC9,0x7D,0xFA,0x59,0x47,0xF0,0xAD,0xD4,0xA2,0xAF,0x9C,0xA4,0x72,0xC0,
    0xB7,0xFD,0x93,0x26,0x36,0x3F,0xF7,0xCC,0x34,0xA5,0xE5,0xF1,0x71,0xD8,0x31,0x15,
    0x04,0xC7,0x23,0xC3,0x18,0x96,0x05,0x9A,0x07,0x12,0x80,0xE2,0xEB,0x27,0xB2,0x75,
    0x09,0x83,0x2C,0x1A,0x1B,0x6E,0x5A,0xA0,0x52,0x3B,0xD6,0xB3,0x29,0xE3,0x2F,0x84,
    0x53,0xD1,0x00,0xED,0x20,0xFC,0xB1,0x5B,0x6A,0xCB,0xBE,0x39,0x4A,0x4C,0x58,0xCF,
    0xD0,0xEF,0xAA,0xFB,0x43,0x4D,0x33,0x85,0x45,0xF9,0x02,0x7F,0x50,0x3C,0x9F,0xA8,
    0x51,0xA3,0x40,0x8F,0x92,0x9D,0x38,0xF5,0xBC,0xB6,0xDA,0x21,0x10,0xFF,0xF3,0xD2,
    0xCD,0x0C,0x13,0xEC,0x5F,0x97,0x44,0x17,0xC4,0xA7,0x7E,0x3D,0x64,0x5D,0x19,0x73,
    0x60,0x81,0x4F,0xDC,0x22,0x2A,0x90,0x88,0x46,0xEE,0xB8,0x14,0xDE,0x5E,0x0B,0xDB,
    0xE0,0x32,0x3A,0x0A,0x49,0x06,0x24,0x5C,0xC2,0xD3,0xAC,0x62,0x91,0x95,0xE4,0x79,
    0xE7,0xC8,0x37,0x6D,0x8D,0xD5,0x4E,0xA9,0x6C,0x56,0xF4,0xEA,0x65,0x7A,0xAE,0x08,
    0xBA,0x78,0x25,0x2E,0x1C,0xA6,0xB4,0xC6,0xE8,0xDD,0x74,0x1F,0x4B,0xBD,0x8B,0x8A,
    0x70,0x3E,0xB5,0x66,0x48,0x03,0xF6,0x0E,0x61,0x35,0x57,0xB9,0x86,0xC1,0x1D,0x9E,
    0xE1,0xF8,0x98,0x11,0x69,0xD9,0x8E,0x94,0x9B,0x1E,0x87,0xE9,0xCE,0x55,0x28,0xDF,
    0x8C,0xA1,0x89,0x0D,0xBF,0xE6,0x42,0x68,0x41,0x99,0x2D,0x0F,0xB0,0x54,0xBB,0x16,
)
_RCON = (0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40)


def _xtime(a: int) -> int:
    return ((a << 1) ^ 0x1B) & 0xFF if a & 0x80 else (a << 1)


def _aes256_expand_key(key: bytes) -> list[bytes]:
    assert len(key) == 32
    w = [list(key[i : i + 4]) for i in range(0, 32, 4)]
    for i in range(8, 60):
        t = list(w[i - 1])
        if i % 8 == 0:
            t = [_SBOX[t[1]] ^ _RCON[i // 8 - 1], _SBOX[t[2]], _SBOX[t[3]], _SBOX[t[0]]]
        elif i % 8 == 4:
            t = [_SBOX[b] for b in t]
        w.append([w[i - 8][j] ^ t[j] for j in range(4)])
    return [bytes(b for col in w[r * 4 : (r + 1) * 4] for b in col) for r in range(15)]


def _aes256_encrypt_block(rk: list[bytes], block: bytes) -> bytes:
    s = [block[i] ^ rk[0][i] for i in range(16)]
    for r in range(1, 15):
        s = [_SBOX[b] for b in s]
        s = [
            s[0], s[5], s[10], s[15],
            s[4], s[9], s[14], s[3],
            s[8], s[13], s[2], s[7],
            s[12], s[1], s[6], s[11],
        ]
        if r < 14:
            for c in range(0, 16, 4):
                a0, a1, a2, a3 = s[c], s[c + 1], s[c + 2], s[c + 3]
                t = a0 ^ a1 ^ a2 ^ a3
                s[c] = a0 ^ t ^ _xtime(a0 ^ a1)
                s[c + 1] = a1 ^ t ^ _xtime(a1 ^ a2)
                s[c + 2] = a2 ^ t ^ _xtime(a2 ^ a3)
                s[c + 3] = a3 ^ t ^ _xtime(a3 ^ a0)
        k = rk[r]
        s = [s[i] ^ k[i] for i in range(16)]
    return bytes(s)


def _gf_mul(x: int, y: int) -> int:
    z = 0
    v = y
    for i in range(127, -1, -1):
        if (x >> i) & 1:
            z ^= v
        v = (v >> 1) ^ (0xE1 << 120) if v & 1 else (v >> 1)
    return z


def _ghash(h_int: int, ad: bytes, ct: bytes) -> bytes:
    def _pad16(b: bytes) -> bytes:
        rem = len(b) % 16
        return b if rem == 0 else b + b"\x00" * (16 - rem)

    y = 0
    data = _pad16(ad) + _pad16(ct) + struct.pack(">QQ", len(ad) * 8, len(ct) * 8)
    for i in range(0, len(data), 16):
        y = _gf_mul(y ^ int.from_bytes(data[i : i + 16], "big"), h_int)
    return y.to_bytes(16, "big")


def aes256_gcm_seal(key: bytes, nonce: bytes, ad: bytes, plaintext: bytes) -> bytes:
    assert len(nonce) == 12
    rk = _aes256_expand_key(key)
    h_int = int.from_bytes(_aes256_encrypt_block(rk, b"\x00" * 16), "big")
    j0 = nonce + b"\x00\x00\x00\x01"
    s0 = _aes256_encrypt_block(rk, j0)
    ct = bytearray()
    ctr = 2
    for i in range(0, len(plaintext), 16):
        ks = _aes256_encrypt_block(rk, nonce + struct.pack(">I", ctr))
        ctr = (ctr + 1) & 0xFFFFFFFF
        chunk = plaintext[i : i + 16]
        ct.extend(a ^ b for a, b in zip(chunk, ks))
    ct_bytes = bytes(ct)
    gh = _ghash(h_int, ad, ct_bytes)
    tag = bytes(a ^ b for a, b in zip(s0, gh))
    return ct_bytes + tag


def aes256_gcm_open(key: bytes, nonce: bytes, ad: bytes, ct_and_tag: bytes) -> bytes:
    if len(ct_and_tag) < 16:
        raise ValueError("ciphertext too short")
    ct, tag = ct_and_tag[:-16], ct_and_tag[-16:]
    rk = _aes256_expand_key(key)
    h_int = int.from_bytes(_aes256_encrypt_block(rk, b"\x00" * 16), "big")
    j0 = nonce + b"\x00\x00\x00\x01"
    s0 = _aes256_encrypt_block(rk, j0)
    gh = _ghash(h_int, ad, ct)
    expected_tag = bytes(a ^ b for a, b in zip(s0, gh))
    if not hmac.compare_digest(tag, expected_tag):
        raise ValueError("AEAD tag mismatch")
    pt = bytearray()
    ctr = 2
    for i in range(0, len(ct), 16):
        ks = _aes256_encrypt_block(rk, nonce + struct.pack(">I", ctr))
        ctr = (ctr + 1) & 0xFFFFFFFF
        chunk = ct[i : i + 16]
        pt.extend(a ^ b for a, b in zip(chunk, ks))
    return bytes(pt)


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
    p = bytes.fromhex(fx["p"])

    # Independently verify Noise Split AES-256-GCM ciphertexts (counters 0 and 1).
    check_eq("noise.c1", aes256_gcm_seal(k1, b"\x00" * 4 + struct.pack(">Q", 0), b"", p).hex(), fx["c1"])
    check_eq("noise.c1_n1", aes256_gcm_seal(k1, b"\x00" * 4 + struct.pack(">Q", 1), b"", p).hex(), fx["c1_n1"])
    check_eq("noise.c2", aes256_gcm_seal(k2, b"\x00" * 4 + struct.pack(">Q", 0), b"", p).hex(), fx["c2"])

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
        want_ct = aes256_gcm_seal(k_msg, b"\x00" * 12, ad, pt)
        check_eq(f"blobs.{key}.ct_and_tag", raw_blob[42:], want_ct)
        check_eq(f"blobs.{key}.opened", aes256_gcm_open(k_msg, b"\x00" * 12, ad, raw_blob[42:]), pt)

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
    want_notes_ct = aes256_gcm_seal(notes_k_msg, b"\x00" * 12, notes_ad, notes_pt)
    check_eq("notes.ct_and_tag", raw_rec[17:], want_notes_ct)
    check_eq("notes.opened", aes256_gcm_open(notes_k_msg, b"\x00" * 12, notes_ad, raw_rec[17:]), notes_pt)

    # Built-in negative control: flipping one bit of the notes tag MUST fail authentication.
    tampered_notes = bytearray(raw_rec[17:])
    tampered_notes[-1] ^= 0x01
    try:
        aes256_gcm_open(notes_k_msg, b"\x00" * 12, notes_ad, bytes(tampered_notes))
    except ValueError:
        pass
    else:
        raise AssertionError("notes tag bit-flip negative control did not fail")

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
