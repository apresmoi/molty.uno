// SPDX-License-Identifier: MIT
// Molty end-to-end encryption agent library (Node built-ins only, node:crypto).
// Implements Noise_NNpsk0_25519_AESGCM_SHA256 (Noise rev 34), key derivations,
// canonical JSON, sealed traffic blobs, replay/subscription rules, sc.get,
// sealed notes records and parseCues.

import crypto from "node:crypto";

export const PROTOCOL_NAME = "Noise_NNpsk0_25519_AESGCM_SHA256";
export const BLOB_VERSION = 0x01;
export const NOTES_VERSION = 0x01;
export const NOTES_KEY = "sealed";
export const DIR_A2D = 0x01;
export const DIR_D2A = 0x02;
export const KIND_REQUEST = 0x01;
export const KIND_ACK = 0x02;
export const KIND_RESULT = 0x03;
export const KIND_EVENT = 0x04;
export const KIND_FINAL = 0x05;

export const KIND_NAMES = Object.freeze({
  [KIND_REQUEST]: "request",
  [KIND_ACK]: "ack",
  [KIND_RESULT]: "result",
  [KIND_EVENT]: "event",
  [KIND_FINAL]: "final",
});
const REPLY_KIND_MAP = new Map([
  ["ack", KIND_ACK],
  ["result", KIND_RESULT],
  ["event", KIND_EVENT],
  ["final", KIND_FINAL],
]);

export const PAD_BLOCK = 64;
export const BLOB_HEADER_BYTES = 42;
export const GCM_TAG_BYTES = 16;
export const BLOB_OVERHEAD = BLOB_HEADER_BYTES + GCM_TAG_BYTES; // 58
export const MAX_SEALED_PLAINTEXT = 33792; // 528 * 64
export const MAX_SEALED_BLOB = MAX_SEALED_PLAINTEXT + BLOB_OVERHEAD; // 33850

export const NOTES_HEADER_BYTES = 17;
export const NOTES_OVERHEAD = NOTES_HEADER_BYTES + GCM_TAG_BYTES; // 33
export const MAX_NOTES_PLAINTEXT = 6080; // 95 * 64
export const MAX_NOTES_RECORD = MAX_NOTES_PLAINTEXT + NOTES_OVERHEAD; // 6113

export const MAX_PRIVATE_SHOW_TEXT_BYTES = 4096;
export const MAX_SCENE_PARAMS_BYTES = 8192;
export const MAX_SCENE_TTL_S = 600;
export const MAX_ASK_OPTIONS = 5;
export const MAX_ASK_TITLE = 40;
export const MAX_ASK_TIMEOUT_S = 120;
export const MAX_PROGRESS_STEP = 80;
export const MAX_MOOD_HOLD_S = 3600;
export const MAX_BUZZ_SEGS = 8;
export const MAX_BUZZ_MS = 2000;
export const MAX_RHYTHMS = 96;
export const MAX_RHYTHM_BYTES = 32768;
export const MAX_RHYTHM_REGIONS = 16;
export const RHYTHM_SYNC_MS = 250;
export const MAX_WAVE_KINDS = 32;
export const MAX_WAVE_BYTES = 8192;
export const MAX_PKG_BYTES = 262144;
export const MAX_PKG_URL_BYTES = 383;
export const PKG_URL_PREFIX = "https://raw.githubusercontent.com/";
export const MAX_SAFE_JSON_INT = Number.MAX_SAFE_INTEGER; // 9007199254740991
export const MAX_JSON_DEPTH = 64;
export const SC_QUERY_TIMEOUT_MS = 10_000;
export const SC_FRESH_MS = 4 * 60 * 1000;
export const REPLAY_SET_MAX = 128;
export const MAX_SAY_MARKS = 16;

export const READ_COMMANDS = Object.freeze(new Set(["status", "creature.list", "pkg.list", "imu"]));
export const PRIVATE_SEALED_COMMANDS = Object.freeze(
  new Set([
    "show", "ask", "progress", "mood", "act", "buzz", "volume", "gestures",
    "scene.play", "scene.queue", "scene.clear", "creature.select", "creature.list",
    "rhythm.play", "rhythm.set", "rhythm.stop", "wave.play", "wave.set", "wave.stop",
    "pkg.install", "pkg.remove", "pkg.list", "status", "imu", "unpair",
  ]),
);
export const PRIVATE_UNSEALED_COMMANDS = Object.freeze(
  new Set(["status", "mood", "act", "progress", "scene.clear", "sc.get"]),
);
export const MOODS = Object.freeze([
  "idle", "listening", "thinking", "speaking", "happy", "sleepy", "surprised", "working",
]);
export const ACTIONS = Object.freeze([
  "wiggle", "nod", "shake_head", "bounce", "peek", "glance_left", "glance_right",
  "blink", "wobble", "stretch", "look_up", "yawn", "inspect", "paddle",
]);

const ZERO_ARG_COMMANDS = new Set([
  "status", "creature.list", "pkg.list", "imu", "scene.clear", "rhythm.stop", "wave.stop", "unpair",
]);
const INSTALL_END_STATES = new Set(["installed", "declined", "failed"]);
const SUBSCRIPTION_END_STATES = new Set(["done", "replaced", "cleared"]);
const ANSWER_REASONS = new Set(["timeout", "cancelled"]);
const MOOD_SET = new Set(MOODS);
const CUE_NAMES = new Set([...MOODS, ...ACTIONS]);
const COLOR_NAMES = new Set(["green", "red", "amber", "blue", "violet", "pink", "cyan", "white"]);
const GESTURE_INPUTS = new Set(["tap", "double_tap", "button_accept", "button_reject"]);
const GESTURE_ACTIONS = new Set(["none", "talk", "event", "stop", "screen", "hold"]);
const SHOW_KEYS = new Set(["text", "marks", "wpm"]);
const ASK_KEYS = new Set(["options", "title", "colors", "timeout_s", "timeout_ms"]);
const ASK_OPT_KEYS = new Set(["label", "color"]);
const SCENE_KEYS = new Set(["pkg", "layout", "params", "ttl_s"]);
const PROGRESS_KEYS = new Set(["pct", "step", "done"]);
const MOOD_KEYS = new Set(["mood", "hold_s"]);
const ACT_KEYS = new Set(["action"]);
const BUZZ_KEYS = new Set(["pattern", "ms", "strength"]);
const VOLUME_KEYS = new Set(["volume"]);
const GESTURES_KEYS = new Set(["bindings"]);
const ID_KEYS = new Set(["id"]);
const RHYTHM_PLAY_KEYS = new Set(["rhythms", "regions", "pick", "bpm", "mute", "buzz", "paused", "sync"]);
const RHYTHM_SET_KEYS = new Set(["bpm", "pick", "mute", "next", "buzz", "paused", "sync"]);
const WAVE_PLAY_KEYS = new Set(["chords", "pick", "note", "midi", "hz", "tuning", "paused", "mute"]);
const WAVE_SET_KEYS = new Set(["midi", "hz", "octave", "count", "note", "pick", "tuning", "mute", "paused"]);
const PKG_INSTALL_KEYS = new Set(["id", "url", "sha256", "size", "name"]);
const EMPTY_KEYS = new Set();

const ZERO_NONCE_12 = Buffer.alloc(12);
const ZERO_BIND_16 = Buffer.alloc(16);
const EMPTY_BUF = Buffer.alloc(0);
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

const INVITE_PREFIX = "mi1.";
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const HEX_KID_RE = /^[0-9a-f]{16}$/;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/;
const PKG_ID_RE = /^[a-z0-9-]{1,32}$/;
const GESTURE_RE = /^[a-z][a-z0-9_]{0,23}$/;
const BUZZ_NAME_RE = /^[a-z][a-z0-9_]{0,15}$/;
const RHYTHM_LAYER_RE = /^[a-z][a-z0-9-]{0,15}$/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ascii = (s) => Buffer.from(s, "ascii");

let trafficSealObserver = null;

export class SealError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "SealError";
    this.code = code;
  }
}

export function zeroize(buf) {
  if (buf && typeof buf.fill === "function") buf.fill(0);
}

export function b64urlEncode(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

export function b64urlDecode(text, code = "bad_seal") {
  if (typeof text !== "string" || text.length === 0 || !B64URL_RE.test(text)) {
    throw new SealError(code, "invalid base64url");
  }
  const buf = Buffer.from(text, "base64url");
  if (buf.toString("base64url") !== text) throw new SealError(code, "non-canonical base64url");
  return buf;
}

function asBytes(value, expectedLen, code) {
  let buf;
  if (Buffer.isBuffer(value)) buf = value;
  else if (value instanceof Uint8Array) buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  else if (typeof value === "string") buf = b64urlDecode(value, code);
  else throw new SealError(code, "invalid byte input");
  if (expectedLen !== undefined && buf.length !== expectedLen) {
    throw new SealError(code, `expected ${expectedLen} bytes, got ${buf.length}`);
  }
  return buf;
}

function pickRand(opt, len, code) {
  return opt !== undefined ? Buffer.from(asBytes(opt, len, code)) : crypto.randomBytes(len);
}

function kidToBytes(kid, code = "bad_seal") {
  if (Buffer.isBuffer(kid) || kid instanceof Uint8Array) {
    if (kid.length !== 8) throw new SealError(code, "kid must be 8 bytes");
    return Buffer.from(kid);
  }
  if (typeof kid === "string" && HEX_KID_RE.test(kid)) return Buffer.from(kid, "hex");
  throw new SealError(code, "invalid kid");
}

function validateAscii(value, field, code = "bad_seal") {
  if (typeof value !== "string" || value.length === 0 || value.length > 255) {
    throw new SealError(code, `invalid ${field}`);
  }
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 0 || c > 0x7f) throw new SealError(code, `${field} must be non-NUL ASCII`);
  }
  return ascii(value);
}

function validateAgentName(name) {
  if (typeof name !== "string" || name.length < 1 || name.length > 32) {
    throw new SealError("bad_invite", "agent name must be 1..32 printable ASCII characters");
  }
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) throw new SealError("bad_invite", "agent name must be printable ASCII");
  }
}

const isPlainObject = (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

// ---- Canonical JSON (UTF-8 key order, valid Unicode scalar strings, safe IEEE-754 numbers, depth & cycle limits) ----

function assertValidUnicode(s, code = "bad_seal") {
  if (LONE_SURROGATE_RE.test(s)) throw new SealError(code, "lone surrogate in JSON string");
}

const compareUtf8 = (a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

function encodeCanonical(value, depth, seen) {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (!Number.isFinite(value) || Math.abs(value) > MAX_SAFE_JSON_INT) {
      throw new SealError("bad_seal", "JSON number out of safe range");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (t === "string") {
    assertValidUnicode(value);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (depth + 1 > MAX_JSON_DEPTH) throw new SealError("bad_seal", "JSON nesting too deep");
    if (seen.has(value)) throw new SealError("bad_seal", "cyclic JSON array");
    seen.add(value);
    try {
      const parts = new Array(value.length);
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) throw new SealError("bad_seal", "sparse array not supported");
        parts[i] = encodeCanonical(value[i], depth + 1, seen);
      }
      return "[" + parts.join(",") + "]";
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainObject(value)) {
    if (depth + 1 > MAX_JSON_DEPTH) throw new SealError("bad_seal", "JSON nesting too deep");
    if (seen.has(value)) throw new SealError("bad_seal", "cyclic JSON object");
    seen.add(value);
    try {
      const keys = Object.keys(value).filter((k) => value[k] !== undefined);
      for (const k of keys) assertValidUnicode(k);
      keys.sort(compareUtf8);
      return "{" + keys.map((k) => JSON.stringify(k) + ":" + encodeCanonical(value[k], depth + 1, seen)).join(",") + "}";
    } finally {
      seen.delete(value);
    }
  }
  throw new SealError("bad_seal", "unsupported JSON value");
}

export function canonicalJson(value) {
  return encodeCanonical(value, 0, new Set());
}

// Strict RFC 8259 JSON parser: rejects leading UTF-8 BOM, lone surrogate escapes,
// duplicate object keys, depth > MAX_JSON_DEPTH, unsafe numbers and trailing data.
function parseStrictJson(bytes, code = "bad_seal") {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new SealError(code, "UTF-8 BOM not allowed in JSON");
  }
  let str;
  try {
    str = UTF8_DECODER.decode(bytes);
  } catch {
    throw new SealError(code, "invalid UTF-8 in JSON");
  }
  const len = str.length;
  let pos = 0;

  const skipWs = () => {
    while (pos < len) {
      const c = str.charCodeAt(pos);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
      else break;
    }
  };

  const readHex4 = () => {
    if (pos + 4 > len) throw new SealError(code, "truncated unicode escape");
    let v = 0;
    for (let i = 0; i < 4; i++) {
      const c = str.charCodeAt(pos++);
      v <<= 4;
      if (c >= 0x30 && c <= 0x39) v |= c - 0x30;
      else if (c >= 0x41 && c <= 0x46) v |= c - 0x37;
      else if (c >= 0x61 && c <= 0x66) v |= c - 0x57;
      else throw new SealError(code, "invalid unicode escape");
    }
    return v;
  };

  const parseString = () => {
    pos++; // skip opening '"'
    let out = "";
    let chunkStart = pos;
    while (pos < len) {
      const c = str.charCodeAt(pos);
      if (c === 0x22) {
        out += str.slice(chunkStart, pos);
        pos++;
        return out;
      }
      if (c < 0x20) throw new SealError(code, "unescaped control character in JSON string");
      if (c === 0x5c) {
        out += str.slice(chunkStart, pos);
        pos++;
        if (pos >= len) throw new SealError(code, "truncated JSON escape");
        const esc = str.charCodeAt(pos++);
        switch (esc) {
          case 0x22: out += '"'; break;
          case 0x5c: out += "\\"; break;
          case 0x2f: out += "/"; break;
          case 0x62: out += "\b"; break;
          case 0x66: out += "\f"; break;
          case 0x6e: out += "\n"; break;
          case 0x72: out += "\r"; break;
          case 0x74: out += "\t"; break;
          case 0x75: {
            const u = readHex4();
            if (u >= 0xdc00 && u <= 0xdfff) throw new SealError(code, "lone low surrogate in JSON");
            if (u >= 0xd800 && u <= 0xdbff) {
              if (pos + 2 > len || str.charCodeAt(pos) !== 0x5c || str.charCodeAt(pos + 1) !== 0x75) {
                throw new SealError(code, "lone high surrogate in JSON");
              }
              pos += 2;
              const lo = readHex4();
              if (lo < 0xdc00 || lo > 0xdfff) throw new SealError(code, "lone high surrogate in JSON");
              out += String.fromCharCode(u, lo);
            } else {
              out += String.fromCharCode(u);
            }
            break;
          }
          default:
            throw new SealError(code, "invalid JSON escape");
        }
        chunkStart = pos;
      } else {
        pos++;
      }
    }
    throw new SealError(code, "unterminated JSON string");
  };

  const parseNumber = () => {
    const start = pos;
    if (str.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) throw new SealError(code, "invalid JSON number");
    const first = str.charCodeAt(pos);
    if (first === 0x30) {
      pos++;
    } else if (first >= 0x31 && first <= 0x39) {
      pos++;
      while (pos < len && str.charCodeAt(pos) >= 0x30 && str.charCodeAt(pos) <= 0x39) pos++;
    } else {
      throw new SealError(code, "invalid JSON number");
    }
    let isFloat = false;
    if (pos < len && str.charCodeAt(pos) === 0x2e) {
      isFloat = true;
      pos++;
      if (pos >= len || str.charCodeAt(pos) < 0x30 || str.charCodeAt(pos) > 0x39) {
        throw new SealError(code, "invalid JSON fraction");
      }
      while (pos < len && str.charCodeAt(pos) >= 0x30 && str.charCodeAt(pos) <= 0x39) pos++;
    }
    if (pos < len && (str.charCodeAt(pos) === 0x65 || str.charCodeAt(pos) === 0x45)) {
      isFloat = true;
      pos++;
      if (pos < len && (str.charCodeAt(pos) === 0x2b || str.charCodeAt(pos) === 0x2d)) pos++;
      if (pos >= len || str.charCodeAt(pos) < 0x30 || str.charCodeAt(pos) > 0x39) {
        throw new SealError(code, "invalid JSON exponent");
      }
      while (pos < len && str.charCodeAt(pos) >= 0x30 && str.charCodeAt(pos) <= 0x39) pos++;
    }
    const raw = str.slice(start, pos);
    if (!isFloat) {
      const bi = BigInt(raw);
      if (bi < -9007199254740991n || bi > 9007199254740991n) {
        throw new SealError(code, "JSON integer out of safe range");
      }
      const n = Number(bi);
      return Object.is(n, -0) ? 0 : n;
    }
    const f = Number(raw);
    if (!Number.isFinite(f) || Math.abs(f) > MAX_SAFE_JSON_INT) {
      throw new SealError(code, "JSON number out of safe range");
    }
    return Object.is(f, -0) ? 0 : f;
  };

  const parseValue = (depth) => {
    skipWs();
    if (pos >= len) throw new SealError(code, "unexpected end of JSON");
    const c = str.charCodeAt(pos);
    if (c === 0x7b) {
      if (depth + 1 > MAX_JSON_DEPTH) throw new SealError(code, "JSON nesting too deep");
      pos++;
      skipWs();
      const obj = {};
      if (pos < len && str.charCodeAt(pos) === 0x7d) { pos++; return obj; }
      const keysSeen = new Set();
      for (;;) {
        skipWs();
        if (pos >= len || str.charCodeAt(pos) !== 0x22) throw new SealError(code, "expected JSON string key");
        const k = parseString();
        if (keysSeen.has(k)) throw new SealError(code, "duplicate JSON key");
        keysSeen.add(k);
        skipWs();
        if (pos >= len || str.charCodeAt(pos) !== 0x3a) throw new SealError(code, "expected ':' in JSON object");
        pos++;
        const v = parseValue(depth + 1);
        Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
        skipWs();
        if (pos >= len) throw new SealError(code, "unterminated JSON object");
        const sep = str.charCodeAt(pos++);
        if (sep === 0x7d) return obj;
        if (sep !== 0x2c) throw new SealError(code, "expected ',' or '}' in JSON object");
      }
    }
    if (c === 0x5b) {
      if (depth + 1 > MAX_JSON_DEPTH) throw new SealError(code, "JSON nesting too deep");
      pos++;
      skipWs();
      const arr = [];
      if (pos < len && str.charCodeAt(pos) === 0x5d) { pos++; return arr; }
      for (;;) {
        arr.push(parseValue(depth + 1));
        skipWs();
        if (pos >= len) throw new SealError(code, "unterminated JSON array");
        const sep = str.charCodeAt(pos++);
        if (sep === 0x5d) return arr;
        if (sep !== 0x2c) throw new SealError(code, "expected ',' or ']' in JSON array");
      }
    }
    if (c === 0x22) return parseString();
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return parseNumber();
    if (c === 0x74 && str.startsWith("true", pos)) { pos += 4; return true; }
    if (c === 0x66 && str.startsWith("false", pos)) { pos += 5; return false; }
    if (c === 0x6e && str.startsWith("null", pos)) { pos += 4; return null; }
    throw new SealError(code, "invalid JSON token");
  };

  const value = parseValue(0);
  skipWs();
  if (pos !== len) throw new SealError(code, "trailing data in JSON");
  return value;
}

function parseJsonObject(bytes, code = "bad_seal") {
  const parsed = parseStrictJson(bytes, code);
  if (!isPlainObject(parsed)) throw new SealError(code, "JSON must be an object");
  return parsed;
}

// ---- Primitives ----

function sha256(...parts) {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

function hmacSha256(key, ...parts) {
  const h = crypto.createHmac("sha256", key);
  for (const p of parts) h.update(p);
  return h.digest();
}

const hkdfSha256 = (salt, ikm, info, len = 32) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, len));
const constantTimeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

function isAllZero(buf) {
  let acc = 0;
  for (let i = 0; i < buf.length; i++) acc |= buf[i];
  return acc === 0;
}

function aesGcmEncrypt(key, nonce, ad, plaintext) {
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  if (ad && ad.length > 0) cipher.setAAD(ad);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function aesGcmDecrypt(key, nonce, ad, ctAndTag, errCode) {
  if (ctAndTag.length < GCM_TAG_BYTES) throw new SealError(errCode, "ciphertext too short");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  if (ad && ad.length > 0) decipher.setAAD(ad);
  decipher.setAuthTag(ctAndTag.subarray(ctAndTag.length - GCM_TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(ctAndTag.subarray(0, ctAndTag.length - GCM_TAG_BYTES)), decipher.final()]);
  } catch {
    throw new SealError(errCode, "AEAD verification failed");
  }
}

// ---- Invite, prologue & X25519 ----

export const formatInvite = (sBytes) => INVITE_PREFIX + b64urlEncode(asBytes(sBytes, 32, "bad_invite"));

export function parseInvite(invite) {
  if (typeof invite !== "string" || !invite.startsWith(INVITE_PREFIX)) {
    throw new SealError("bad_invite", "invite must start with mi1.");
  }
  const rest = invite.slice(INVITE_PREFIX.length);
  if (rest.length !== 43) throw new SealError("bad_invite", "invite secret must be 43 base64url chars");
  return asBytes(b64urlDecode(rest, "bad_invite"), 32, "bad_invite");
}

export const deriveInviteId = (sBytes) => sha256(ascii("molty/1 invite"), asBytes(sBytes, 32, "bad_invite")).subarray(0, 8);

export function buildPrologue(deviceId, inviteIdBytes) {
  const dev = validateAscii(deviceId, "device_id", "bad_invite");
  const inv = asBytes(inviteIdBytes, 8, "bad_invite");
  return Buffer.concat([ascii("molty-pair/1"), Buffer.from([0x00]), dev, Buffer.from([0x00]), inv]);
}

function importX25519PrivateKey(priv32) {
  const pkcs8 = Buffer.concat([X25519_PKCS8_PREFIX, priv32]);
  try {
    return crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  } finally {
    zeroize(pkcs8);
  }
}

export function x25519PublicKey(priv32) {
  const privKey = importX25519PrivateKey(asBytes(priv32, 32, "bad_invite"));
  const spki = crypto.createPublicKey(privKey).export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32));
}

export function x25519DH(priv32, pub32) {
  const privKey = importX25519PrivateKey(asBytes(priv32, 32, "bad_invite"));
  const pubKey = crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, asBytes(pub32, 32, "bad_invite")]),
    format: "der",
    type: "spki",
  });
  let shared;
  try {
    shared = crypto.diffieHellman({ privateKey: privKey, publicKey: pubKey });
  } catch {
    throw new SealError("bad_invite", "all-zero X25519 output");
  }
  if (shared.length !== 32 || isAllZero(shared)) {
    zeroize(shared);
    throw new SealError("bad_invite", "all-zero X25519 output");
  }
  return shared;
}

// ---- Noise_NNpsk0_25519_AESGCM_SHA256 (Noise rev 34, PSK-only) ----

function noiseHkdf(ck, ikm, numOutputs) {
  const tempKey = hmacSha256(ck, ikm);
  try {
    const out1 = hmacSha256(tempKey, Buffer.from([0x01]));
    const out2 = hmacSha256(tempKey, out1, Buffer.from([0x02]));
    return numOutputs === 2 ? [out1, out2] : [out1, out2, hmacSha256(tempKey, out2, Buffer.from([0x03]))];
  } finally {
    zeroize(tempKey);
  }
}

function noiseNonce(n) {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(BigInt(n), 4);
  return nonce;
}

const noiseAeadEncrypt = (key32, nonceU64, ad, plaintext) => aesGcmEncrypt(key32, noiseNonce(nonceU64), ad, plaintext);
const noiseAeadDecrypt = (key32, nonceU64, ad, ct) => aesGcmDecrypt(key32, noiseNonce(nonceU64), ad, ct, "bad_invite");
const mixHash = (hs, data) => { hs.h = sha256(hs.h, data); };

function mixKey(hs, ikm) {
  const [ck, tempK] = noiseHkdf(hs.ck, ikm, 2);
  zeroize(hs.ck);
  zeroize(hs.k);
  hs.ck = ck;
  hs.k = tempK;
  hs.n = 0;
}

function mixKeyAndHash(hs, ikm) {
  const [ck, tempH, tempK] = noiseHkdf(hs.ck, ikm, 3);
  zeroize(hs.ck);
  zeroize(hs.k);
  hs.ck = ck;
  mixHash(hs, tempH);
  zeroize(tempH);
  hs.k = tempK;
  hs.n = 0;
}

function encryptAndHash(hs, plaintext) {
  const ct = noiseAeadEncrypt(hs.k, hs.n++, hs.h, plaintext);
  mixHash(hs, ct);
  return ct;
}

function decryptAndHash(hs, ciphertext) {
  const pt = noiseAeadDecrypt(hs.k, hs.n++, hs.h, ciphertext);
  mixHash(hs, ciphertext);
  return pt;
}

function eraseNoiseState(hs) {
  if (!hs) return;
  zeroize(hs.ck);
  zeroize(hs.k);
  zeroize(hs.psk);
  zeroize(hs.ePriv);
}

function noiseInit(psk32, prologue) {
  const h = ascii(PROTOCOL_NAME); // 32 bytes
  const hs = {
    h,
    ck: Buffer.from(h),
    k: null,
    n: 0,
    psk: Buffer.from(asBytes(psk32, 32, "bad_invite")),
    ePriv: null,
    ePub: null,
    rePub: null,
  };
  mixHash(hs, Buffer.from(prologue));
  return hs;
}

function noiseWriteM1(hs, payloadBytes, ephemeralPrivOpt) {
  try {
    mixKeyAndHash(hs, hs.psk);
    hs.ePriv = pickRand(ephemeralPrivOpt, 32, "bad_invite");
    hs.ePub = x25519PublicKey(hs.ePriv);
    mixHash(hs, hs.ePub);
    mixKey(hs, hs.ePub);
    return Buffer.concat([hs.ePub, encryptAndHash(hs, Buffer.from(payloadBytes))]);
  } catch (err) {
    eraseNoiseState(hs);
    throw err;
  }
}

function noiseReadM1(hs, m1Bytes) {
  try {
    const m1 = Buffer.from(m1Bytes);
    if (m1.length < 32 + GCM_TAG_BYTES) throw new SealError("bad_invite", "m1 too short");
    mixKeyAndHash(hs, hs.psk);
    hs.rePub = Buffer.from(m1.subarray(0, 32));
    mixHash(hs, hs.rePub);
    mixKey(hs, hs.rePub);
    return decryptAndHash(hs, m1.subarray(32));
  } catch (err) {
    eraseNoiseState(hs);
    throw err;
  }
}

function noiseMixDH(hs, priv, pub) {
  const dh = x25519DH(priv, pub);
  try {
    mixKey(hs, dh);
  } finally {
    zeroize(dh);
  }
}

function noiseWriteM2(hs, payloadBytes, ephemeralPrivOpt) {
  try {
    hs.ePriv = pickRand(ephemeralPrivOpt, 32, "bad_invite");
    hs.ePub = x25519PublicKey(hs.ePriv);
    mixHash(hs, hs.ePub);
    mixKey(hs, hs.ePub);
    noiseMixDH(hs, hs.ePriv, hs.rePub);
    const ct = encryptAndHash(hs, Buffer.from(payloadBytes));
    const [k1, k2] = noiseHkdf(hs.ck, EMPTY_BUF, 2);
    return { m2: Buffer.concat([hs.ePub, ct]), h: Buffer.from(hs.h), k1, k2 };
  } finally {
    eraseNoiseState(hs);
  }
}

function noiseReadM2(hs, m2Bytes) {
  try {
    const m2 = Buffer.from(m2Bytes);
    if (m2.length < 32 + GCM_TAG_BYTES) throw new SealError("bad_invite", "m2 too short");
    hs.rePub = Buffer.from(m2.subarray(0, 32));
    mixHash(hs, hs.rePub);
    mixKey(hs, hs.rePub);
    noiseMixDH(hs, hs.ePriv, hs.rePub);
    const payload = decryptAndHash(hs, m2.subarray(32));
    const [k1, k2] = noiseHkdf(hs.ck, EMPTY_BUF, 2);
    return { payload, h: Buffer.from(hs.h), k1, k2 };
  } finally {
    eraseNoiseState(hs);
  }
}

// ---- Key derivations ----

export function deriveRootAndSubkeys(hBytes, k1Bytes, k2Bytes) {
  const h = asBytes(hBytes, 32, "bad_invite");
  const ikm = Buffer.concat([asBytes(k1Bytes, 32, "bad_invite"), asBytes(k2Bytes, 32, "bad_invite")]);
  const root = hkdfSha256(h, ikm, ascii("molty/1 root"));
  zeroize(ikm);
  const kid = sha256(ascii("molty/1 kid"), h).subarray(0, 8);
  return {
    root,
    kid,
    kidHex: kid.toString("hex"),
    kConf: hkdfSha256(EMPTY_BUF, root, ascii("molty/1 confirm")),
    kRcpt: hkdfSha256(EMPTY_BUF, root, ascii("molty/1 receipt")),
    kSc: hkdfSha256(EMPTY_BUF, root, ascii("molty/1 sc")),
    kNotes: hkdfSha256(EMPTY_BUF, root, ascii("molty/1 notes")),
  };
}

const deriveDirKey = (root, sc, dir) => hkdfSha256(sc, root, ascii(dir === DIR_A2D ? "molty/1 a2d" : "molty/1 d2a"));

export function deriveSessionKeys(rootBytes, scBytes) {
  const root = asBytes(rootBytes, 32, "bad_seal");
  const sc = asBytes(scBytes, 16, "bad_seal");
  return { kA2d: deriveDirKey(root, sc, DIR_A2D), kD2a: deriveDirKey(root, sc, DIR_D2A) };
}

export function deriveMessageKey(kDirBytes, nBytes) {
  return hkdfSha256(asBytes(nBytes, 16, "bad_seal"), asBytes(kDirBytes, 32, "bad_seal"), ascii("molty/1 msg"));
}

function deriveTrafficMsgKey(rootBytes, scBytes, dirByte, nBytes) {
  const kDir = deriveDirKey(rootBytes, scBytes, dirByte);
  try {
    return hkdfSha256(nBytes, kDir, ascii("molty/1 msg"));
  } finally {
    zeroize(kDir);
  }
}

function deriveNotesMsgKey(rootBytes, nBytes) {
  const kNotes = hkdfSha256(EMPTY_BUF, rootBytes, ascii("molty/1 notes"));
  try {
    return hkdfSha256(nBytes, kNotes, ascii("molty/1 msg"));
  } finally {
    zeroize(kNotes);
  }
}

const confirmTag = (kConf, h, crid) => hmacSha256(kConf, ascii("molty/1 confirm"), h, crid);
const receiptTag = (kRcpt, h, crid, dec, kid) => hmacSha256(kRcpt, ascii("molty/1 receipt"), h, crid, Buffer.from([dec]), kid);

// ---- Pairing (agent initiator & device responder) ----

function pairStartInternal(invite, deviceId, name, ephemeralPrivOpt) {
  const psk = parseInvite(invite);
  let hs = null;
  try {
    validateAscii(deviceId, "device_id", "bad_invite");
    validateAgentName(name);
    const inviteId = deriveInviteId(psk);
    hs = noiseInit(psk, buildPrologue(deviceId, inviteId));
    zeroize(psk);
    const m1 = noiseWriteM1(hs, Buffer.from(canonicalJson({ name }), "utf8"), ephemeralPrivOpt);
    const inviteIdHex = inviteId.toString("hex");
    return { state: { stage: "started", deviceId, name, inviteId: inviteIdHex, hs }, m1: b64urlEncode(m1), inviteId: inviteIdHex };
  } catch (err) {
    zeroize(psk);
    eraseNoiseState(hs);
    throw err;
  }
}

export const pairStart = (invite, deviceId, name) => pairStartInternal(invite, deviceId, name, undefined);

function pairOfferInternal(state, m2Input, cridOpt) {
  if (!state || state.stage !== "started" || !state.hs) throw new SealError("bad_invite", "invalid pairing state");
  const hs = state.hs;
  state.hs = null;
  state.stage = "failed";

  let k1, k2, derived;
  try {
    const out = noiseReadM2(hs, asBytes(m2Input, undefined, "bad_invite"));
    ({ k1, k2 } = out);
    const parsed = parseJsonObject(out.payload, "bad_invite");
    if (typeof parsed.sc !== "string") throw new SealError("bad_invite", "m2 payload missing sc");
    const scBytes = asBytes(b64urlDecode(parsed.sc, "bad_invite"), 16, "bad_invite");

    derived = deriveRootAndSubkeys(out.h, k1, k2);
    zeroize(derived.kSc);
    zeroize(derived.kNotes);

    const crid = pickRand(cridOpt, 16, "bad_invite");
    const tag = confirmTag(derived.kConf, out.h, crid);
    zeroize(derived.kConf);

    return {
      state: {
        stage: "offered", deviceId: state.deviceId, name: state.name,
        h: out.h, crid, kid: derived.kid, kidHex: derived.kidHex, root: derived.root, kRcpt: derived.kRcpt,
      },
      confirm: b64urlEncode(Buffer.concat([crid, tag])),
      sc: b64urlEncode(scBytes),
    };
  } catch (err) {
    if (derived) for (const b of [derived.root, derived.kConf, derived.kRcpt, derived.kSc, derived.kNotes]) zeroize(b);
    throw err;
  } finally {
    eraseNoiseState(hs);
    zeroize(k1);
    zeroize(k2);
  }
}

export const pairOffer = (state, m2Input) => pairOfferInternal(state, m2Input, undefined);

export function pairFinish(state, receiptInput, opts = {}) {
  if (!state || state.stage !== "offered" || !state.kRcpt || !state.root) {
    throw new SealError("not_confirmed", "invalid pairing state");
  }
  if (!receiptInput) throw new SealError("not_confirmed", "missing receipt");
  let raw;
  try {
    raw = asBytes(receiptInput, 33, "not_confirmed");
  } catch {
    throw new SealError("not_confirmed", "malformed receipt");
  }
  if (raw[0] !== 0x01) throw new SealError("not_confirmed", "pairing rejected or invalid decision");
  const expected = receiptTag(state.kRcpt, state.h, state.crid, 0x01, state.kid);
  const ok = constantTimeEqual(raw.subarray(1), expected);
  zeroize(expected);
  if (!ok) throw new SealError("not_confirmed", "invalid receipt tag");

  const link = {
    v: 1, device_id: state.deviceId, kid: state.kidHex, root: b64urlEncode(state.root),
    name: state.name, paired_at: opts.pairedAt ?? new Date().toISOString(),
  };
  if (opts.relay) link.relay = opts.relay;
  for (const b of [state.kRcpt, state.h, state.crid, state.root]) zeroize(b);
  state.stage = "finished";
  return link;
}

function responderAcceptInternal(invite, deviceId, m1Input, scInput, ephemeralPrivOpt) {
  const psk = parseInvite(invite);
  let hs = null, k1, k2;
  try {
    validateAscii(deviceId, "device_id", "bad_invite");
    const scBytes = asBytes(scInput, 16, "bad_invite");
    hs = noiseInit(psk, buildPrologue(deviceId, deriveInviteId(psk)));
    zeroize(psk);

    const parsed1 = parseJsonObject(noiseReadM1(hs, asBytes(m1Input, undefined, "bad_invite")), "bad_invite");
    if (typeof parsed1.name !== "string") throw new SealError("bad_invite", "m1 missing name");
    validateAgentName(parsed1.name);

    const out = noiseWriteM2(hs, Buffer.from(canonicalJson({ sc: b64urlEncode(scBytes) }), "utf8"), ephemeralPrivOpt);
    ({ k1, k2 } = out);
    const derived = deriveRootAndSubkeys(out.h, k1, k2);
    zeroize(derived.kSc);
    zeroize(derived.kNotes);

    return {
      state: {
        stage: "offered", deviceId, name: parsed1.name, h: out.h, kid: derived.kid,
        kidHex: derived.kidHex, root: derived.root, kConf: derived.kConf, kRcpt: derived.kRcpt, crid: null,
      },
      name: parsed1.name,
      m2: b64urlEncode(out.m2),
    };
  } finally {
    zeroize(psk);
    eraseNoiseState(hs);
    zeroize(k1);
    zeroize(k2);
  }
}

export const responderAccept = (invite, deviceId, m1Input, scInput) =>
  responderAcceptInternal(invite, deviceId, m1Input, scInput, undefined);

export function responderVerifyConfirm(state, confirmInput) {
  if (!state || state.stage !== "offered" || !state.kConf) throw new SealError("bad_seal", "invalid responder state");
  const raw = asBytes(confirmInput, 48, "bad_seal");
  const crid = Buffer.from(raw.subarray(0, 16));
  const expected = confirmTag(state.kConf, state.h, crid);
  const ok = constantTimeEqual(raw.subarray(16), expected);
  zeroize(expected);
  if (!ok) throw new SealError("bad_seal", "invalid confirm tag");
  state.crid = crid;
  zeroize(state.kConf);
  state.stage = "confirmed";
  return true;
}

export function responderReceipt(state, approved) {
  if (typeof approved !== "boolean") throw new SealError("bad_seal", "approved must be a boolean");
  if (!state || state.stage !== "confirmed" || !state.crid || !state.kRcpt) {
    throw new SealError("bad_seal", "responder not confirmed");
  }
  const decision = approved ? 0x01 : 0x00;
  const tag = receiptTag(state.kRcpt, state.h, state.crid, decision, state.kid);
  const out = b64urlEncode(Buffer.concat([Buffer.from([decision]), tag]));
  for (const b of [state.kRcpt, state.h, state.crid]) zeroize(b);
  if (!approved) zeroize(state.root);
  state.stage = "done";
  return out;
}

// ---- sc.get ----

function parseLink(link, code = "bad_seal") {
  if (!isPlainObject(link)) throw new SealError(code, "invalid link");
  const deviceIdBytes = validateAscii(link.device_id, "device_id", code);
  const kidBytes = kidToBytes(link.kid, code);
  const rootBytes = asBytes(link.root, 32, code);
  return { deviceIdBytes, kidBytes, kidHex: kidBytes.toString("hex"), rootBytes };
}

function scMac(kSc, deviceIdBytes, kidBytes, qBytes, scBytes) {
  return hmacSha256(kSc, ascii("molty/1 sc"), Buffer.from([deviceIdBytes.length]), deviceIdBytes, kidBytes, qBytes, scBytes).subarray(0, 16);
}

function scQueryInternal(link, qOpt, nowOpt) {
  const { kidHex } = parseLink(link, "bad_seal");
  const at = nowOpt ?? Date.now();
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) throw new SealError("bad_seal", "invalid query timestamp");
  return { kid: kidHex, q: b64urlEncode(pickRand(qOpt, 16, "bad_seal")), at };
}

export const scQuery = (link, opts = {}) => scQueryInternal(link, undefined, opts.now);

export function scAnswer(link, qInput, scInput) {
  const { deviceIdBytes, kidBytes, rootBytes } = parseLink(link, "bad_seal");
  const qBytes = asBytes(qInput, 16, "bad_seal");
  const scBytes = asBytes(scInput, 16, "bad_seal");
  const kSc = hkdfSha256(EMPTY_BUF, rootBytes, ascii("molty/1 sc"));
  const t = scMac(kSc, deviceIdBytes, kidBytes, qBytes, scBytes);
  zeroize(kSc);
  return { sc: b64urlEncode(scBytes), t: b64urlEncode(t) };
}

export function scVerify(link, query, reply, opts = {}) {
  const { deviceIdBytes, kidBytes, kidHex, rootBytes } = parseLink(link, "bad_seal");
  if (!isPlainObject(query) || typeof query.at !== "number" || !Number.isFinite(query.at) || query.at <= 0) {
    throw new SealError("bad_seal", "sc.get query missing valid timestamp");
  }
  if (query.kid !== undefined && query.kid !== kidHex) throw new SealError("bad_seal", "sc.get query kid mismatch");
  const qBytes = asBytes(query.q, 16, "bad_seal");
  if (!isPlainObject(reply)) throw new SealError("bad_seal", "invalid sc.get reply");
  const scBytes = asBytes(reply.sc, 16, "bad_seal");
  const tBytes = asBytes(reply.t, 16, "bad_seal");

  const now = opts.now ?? Date.now();
  if (typeof now !== "number" || !Number.isFinite(now) || now < query.at || now - query.at > SC_QUERY_TIMEOUT_MS) {
    throw new SealError("bad_seal", "sc.get reply expired");
  }

  const kSc = hkdfSha256(EMPTY_BUF, rootBytes, ascii("molty/1 sc"));
  const expected = scMac(kSc, deviceIdBytes, kidBytes, qBytes, scBytes);
  zeroize(kSc);
  const ok = constantTimeEqual(tBytes, expected);
  zeroize(expected);
  if (!ok) throw new SealError("bad_seal", "invalid sc.get tag");
  return b64urlEncode(scBytes);
}

export function scIsFresh(verifiedAtMs, nowMs = Date.now()) {
  if (typeof verifiedAtMs !== "number" || !Number.isFinite(verifiedAtMs) || verifiedAtMs <= 0) return false;
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return false;
  const age = nowMs - verifiedAtMs;
  return age >= 0 && age < SC_FRESH_MS;
}

// ---- Padding, sealed blobs & sealed notes ----

function padPlaintext(jsonBytes, maxPadded) {
  if (jsonBytes.length === 0) throw new SealError("bad_seal", "empty plaintext");
  const paddedLen = Math.ceil(jsonBytes.length / PAD_BLOCK) * PAD_BLOCK;
  if (paddedLen > maxPadded) throw new SealError("too_large", `padded plaintext ${paddedLen} exceeds ${maxPadded}`);
  const out = Buffer.alloc(paddedLen);
  jsonBytes.copy(out);
  return out;
}

function unpadPlaintext(padded, maxPadded) {
  if (padded.length === 0 || padded.length > maxPadded || padded.length % PAD_BLOCK !== 0) {
    throw new SealError("bad_seal", "invalid padded length");
  }
  let end = padded.length;
  while (end > 0 && padded[end - 1] === 0x00) end--;
  if (end === 0 || padded.length - end >= PAD_BLOCK) throw new SealError("bad_seal", "invalid zero padding");
  for (let i = 0; i < end; i++) if (padded[i] === 0x00) throw new SealError("bad_seal", "embedded NUL byte");
  return parseJsonObject(padded.subarray(0, end), "bad_seal");
}

function trafficGcmEncrypt(kMsg, ad, padded, context) {
  if (trafficSealObserver) trafficSealObserver(context);
  return aesGcmEncrypt(kMsg, ZERO_NONCE_12, ad, padded);
}

export const buildBlobHeader = (kindByte, kidBytes, scBytes, nBytes) =>
  Buffer.concat([Buffer.from([BLOB_VERSION, kindByte]), kidBytes, scBytes, nBytes]);

export const buildBlobAd = (dirByte, deviceIdBytes, nameBytes, bindBytes, headerBytes) =>
  Buffer.concat([
    ascii("molty/1"), Buffer.from([dirByte, deviceIdBytes.length]), deviceIdBytes,
    Buffer.from([nameBytes.length]), nameBytes, bindBytes, headerBytes,
  ]);

export const buildNotesAd = (deviceIdBytes, kidBytes) =>
  Buffer.concat([ascii("molty/1 notes"), Buffer.from([deviceIdBytes.length]), deviceIdBytes, kidBytes]);

function sealWithDir(link, scInput, dirByte, kindByte, name, bindBytes, payloadObj, nOpt) {
  const { deviceIdBytes, kidBytes, rootBytes } = parseLink(link, "bad_seal");
  const scBytes = asBytes(scInput, 16, "bad_seal");
  const nameBytes = validateAscii(name, "name", "bad_seal");
  const padded = padPlaintext(Buffer.from(canonicalJson(payloadObj), "utf8"), MAX_SEALED_PLAINTEXT);
  const nBytes = pickRand(nOpt, 16, "bad_seal");
  const header = buildBlobHeader(kindByte, kidBytes, scBytes, nBytes);
  const kMsg = deriveTrafficMsgKey(rootBytes, scBytes, dirByte, nBytes);
  try {
    const ad = buildBlobAd(dirByte, deviceIdBytes, nameBytes, bindBytes, header);
    return b64urlEncode(Buffer.concat([header, trafficGcmEncrypt(kMsg, ad, padded, { dir: dirByte, kind: kindByte, name })]));
  } finally {
    zeroize(kMsg);
  }
}

function openWithDir(link, expectedDir, name, blobInput, bindBytes) {
  const { deviceIdBytes, kidBytes, rootBytes } = parseLink(link, "bad_seal");
  const nameBytes = validateAscii(name, "name", "bad_seal");
  const raw = asBytes(blobInput, undefined, "bad_seal");
  if (raw.length < BLOB_OVERHEAD + PAD_BLOCK || raw.length > MAX_SEALED_BLOB || (raw.length - BLOB_OVERHEAD) % PAD_BLOCK !== 0) {
    throw new SealError("bad_seal", "invalid blob length");
  }
  const header = raw.subarray(0, BLOB_HEADER_BYTES);
  const kindByte = header[1];
  if (header[0] !== BLOB_VERSION) throw new SealError("bad_seal", "unsupported blob version");
  if (expectedDir === DIR_A2D ? kindByte !== KIND_REQUEST : kindByte < KIND_ACK || kindByte > KIND_FINAL) {
    throw new SealError("bad_seal", "invalid blob kind");
  }
  if (!constantTimeEqual(header.subarray(2, 10), kidBytes)) throw new SealError("bad_seal", "kid mismatch");
  const scBytes = header.subarray(10, 26);
  const kMsg = deriveTrafficMsgKey(rootBytes, scBytes, expectedDir, header.subarray(26, 42));
  let padded;
  try {
    const ad = buildBlobAd(expectedDir, deviceIdBytes, nameBytes, bindBytes, header);
    padded = aesGcmDecrypt(kMsg, ZERO_NONCE_12, ad, raw.subarray(BLOB_HEADER_BYTES), "bad_seal");
  } finally {
    zeroize(kMsg);
  }
  return { kind: KIND_NAMES[kindByte], kindByte, sc: b64urlEncode(scBytes), data: unpadPlaintext(padded, MAX_SEALED_PLAINTEXT) };
}

function sealRequestInternal(link, sc, name, args = {}, ridOpt, nOpt) {
  if (!isPlainObject(args)) throw new SealError("bad_seal", "args must be an object");
  const rid = b64urlEncode(pickRand(ridOpt, 16, "bad_seal"));
  return { blob: sealWithDir(link, sc, DIR_A2D, KIND_REQUEST, name, ZERO_BIND_16, { rid, args }, nOpt), rid };
}

export const seal = (link, sc, name, args = {}) => sealRequestInternal(link, sc, name, args, undefined, undefined);
export const open = (link, name, blob, rid) => openWithDir(link, DIR_D2A, name, blob, asBytes(rid, 16, "bad_seal"));

export function openRequest(link, name, blob) {
  const opened = openWithDir(link, DIR_A2D, name, blob, ZERO_BIND_16);
  if (typeof opened.data.rid !== "string" || !isPlainObject(opened.data.args)) {
    throw new SealError("bad_seal", "invalid request plaintext");
  }
  if (b64urlDecode(opened.data.rid, "bad_seal").length !== 16) throw new SealError("bad_seal", "request rid must be 16 bytes");
  return { kind: opened.kind, kindByte: opened.kindByte, sc: opened.sc, rid: opened.data.rid, args: opened.data.args };
}

function resolveReplyKind(kind) {
  if (typeof kind === "string") {
    const b = REPLY_KIND_MAP.get(kind);
    if (b !== undefined) return b;
    throw new SealError("bad_seal", "invalid reply kind");
  }
  if (typeof kind === "number" && Number.isInteger(kind) && kind >= KIND_ACK && kind <= KIND_FINAL) {
    return kind;
  }
  throw new SealError("bad_seal", "invalid reply kind");
}

function sealReplyInternal(link, sc, kind, name, rid, data, nOpt) {
  const kindByte = resolveReplyKind(kind);
  if (!isPlainObject(data)) throw new SealError("bad_seal", "reply data must be an object");
  return { blob: sealWithDir(link, sc, DIR_D2A, kindByte, name, asBytes(rid, 16, "bad_seal"), data, nOpt) };
}

export const sealReply = (link, sc, kind, name, rid, data) => sealReplyInternal(link, sc, kind, name, rid, data, undefined);

function notesSealInternal(link, doc, nOpt) {
  const { deviceIdBytes, kidBytes, rootBytes } = parseLink(link, "bad_seal");
  if (!isPlainObject(doc)) throw new SealError("bad_seal", "notes doc must be an object");
  const padded = padPlaintext(Buffer.from(canonicalJson(doc), "utf8"), MAX_NOTES_PLAINTEXT);
  const nBytes = pickRand(nOpt, 16, "bad_seal");
  const kMsg = deriveNotesMsgKey(rootBytes, nBytes);
  try {
    const ct = trafficGcmEncrypt(kMsg, buildNotesAd(deviceIdBytes, kidBytes), padded, { dir: DIR_A2D, kind: 0, name: "notes" });
    return b64urlEncode(Buffer.concat([Buffer.from([NOTES_VERSION]), nBytes, ct]));
  } finally {
    zeroize(kMsg);
  }
}

export const notesSeal = (link, doc) => notesSealInternal(link, doc, undefined);

export function notesOpen(link, recordInput) {
  const { deviceIdBytes, kidBytes, rootBytes } = parseLink(link, "bad_seal");
  const raw = asBytes(recordInput, undefined, "bad_seal");
  if (raw.length < NOTES_OVERHEAD + PAD_BLOCK || raw.length > MAX_NOTES_RECORD || (raw.length - NOTES_OVERHEAD) % PAD_BLOCK !== 0) {
    throw new SealError("bad_seal", "invalid notes record length");
  }
  if (raw[0] !== NOTES_VERSION) throw new SealError("bad_seal", "unsupported notes version");
  const kMsg = deriveNotesMsgKey(rootBytes, raw.subarray(1, 17));
  let padded;
  try {
    padded = aesGcmDecrypt(kMsg, ZERO_NONCE_12, buildNotesAd(deviceIdBytes, kidBytes), raw.subarray(17), "bad_seal");
  } finally {
    zeroize(kMsg);
  }
  return unpadPlaintext(padded, MAX_NOTES_PLAINTEXT);
}

// ---- Private client command validation, replay, retry, completion and subscriptions ----

export const isMutation = (name) => !READ_COMMANDS.has(name);
export const isPrivateAllowed = (name) => PRIVATE_SEALED_COMMANDS.has(name);
export const layoutHasAtlasItem = (layout) =>
  isPlainObject(layout) && Array.isArray(layout.items) && layout.items.some((it) => isPlainObject(it) && it.k === "atlas");

function assertOnlyKeys(obj, allowed) {
  for (const k of Object.keys(obj)) {
    if (obj[k] !== undefined && !allowed.has(k)) throw new SealError("bad_seal", `unknown argument ${k}`);
  }
}

function assertIntRange(v, min, max, label) {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new SealError("bad_seal", `${label} must be an integer ${min}..${max}`);
  }
  return v;
}

function assertFiniteRange(v, min, max, label) {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
    throw new SealError("bad_seal", `${label} must be a number ${min}..${max}`);
  }
  return v;
}

function assertColor(v, label) {
  if (typeof v !== "string") throw new SealError("bad_seal", `invalid ${label}`);
  const s = v.trim().toLowerCase();
  if (!COLOR_NAMES.has(s) && !HEX_COLOR_RE.test(s)) throw new SealError("bad_seal", `invalid ${label}`);
}

function askLabelMax(count) {
  return count <= 2 ? 14 : count === 3 ? 10 : 8;
}

function extractAskLabels(args) {
  const opts = args.options;
  if (!Array.isArray(opts) || opts.length < 1 || opts.length > MAX_ASK_OPTIONS) {
    throw new SealError("bad_seal", `ask.options must be 1..${MAX_ASK_OPTIONS} items`);
  }
  const maxLen = askLabelMax(opts.length);
  const seen = new Set();
  const labels = [];
  for (let i = 0; i < opts.length; i++) {
    const item = opts[i];
    let raw = item;
    if (isPlainObject(item)) {
      assertOnlyKeys(item, ASK_OPT_KEYS);
      raw = item.label;
      if (item.color !== undefined) assertColor(item.color, `options[${i}].color`);
    }
    if (typeof raw !== "string") throw new SealError("bad_seal", `options[${i}] must be a label`);
    const label = raw.trim();
    if (label.length < 1 || label.length > maxLen || !PRINTABLE_ASCII_RE.test(label)) {
      throw new SealError("bad_seal", `options[${i}] label invalid`);
    }
    const lower = label.toLowerCase();
    if (seen.has(lower)) throw new SealError("bad_seal", "ask.options must be unique");
    seen.add(lower);
    labels.push(label);
  }
  return labels;
}

function isPkgInstallUrlOk(url) {
  if (typeof url !== "string" || url.length === 0 || url.includes("\u0000") || Buffer.byteLength(url, "utf8") > MAX_PKG_URL_BYTES) {
    return false;
  }
  if (!url.startsWith(PKG_URL_PREFIX)) return false;
  const rest = url.slice(PKG_URL_PREFIX.length);
  if (/[^A-Za-z0-9._/-]/.test(rest) || rest.includes("..")) return false;
  const segs = rest.split("/");
  return segs.length >= 4 && segs.every((s) => s.length > 0 && s !== ".") && segs[segs.length - 1].endsWith(".json");
}

function validateWaveCommon(args, maxKinds, allowExtraPitch) {
  if (args.note !== undefined) assertIntRange(args.note, 0, 11, "wave.note");
  if (args.pick !== undefined) assertIntRange(args.pick, 0, maxKinds - 1, "wave.pick");
  const pitchKeys = allowExtraPitch ? ["midi", "hz", "octave", "count"] : ["midi", "hz"];
  if (pitchKeys.filter((k) => args[k] !== undefined).length > 1) {
    throw new SealError("bad_seal", "wave pitch fields are mutually exclusive");
  }
  if (args.midi !== undefined) assertFiniteRange(args.midi, -36, 127, "wave.midi");
  if (args.hz !== undefined) assertFiniteRange(args.hz, 1, 5760, "wave.hz");
  if (args.tuning !== undefined && args.tuning !== "just" && args.tuning !== "equal") {
    throw new SealError("bad_seal", "wave.tuning must be just or equal");
  }
  if (args.mute !== undefined) {
    if (!Array.isArray(args.mute) || args.mute.length > 5) throw new SealError("bad_seal", "invalid wave.mute");
    for (const v of args.mute) assertIntRange(v, 1, 5, "wave.mute");
  }
  if (args.paused !== undefined && typeof args.paused !== "boolean") throw new SealError("bad_seal", "wave.paused must be a boolean");
}

function validateRhythmCommon(args) {
  if (args.sync !== undefined) assertIntRange(args.sync, -RHYTHM_SYNC_MS, RHYTHM_SYNC_MS, "rhythm.sync");
  if (args.mute !== undefined) {
    if (!Array.isArray(args.mute) || args.mute.length > 4 || !args.mute.every((x) => typeof x === "string" && RHYTHM_LAYER_RE.test(x))) {
      throw new SealError("bad_seal", "invalid rhythm.mute");
    }
  }
  if (args.buzz !== undefined && typeof args.buzz !== "boolean") throw new SealError("bad_seal", "rhythm.buzz must be a boolean");
  if (args.paused !== undefined && typeof args.paused !== "boolean") throw new SealError("bad_seal", "rhythm.paused must be a boolean");
}

export function validatePrivateCommand(name, args = {}, opts = {}) {
  if (!isPrivateAllowed(name)) throw new SealError("private_mode", `command ${name} is not allowed in private mode`);
  if (!isPlainObject(args)) throw new SealError("bad_seal", "args must be an object");
  if (ZERO_ARG_COMMANDS.has(name)) {
    assertOnlyKeys(args, EMPTY_KEYS);
    return;
  }
  switch (name) {
    case "show": {
      assertOnlyKeys(args, SHOW_KEYS);
      if (typeof args.text !== "string" || args.text.length === 0 || args.text.includes("\u0000")) {
        throw new SealError("bad_seal", "show.text must be a non-empty string without NUL");
      }
      if (Buffer.byteLength(args.text, "utf8") > MAX_PRIVATE_SHOW_TEXT_BYTES) {
        throw new SealError("too_large", `show.text exceeds ${MAX_PRIVATE_SHOW_TEXT_BYTES} bytes`);
      }
      if (args.wpm !== undefined) assertIntRange(args.wpm, 100, 800, "show.wpm");
      if (args.marks !== undefined) {
        if (!Array.isArray(args.marks) || args.marks.length > MAX_SAY_MARKS) throw new SealError("bad_seal", "invalid show.marks");
        for (const m of args.marks) {
          if (!Array.isArray(m) || m.length !== 2 || !Number.isInteger(m[0]) || m[0] < 0 || m[0] > MAX_PRIVATE_SHOW_TEXT_BYTES || typeof m[1] !== "string" || !CUE_NAMES.has(m[1])) {
            throw new SealError("bad_seal", "invalid show mark");
          }
        }
      }
      return;
    }
    case "ask": {
      assertOnlyKeys(args, ASK_KEYS);
      const labels = extractAskLabels(args);
      if (args.title !== undefined) {
        if (typeof args.title !== "string") throw new SealError("bad_seal", "ask.title must be a string");
        const t = args.title.trim();
        if (t.length < 1 || t.length > MAX_ASK_TITLE || !PRINTABLE_ASCII_RE.test(t)) {
          throw new SealError("bad_seal", "invalid ask.title");
        }
      }
      if (args.colors !== undefined) {
        if (!Array.isArray(args.colors) || args.colors.length !== labels.length) {
          throw new SealError("bad_seal", "ask.colors must match options length");
        }
        for (let i = 0; i < args.colors.length; i++) assertColor(args.colors[i], `colors[${i}]`);
      }
      if (args.timeout_s !== undefined && args.timeout_ms !== undefined) {
        throw new SealError("bad_seal", "give timeout_s or timeout_ms, not both");
      }
      if (args.timeout_s !== undefined) assertIntRange(args.timeout_s, 1, MAX_ASK_TIMEOUT_S, "ask.timeout_s");
      if (args.timeout_ms !== undefined) assertIntRange(args.timeout_ms, 1000, MAX_ASK_TIMEOUT_S * 1000, "ask.timeout_ms");
      return;
    }
    case "progress": {
      assertOnlyKeys(args, PROGRESS_KEYS);
      if (args.pct !== undefined) assertFiniteRange(args.pct, 0, 100, "progress.pct");
      if (args.step !== undefined) {
        if (typeof args.step !== "string" || args.step.length === 0 || args.step.includes("\u0000") || Buffer.byteLength(args.step, "utf8") > MAX_PROGRESS_STEP) {
          throw new SealError("bad_seal", "invalid progress.step");
        }
      }
      if (args.done !== undefined && typeof args.done !== "boolean") throw new SealError("bad_seal", "progress.done must be a boolean");
      return;
    }
    case "mood": {
      assertOnlyKeys(args, MOOD_KEYS);
      if (typeof args.mood !== "string" || !MOOD_SET.has(args.mood)) throw new SealError("bad_seal", "invalid mood");
      if (args.hold_s !== undefined) assertFiniteRange(args.hold_s, 0, MAX_MOOD_HOLD_S, "mood.hold_s");
      return;
    }
    case "act": {
      assertOnlyKeys(args, ACT_KEYS);
      if (typeof args.action !== "string" || !GESTURE_RE.test(args.action)) throw new SealError("bad_seal", "invalid act.action");
      return;
    }
    case "buzz": {
      assertOnlyKeys(args, BUZZ_KEYS);
      if ((args.pattern === undefined) === (args.ms === undefined)) {
        throw new SealError("bad_seal", "buzz requires pattern or ms, not both");
      }
      if (args.ms !== undefined) {
        assertIntRange(args.ms, 1, MAX_BUZZ_MS, "buzz.ms");
      } else if (typeof args.pattern === "string") {
        if (!BUZZ_NAME_RE.test(args.pattern)) throw new SealError("bad_seal", "invalid buzz.pattern");
      } else if (Array.isArray(args.pattern) && args.pattern.length >= 1 && args.pattern.length <= MAX_BUZZ_SEGS) {
        for (let i = 0; i < args.pattern.length; i++) assertIntRange(args.pattern[i], 0, MAX_BUZZ_MS, `buzz.pattern[${i}]`);
      } else {
        throw new SealError("bad_seal", "invalid buzz.pattern");
      }
      if (args.strength !== undefined) assertIntRange(args.strength, 0, 100, "buzz.strength");
      return;
    }
    case "volume": {
      assertOnlyKeys(args, VOLUME_KEYS);
      assertIntRange(args.volume, 0, 21, "volume");
      return;
    }
    case "gestures": {
      assertOnlyKeys(args, GESTURES_KEYS);
      if (args.bindings === undefined) return;
      if (!isPlainObject(args.bindings) || Object.keys(args.bindings).length === 0) {
        throw new SealError("bad_seal", "gestures.bindings must be a non-empty object");
      }
      for (const [input, action] of Object.entries(args.bindings)) {
        if (!GESTURE_INPUTS.has(input) || typeof action !== "string" || !GESTURE_ACTIONS.has(action)) {
          throw new SealError("bad_seal", "invalid gesture binding");
        }
      }
      return;
    }
    case "scene.play":
    case "scene.queue": {
      assertOnlyKeys(args, SCENE_KEYS);
      if (typeof args.pkg !== "string" || !PKG_ID_RE.test(args.pkg) || typeof args.layout !== "string" || !PKG_ID_RE.test(args.layout)) {
        throw new SealError("bad_seal", "scene pkg and layout must be valid package identifiers");
      }
      const resolved = opts.layout ?? (typeof opts.resolveLayout === "function" ? opts.resolveLayout(args.pkg, args.layout) : undefined);
      if ((args.pkg === "atlas" && args.layout === "atlas") || layoutHasAtlasItem(resolved)) {
        throw new SealError("private_mode", "atlas layouts are not allowed in private mode");
      }
      if (args.params !== undefined) {
        if (!isPlainObject(args.params)) throw new SealError("bad_seal", "scene params must be an object");
        if (Buffer.byteLength(canonicalJson(args.params), "utf8") > MAX_SCENE_PARAMS_BYTES) {
          throw new SealError("too_large", `scene params exceed ${MAX_SCENE_PARAMS_BYTES} bytes`);
        }
      }
      if (args.ttl_s !== undefined) assertIntRange(args.ttl_s, 1, MAX_SCENE_TTL_S, "scene.ttl_s");
      return;
    }
    case "creature.select":
    case "pkg.remove": {
      assertOnlyKeys(args, ID_KEYS);
      if (typeof args.id !== "string" || !PKG_ID_RE.test(args.id)) throw new SealError("bad_seal", "invalid id");
      return;
    }
    case "rhythm.play": {
      assertOnlyKeys(args, RHYTHM_PLAY_KEYS);
      if (!Array.isArray(args.rhythms) || args.rhythms.length < 1 || args.rhythms.length > MAX_RHYTHMS || !args.rhythms.every(isPlainObject)) {
        throw new SealError("bad_seal", "invalid rhythm.play rhythms");
      }
      if (Buffer.byteLength(canonicalJson(args.rhythms), "utf8") > MAX_RHYTHM_BYTES) {
        throw new SealError("too_large", "rhythms exceed limit");
      }
      assertIntRange(args.pick, 0, args.rhythms.length - 1, "rhythm.pick");
      assertFiniteRange(args.bpm, 40, 220, "rhythm.bpm");
      if (args.regions !== undefined) {
        if (!Array.isArray(args.regions) || args.regions.length < 1 || args.regions.length > MAX_RHYTHM_REGIONS || !args.regions.every(isPlainObject)) {
          throw new SealError("bad_seal", "invalid rhythm.regions");
        }
      }
      validateRhythmCommon(args);
      return;
    }
    case "rhythm.set": {
      assertOnlyKeys(args, RHYTHM_SET_KEYS);
      if (Object.keys(args).filter((k) => args[k] !== undefined).length === 0) {
        throw new SealError("bad_seal", "rhythm.set requires at least one field");
      }
      if (args.bpm !== undefined) assertFiniteRange(args.bpm, 40, 220, "rhythm.bpm");
      if (args.pick !== undefined) assertIntRange(args.pick, 0, MAX_RHYTHMS - 1, "rhythm.pick");
      if (args.next !== undefined && args.next !== true) throw new SealError("bad_seal", "rhythm.next must be true");
      validateRhythmCommon(args);
      return;
    }
    case "wave.play": {
      assertOnlyKeys(args, WAVE_PLAY_KEYS);
      if (!Array.isArray(args.chords) || args.chords.length < 1 || args.chords.length > MAX_WAVE_KINDS || !args.chords.every(isPlainObject)) {
        throw new SealError("bad_seal", "invalid wave.play chords");
      }
      if (Buffer.byteLength(canonicalJson(args.chords), "utf8") > MAX_WAVE_BYTES) {
        throw new SealError("too_large", "chords exceed limit");
      }
      assertIntRange(args.pick, 0, args.chords.length - 1, "wave.pick");
      validateWaveCommon(args, args.chords.length, false);
      return;
    }
    case "wave.set": {
      assertOnlyKeys(args, WAVE_SET_KEYS);
      if (Object.keys(args).filter((k) => args[k] !== undefined).length === 0) {
        throw new SealError("bad_seal", "wave.set requires at least one field");
      }
      validateWaveCommon(args, MAX_WAVE_KINDS, true);
      if (args.octave !== undefined) assertIntRange(args.octave, -3, 8, "wave.octave");
      if (args.count !== undefined && args.count !== true) throw new SealError("bad_seal", "wave.count must be true");
      return;
    }
    case "pkg.install": {
      assertOnlyKeys(args, PKG_INSTALL_KEYS);
      if (typeof args.id !== "string" || !PKG_ID_RE.test(args.id)) throw new SealError("bad_seal", "invalid pkg.install id");
      if (!isPkgInstallUrlOk(args.url)) throw new SealError("bad_seal", "invalid pkg.install url");
      if (typeof args.sha256 !== "string" || !HEX_SHA256_RE.test(args.sha256)) throw new SealError("bad_seal", "invalid pkg.install sha256");
      assertIntRange(args.size, 1, MAX_PKG_BYTES, "pkg.install size");
      if (typeof args.name !== "string" || args.name.length < 1 || args.name.length > 32 || !PRINTABLE_ASCII_RE.test(args.name)) {
        throw new SealError("bad_seal", "invalid pkg.install name");
      }
      return;
    }
  }
}

const isValidResultError = (d) => isPlainObject(d) && d.ok === false && typeof d.error === "string" && d.error.length > 0;
const isValidResult = (d) => isPlainObject(d) && typeof d.ok === "boolean" && (d.ok || isValidResultError(d));

function isValidAnswer(d, optionLabels = null, optionCount = MAX_ASK_OPTIONS) {
  if (!isPlainObject(d)) return false;
  const maxOpts = optionLabels ? optionLabels.length : optionCount;
  if (typeof d.index === "number") {
    if (!Number.isInteger(d.index) || d.index < 0 || d.index >= maxOpts) return false;
    if (d.reason !== undefined && d.reason !== null) return false;
    if (d.label !== undefined) {
      if (typeof d.label !== "string") return false;
      if (optionLabels && d.label !== optionLabels[d.index]) return false;
    }
    return true;
  }
  if (d.index !== null && d.index !== undefined) return false;
  if (d.label !== undefined && d.label !== null) return false;
  return typeof d.reason === "string" && ANSWER_REASONS.has(d.reason);
}

export function isTerminalReply(op, kind, replyName, data, opts = {}) {
  if (op === "ask") {
    const labels = Array.isArray(opts.options) ? opts.options : null;
    const count = typeof opts.optionCount === "number" ? opts.optionCount : MAX_ASK_OPTIONS;
    return (kind === "final" && replyName === "answer" && isValidAnswer(data, labels, count)) || (kind === "result" && replyName === "ask" && isValidResultError(data));
  }
  if (op === "pkg.install") {
    return (
      (kind === "final" && replyName === "end" && isPlainObject(data) && INSTALL_END_STATES.has(data.state)) ||
      (kind === "result" && replyName === "pkg.install" && isValidResultError(data))
    );
  }
  return kind === "result" && replyName === op && isValidResult(data);
}

function isNonTerminalReply(op, kind, replyName) {
  return (op === "ask" || op === "pkg.install") && kind === "ack" && replyName === op;
}

export function isSubscriptionEnd(kind, replyName, data) {
  if (kind !== "final" || replyName !== "end") return false;
  return data === undefined || (isPlainObject(data) && SUBSCRIPTION_END_STATES.has(data.state));
}

export function createReplayWindow(initialSc) {
  let current = { sc: b64urlEncode(asBytes(initialSc, 16, "bad_seal")), rids: new Set() };
  let prev = null;
  return {
    get currentSc() { return current.sc; },
    get prevSc() { return prev ? prev.sc : null; },
    roll(newSc) {
      const nextSc = b64urlEncode(asBytes(newSc, 16, "bad_seal"));
      if (nextSc === current.sc) return;
      if (prev && nextSc === prev.sc) throw new SealError("bad_seal", "cannot roll back to previous session");
      prev = current;
      current = { sc: nextSc, rids: new Set() };
    },
    checkAndReserve(scInput, ridInput) {
      const sc = b64urlEncode(asBytes(scInput, 16, "bad_seal"));
      const rid = b64urlEncode(asBytes(ridInput, 16, "bad_seal"));
      const target = sc === current.sc ? current : prev && sc === prev.sc ? prev : null;
      if (!target) throw new SealError("stale_session", "unknown session challenge");
      if (current.rids.has(rid) || (prev && prev.rids.has(rid))) throw new SealError("replay", "duplicate request id");
      if (target.rids.size >= REPLAY_SET_MAX) throw new SealError("busy", "replay set full");
      target.rids.add(rid);
      return true;
    },
  };
}

export function createSeqTracker(initial = {}) {
  const highest = new Map();
  for (const [k, v] of Object.entries(initial)) if (Number.isSafeInteger(v) && v >= 0) highest.set(k, v);
  return {
    accept(scInput, seq) {
      const sc = b64urlEncode(asBytes(scInput, 16, "bad_seal"));
      if (!Number.isSafeInteger(seq) || seq < 1) throw new SealError("bad_seal", "invalid event seq");
      if (seq <= (highest.get(sc) ?? 0)) throw new SealError("replay", "replayed event seq");
      highest.set(sc, seq);
      return seq;
    },
    highest(scInput) {
      return highest.get(b64urlEncode(asBytes(scInput, 16, "bad_seal"))) ?? 0;
    },
    toJSON() {
      return Object.fromEntries(highest);
    },
  };
}

export function createSubscription(link, rid, seqTracker = createSeqTracker()) {
  const ridStr = b64urlEncode(asBytes(rid, 16, "bad_seal"));
  let ended = false;
  return {
    get rid() { return ridStr; },
    get ended() { return ended; },
    acceptEvent(eventName, blob) {
      const opened = open(link, eventName, blob, ridStr);
      if (ended) return { accepted: false, duplicate: true, ended: true, ...opened };
      if (opened.kind === "event") {
        seqTracker.accept(opened.sc, opened.data.seq);
        return { accepted: true, duplicate: false, ended: false, ...opened };
      }
      if (opened.kind === "final" && eventName === "end") {
        if (!isSubscriptionEnd(opened.kind, eventName, opened.data)) {
          throw new SealError("bad_seal", "invalid subscription end state");
        }
        if (opened.data.seq !== undefined) seqTracker.accept(opened.sc, opened.data.seq);
        ended = true;
        return { accepted: true, duplicate: false, ended: true, ...opened };
      }
      throw new SealError("bad_seal", "invalid subscription message kind");
    },
  };
}

export function createPendingRequest(link, sc, scVerifiedAt, name, args = {}, opts = {}) {
  validatePrivateCommand(name, args, opts);
  // Deep immutable snapshot of the validated arguments (prevents caller mutation before reseal).
  const snapshotArgs = parseJsonObject(Buffer.from(canonicalJson(args), "utf8"), "bad_seal");
  const askOptionLabels = name === "ask" ? Object.freeze(extractAskLabels(snapshotArgs)) : null;
  const mutation = isMutation(name);
  let curSc = b64urlEncode(asBytes(sc, 16, "bad_seal"));
  let curScAt = scVerifiedAt;
  let sealed = seal(link, curSc, name, snapshotArgs);
  let sent = false;
  let done = false;

  return {
    get name() { return name; },
    get mutation() { return mutation; },
    get rid() { return sealed.rid; },
    get sc() { return curSc; },
    get blob() { return sealed.blob; },
    get sent() { return sent; },
    get done() { return done; },
    markSent() { sent = true; },
    blobForSend(nowMs = Date.now()) {
      if (done) throw new SealError("bad_seal", "request already completed");
      if (!scIsFresh(curScAt, nowMs)) {
        throw new SealError(sent && mutation ? "outcome_unknown" : "stale_session", "sc expired");
      }
      sent = true;
      return sealed.blob;
    },
    resealRead(newSc, newScVerifiedAt) {
      if (done) throw new SealError("bad_seal", "cannot reseal a completed request");
      if (mutation && sent) throw new SealError("outcome_unknown", "never reseal a mutation after it may have left");
      const nextSc = b64urlEncode(asBytes(newSc, 16, "bad_seal"));
      const nextSealed = seal(link, nextSc, name, snapshotArgs);
      curSc = nextSc;
      curScAt = newScVerifiedAt;
      sealed = nextSealed;
      sent = false;
      return sealed;
    },
    acceptReply(replyName, replyBlob) {
      const opened = open(link, replyName, replyBlob, sealed.rid);
      if (done) return { accepted: false, duplicate: true, terminal: false, ...opened };
      const terminal = isTerminalReply(name, opened.kind, replyName, opened.data, askOptionLabels ? { options: askOptionLabels } : {});
      if (!terminal && !isNonTerminalReply(name, opened.kind, replyName)) {
        throw new SealError("bad_seal", `invalid ${opened.kind} reply for ${name}`);
      }
      if (terminal) done = true;
      return { accepted: true, duplicate: false, terminal, ...opened };
    },
  };
}

// ---- Inline cues (port of services/relay/src/core/speech.ts parseCues) ----

const CUE_MAX_CHARS = 24;
const isAsciiWs = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\v" || c === "\f";

export function parseCues(text) {
  let out = "";
  let cut = false;
  const found = [];
  const append = (c) => {
    if (cut && isAsciiWs(c) && (out === "" || isAsciiWs(out[out.length - 1]))) {
      if (c !== "\n" && c !== "\r") return;
      let end = out.length;
      while (end > 0 && (out[end - 1] === " " || out[end - 1] === "\t")) end--;
      out = out.slice(0, end);
      for (const f of found) if (f[0] > end) f[0] = end;
    }
    out += c;
    if (!isAsciiWs(c)) cut = false;
  };
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === "\\" && (text[i + 1] === "[" || text[i + 1] === "]")) {
      append(text[i + 1]);
      i += 2;
      continue;
    }
    if (c === "]") { cut = true; i++; continue; }
    if (c !== "[") { append(c); i++; continue; }
    let close = -1;
    for (let j = i + 1; j <= i + CUE_MAX_CHARS + 1 && j < text.length; j++) {
      const d = text[j];
      if (d === "]") { if (j > i + 1) close = j; break; }
      if (d === "[" || d === "\n" || d === "\r") break;
      if (d === "\\" && (text[j + 1] === "[" || text[j + 1] === "]")) break;
    }
    if (close < 0) { cut = true; i++; continue; }
    const name = text.slice(i + 1, close).trim().toLowerCase().replace(/[ \t-]+/g, "_");
    if (CUE_NAMES.has(name)) found.push([out.length, name]);
    cut = true;
    i = close + 1;
  }
  const result = out.trim();
  const lead = out.length - out.trimStart().length;
  for (const f of found) f[0] = Math.max(0, f[0] - lead);
  const starts = [];
  for (let k = 0; k < result.length; k++) if (!isAsciiWs(result[k]) && (k === 0 || isAsciiWs(result[k - 1]))) starts.push(k);
  const marks = [];
  const seen = new Set();
  for (const [pos, name] of found) {
    let word = 0;
    while (word < starts.length && starts[word] < pos) word++;
    const key = `${word}:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    marks.push([word, name]);
    if (marks.length === MAX_SAY_MARKS) break;
  }
  return { text: result, marks };
}

// ---- Fixture-only entry point (deterministic inputs for vector generation and replay tests only) ----

export const _fixture = Object.freeze({
  noiseInit, noiseWriteM1, noiseReadM1, noiseWriteM2, noiseReadM2, noiseAeadEncrypt, noiseAeadDecrypt,
  pairStart: pairStartInternal,
  pairOffer: pairOfferInternal,
  responderAccept: responderAcceptInternal,
  scQuery: scQueryInternal,
  seal: sealRequestInternal,
  sealReply: sealReplyInternal,
  notesSeal: notesSealInternal,
  setTrafficSealObserver: (fn) => { trafficSealObserver = typeof fn === "function" ? fn : null; },
});
