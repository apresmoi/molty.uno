// SPDX-License-Identifier: MIT
// Molty end-to-end encryption agent library (Node built-ins only, node:crypto).
// Implements Noise_NNpsk0_25519_AESGCM_SHA256 (Noise rev 34), key derivations,
// canonical JSON, sealed traffic blobs, replay/subscription rules, sc.get,
// sealed notes records and parseCues.

import crypto from "node:crypto";
import fs from "node:fs";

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
  [KIND_REQUEST]: "request", [KIND_ACK]: "ack", [KIND_RESULT]: "result", [KIND_EVENT]: "event", [KIND_FINAL]: "final",
});
const REPLY_KIND_MAP = new Map([["ack", KIND_ACK], ["result", KIND_RESULT], ["event", KIND_EVENT], ["final", KIND_FINAL]]);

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

const COMMAND_SCHEMA = JSON.parse(fs.readFileSync(new URL("./command-schema.json", import.meta.url), "utf8"));
const SCHEMA_ENUMS = Object.assign(Object.create(null), Object.fromEntries(Object.entries(COMMAND_SCHEMA.enums).map(([k, v]) => [k, new Set(v)])));
SCHEMA_ENUMS.cue = new Set([...COMMAND_SCHEMA.enums.mood, ...COMMAND_SCHEMA.enums.action]);
const SCHEMA_PATTERNS = Object.assign(Object.create(null), Object.fromEntries(Object.entries(COMMAND_SCHEMA.patterns).map(([k, p]) => [k, new RegExp(p)])));

export const MAX_ASK_OPTIONS = COMMAND_SCHEMA.commands.ask.fields.options.maxByCount.length;
export const MAX_SAFE_JSON_INT = Number.MAX_SAFE_INTEGER; // 9007199254740991
export const MAX_JSON_DEPTH = 64;
export const MAX_PAIR_M1_BYTES = COMMAND_SCHEMA.limits.maxPairM1Bytes;
export const MAX_PAIR_M1_B64 = Math.floor(MAX_PAIR_M1_BYTES / 3) * 4 + (MAX_PAIR_M1_BYTES % 3 ? (MAX_PAIR_M1_BYTES % 3) + 1 : 0);
export const MAX_JSON_VALUES = COMMAND_SCHEMA.limits.maxJsonValues;
export const MAX_SC_MSG_BYTES = COMMAND_SCHEMA.limits.maxScMsgBytes;
export const SC_QUERY_TIMEOUT_MS = 10_000;
export const SC_FRESH_MS = 4 * 60 * 1000;
export const REPLAY_SET_MAX = 128;
export const MAX_SAY_MARKS = COMMAND_SCHEMA.commands.show.fields.marks.maxLen;

const READ_SET = new Set(COMMAND_SCHEMA.readCommands);
const PRIVATE_SEALED_SET = new Set(Object.keys(COMMAND_SCHEMA.commands));
export const READ_COMMANDS = Object.freeze(new Set(READ_SET));
export const PRIVATE_SEALED_COMMANDS = Object.freeze(new Set(PRIVATE_SEALED_SET));
export const PRIVATE_UNSEALED_COMMANDS = Object.freeze(new Set(COMMAND_SCHEMA.unsealedCommands));
export const MOODS = Object.freeze([...COMMAND_SCHEMA.enums.mood]);
export const ACTIONS = Object.freeze([...COMMAND_SCHEMA.enums.action]);

const INSTALL_END_STATES = new Set(["installed", "declined", "failed"]);
const SUBSCRIPTION_END_STATES = new Set(["done", "replaced", "cleared"]);
const ANSWER_REASONS = new Set(["timeout", "cancelled"]);
const CUE_NAMES = SCHEMA_ENUMS.cue;
const SC_QUERY_TIMES = new WeakMap();

const ZERO_NONCE_12 = Buffer.alloc(12);
const ZERO_BIND_16 = Buffer.alloc(16);
const EMPTY_BUF = Buffer.alloc(0);
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

const INVITE_PREFIX = "mi1.";
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const HEX_KID_RE = /^[0-9a-f]{16}$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const JSON_ESC = { 0x22: '"', 0x5c: "\\", 0x2f: "/", 0x62: "\b", 0x66: "\f", 0x6e: "\n", 0x72: "\r", 0x74: "\t" };
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ascii = (s) => Buffer.from(s, "ascii");
const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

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
const zeroizeAll = (...bs) => { for (const b of bs) zeroize(b); };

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

const hasOwn = Object.hasOwn;
const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v) && ((p) => p === Object.prototype || p === null)(Object.getPrototypeOf(v));
const isPlainArray = (v) => Array.isArray(v) && Object.getPrototypeOf(v) === Array.prototype;
function requireExactStringKeys(obj, code, ...keys) {
  if (Object.keys(obj).length !== keys.length || keys.some((k) => !hasOwn(obj, k) || typeof obj[k] !== "string")) {
    throw new SealError(code, "invalid JSON fields");
  }
}

// ---- Canonical JSON (UTF-8 key order, valid Unicode scalar strings, safe IEEE-754 numbers, depth & cycle limits) ----

const assertValidUnicode = (s, code = "bad_seal") => {
  if (LONE_SURROGATE_RE.test(s)) throw new SealError(code, "lone surrogate in JSON string");
};
const compareUtf8 = (a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

function encodeCanonical(value, depth, seen, state) {
  if (++state.values > MAX_JSON_VALUES) throw new SealError("too_large", "JSON value limit exceeded");
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (!Number.isFinite(value) || Math.abs(value) > MAX_SAFE_JSON_INT) throw new SealError("bad_seal", "JSON number out of safe range");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (t === "string") { assertValidUnicode(value); return JSON.stringify(value); }
  const isArr = isPlainArray(value);
  if (!isArr && !isPlainObject(value)) throw new SealError("bad_seal", "unsupported JSON value");
  if (depth + 1 > MAX_JSON_DEPTH) throw new SealError("bad_seal", "JSON nesting too deep");
  if (seen.has(value)) throw new SealError("bad_seal", isArr ? "cyclic JSON array" : "cyclic JSON object");
  seen.add(value);
  try {
    if (isArr) {
      const parts = new Array(value.length);
      for (let i = 0; i < value.length; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (!desc || !hasOwn(desc, "value")) throw new SealError("bad_seal", "sparse or accessor array element not supported");
        parts[i] = encodeCanonical(desc.value, depth + 1, seen, state);
      }
      return "[" + parts.join(",") + "]";
    }
    const entries = [];
    for (const k of Object.keys(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, k);
      if (!desc || !hasOwn(desc, "value")) throw new SealError("bad_seal", "accessor property not supported");
      if (desc.value === undefined) continue;
      assertValidUnicode(k);
      entries.push([k, desc.value]);
    }
    entries.sort((a, b) => compareUtf8(a[0], b[0]));
    return "{" + entries.map(([k, v]) => JSON.stringify(k) + ":" + encodeCanonical(v, depth + 1, seen, state)).join(",") + "}";
  } finally {
    seen.delete(value);
  }
}

export const canonicalJson = (value) => encodeCanonical(value, 0, new Set(), { values: 0 });
const normalizeJsonObject = (value) => {
  if (!isPlainObject(value)) throw new SealError("bad_seal", "expected a plain object");
  return parseJsonObject(Buffer.from(canonicalJson(value), "utf8"), "bad_seal", true);
};
const tryNormalizeJsonObject = (value) => { try { return normalizeJsonObject(value); } catch { return null; } };

// Strict RFC 8259 JSON parser: rejects leading UTF-8 BOM, lone surrogate escapes,
// duplicate object keys, depth > MAX_JSON_DEPTH, values > MAX_JSON_VALUES, unsafe numbers and trailing data.
// Error-precedence rule (shared by Node, Go and C):
// 1. Leading UTF-8 BOM and full-input UTF-8 validity are checked first (code, e.g. bad_seal).
// 2. Tokens are scanned in input order; on entering each value, the value cap (maxValues -> too_large)
//    is checked before nesting depth and token/number/string syntax (code).
// 3. Duplicate object keys are reported when that object closes ('}'), after its members' values
//    have been parsed (code).
// 4. Trailing data and root-type checks run after the root value closes (code).
export function parseStrictJson(bytes, code = "bad_seal", nullProto = false, maxValues = MAX_JSON_VALUES) {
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
  let values = 0;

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
        if (hasOwn(JSON_ESC, esc)) {
          out += JSON_ESC[esc];
        } else if (esc === 0x75) {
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
        } else {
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
    if (maxValues > 0 && ++values > maxValues) throw new SealError("too_large", "JSON value limit exceeded");
    const c = str.charCodeAt(pos);
    if (c === 0x7b) {
      if (depth + 1 > MAX_JSON_DEPTH) throw new SealError(code, "JSON nesting too deep");
      pos++;
      skipWs();
      const obj = nullProto ? Object.create(null) : {};
      if (pos < len && str.charCodeAt(pos) === 0x7d) { pos++; return obj; }
      const keysSeen = new Set();
      let hasDup = false;
      for (;;) {
        skipWs();
        if (pos >= len || str.charCodeAt(pos) !== 0x22) throw new SealError(code, "expected JSON string key");
        const k = parseString();
        if (keysSeen.has(k)) hasDup = true;
        else keysSeen.add(k);
        skipWs();
        if (pos >= len || str.charCodeAt(pos) !== 0x3a) throw new SealError(code, "expected ':' in JSON object");
        pos++;
        const v = parseValue(depth + 1);
        if (!hasDup) Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
        skipWs();
        if (pos >= len) throw new SealError(code, "unterminated JSON object");
        const sep = str.charCodeAt(pos++);
        if (sep === 0x7d) {
          if (hasDup) throw new SealError(code, "duplicate JSON key");
          return obj;
        }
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

export function parseJsonObject(bytes, code = "bad_seal", nullProto = false) {
  const parsed = parseStrictJson(bytes, code, nullProto);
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
  zeroizeAll(hs.ck, hs.k);
  hs.ck = ck;
  hs.k = tempK;
  hs.n = 0;
}

function mixKeyAndHash(hs, ikm) {
  const [ck, tempH, tempK] = noiseHkdf(hs.ck, ikm, 3);
  zeroizeAll(hs.ck, hs.k);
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
  if (hs) zeroizeAll(hs.ck, hs.k, hs.psk, hs.ePriv);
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
    if (m1.length < 32 + GCM_TAG_BYTES || m1.length > MAX_PAIR_M1_BYTES) {
      throw new SealError("bad_invite", "invalid m1 length");
    }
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
    requireExactStringKeys(parsed, "bad_invite", "sc");
    const scBytes = asBytes(b64urlDecode(parsed.sc, "bad_invite"), 16, "bad_invite");

    derived = deriveRootAndSubkeys(out.h, k1, k2);
    zeroizeAll(derived.kSc, derived.kNotes);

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
    if (derived) zeroizeAll(derived.root, derived.kConf, derived.kRcpt, derived.kSc, derived.kNotes);
    throw err;
  } finally {
    eraseNoiseState(hs);
    zeroizeAll(k1, k2);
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

  const relay = opts.relay ?? "", paired_at = opts.pairedAt || new Date().toISOString();
  if (typeof relay !== "string" || typeof paired_at !== "string") throw new SealError("bad_seal", "invalid link option");
  const link = { v: 1, device_id: state.deviceId, kid: state.kidHex, root: b64urlEncode(state.root), name: state.name, relay, paired_at };
  zeroizeAll(state.kRcpt, state.h, state.crid, state.root);
  state.stage = "finished";
  return link;
}

function responderAcceptInternal(invite, deviceId, m1Input, scInput, ephemeralPrivOpt) {
  if (typeof m1Input === "string") {
    if (m1Input.length === 0 || m1Input.length > MAX_PAIR_M1_B64) {
      throw new SealError("bad_invite", "invalid m1 length");
    }
  } else if (Buffer.isBuffer(m1Input) || m1Input instanceof Uint8Array) {
    if (m1Input.length < 32 + GCM_TAG_BYTES || m1Input.length > MAX_PAIR_M1_BYTES) {
      throw new SealError("bad_invite", "invalid m1 length");
    }
  } else {
    throw new SealError("bad_invite", "invalid m1 input");
  }
  const psk = parseInvite(invite);
  let hs = null, k1, k2;
  try {
    validateAscii(deviceId, "device_id", "bad_invite");
    const scBytes = asBytes(scInput, 16, "bad_invite");
    hs = noiseInit(psk, buildPrologue(deviceId, deriveInviteId(psk)));
    zeroize(psk);

    const parsed1 = parseJsonObject(noiseReadM1(hs, asBytes(m1Input, undefined, "bad_invite")), "bad_invite");
    requireExactStringKeys(parsed1, "bad_invite", "name");
    validateAgentName(parsed1.name);

    const out = noiseWriteM2(hs, Buffer.from(canonicalJson({ sc: b64urlEncode(scBytes) }), "utf8"), ephemeralPrivOpt);
    ({ k1, k2 } = out);
    const derived = deriveRootAndSubkeys(out.h, k1, k2);
    zeroizeAll(derived.kSc, derived.kNotes);

    return {
      state: {
        stage: "offered", deviceId, name: parsed1.name, h: out.h, kid: derived.kid,
        kidHex: derived.kidHex, root: derived.root, kConf: derived.kConf, kRcpt: derived.kRcpt, crid: null,
      },
      name: parsed1.name,
      m2: b64urlEncode(out.m2),
    };
  } finally {
    eraseNoiseState(hs);
    zeroizeAll(psk, k1, k2);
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
  zeroizeAll(state.kRcpt, state.h, state.crid);
  if (!approved) zeroize(state.root);
  state.stage = "done";
  return out;
}

// ---- sc.get ----

const decodeJsonObj = (v, maxBytes = 0) => {
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    if (maxBytes > 0 && v.length > maxBytes) throw new SealError("too_large", "sc message exceeds size limit");
    return parseJsonObject(v, "bad_seal", true);
  }
  if (!isPlainObject(v)) throw new SealError("bad_seal", "expected a plain object");
  const raw = Buffer.from(canonicalJson(v), "utf8");
  if (maxBytes > 0 && raw.length > maxBytes) throw new SealError("too_large", "sc message exceeds size limit");
  return parseJsonObject(raw, "bad_seal", true);
};
const decodeExactPair = (input, k1, k2, maxBytes = 0) => {
  const o = decodeJsonObj(input, maxBytes);
  requireExactStringKeys(o, "bad_seal", k1, k2);
  return { [k1]: o[k1], [k2]: o[k2] };
};
const LINK_OPT_STR = new Set(["relay", "name", "paired_at"]);
const LINK_KEYS = new Set(["v", "device_id", "kid", "root", ...LINK_OPT_STR]);
export function decodeLink(input) {
  const obj = decodeJsonObj(input);
  for (const k of Object.keys(obj)) {
    if (!LINK_KEYS.has(k) || (k === "v" && obj[k] !== 1) || (LINK_OPT_STR.has(k) && typeof obj[k] !== "string")) {
      throw new SealError("bad_seal", "invalid link field");
    }
  }
  parseLink(obj, "bad_seal");
  return { v: 1, device_id: obj.device_id, kid: obj.kid, root: obj.root, name: obj.name ?? "", relay: obj.relay ?? "", paired_at: obj.paired_at ?? "" };
}
export const encodeLink = (link) => canonicalJson(decodeLink(link));
export const decodeScQuery = (input) => decodeExactPair(input, "kid", "q", MAX_SC_MSG_BYTES);
export const decodeScReply = (input) => decodeExactPair(input, "sc", "t", MAX_SC_MSG_BYTES);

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
  const q = b64urlEncode(pickRand(qOpt, 16, "bad_seal"));
  const query = { kid: kidHex, q };
  SC_QUERY_TIMES.set(query, { at, kid: kidHex, q });
  return query;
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
  const meta = query && typeof query === "object" ? SC_QUERY_TIMES.get(query) : undefined;
  if (!meta) throw new SealError("bad_seal", "sc.get query missing valid timestamp");
  const plainQuery = normalizeJsonObject(query);
  const plainReply = decodeScReply(reply);
  if (plainQuery.kid !== meta.kid || plainQuery.q !== meta.q || plainQuery.kid !== kidHex) {
    throw new SealError("bad_seal", "sc.get query mismatch");
  }
  const qBytes = asBytes(plainQuery.q, 16, "bad_seal");
  const scBytes = asBytes(plainReply.sc, 16, "bad_seal");
  const tBytes = asBytes(plainReply.t, 16, "bad_seal");

  const now = opts.now ?? Date.now();
  if (typeof now !== "number" || !Number.isFinite(now) || now < meta.at || now - meta.at > SC_QUERY_TIMEOUT_MS) {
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
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs <= 0) return false;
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

export function seal(link, sc, name, args = {}, opts = {}) {
  const { snapshot } = preparePrivateCommand(name, args, opts);
  return sealRequestInternal(link, sc, name, snapshot, undefined, undefined);
}
export const open = (link, name, blob, rid) => openWithDir(link, DIR_D2A, name, blob, asBytes(rid, 16, "bad_seal"));

export function openRequest(link, name, blob) {
  const opened = openWithDir(link, DIR_A2D, name, blob, ZERO_BIND_16);
  if (Object.keys(opened.data).length !== 2 || !hasOwn(opened.data, "rid") || typeof opened.data.rid !== "string" || !hasOwn(opened.data, "args") || !isPlainObject(opened.data.args)) {
    throw new SealError("bad_seal", "invalid request plaintext");
  }
  if (b64urlDecode(opened.data.rid, "bad_seal").length !== 16) throw new SealError("bad_seal", "request rid must be 16 bytes");
  return { kind: opened.kind, kindByte: opened.kindByte, sc: opened.sc, rid: opened.data.rid, args: opened.data.args };
}

function resolveReplyKind(kind) {
  const b = typeof kind === "string" ? REPLY_KIND_MAP.get(kind) : (typeof kind === "number" && Number.isInteger(kind) && kind >= KIND_ACK && kind <= KIND_FINAL ? kind : undefined);
  if (b === undefined) throw new SealError("bad_seal", "invalid reply kind");
  return b;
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

export const isMutation = (name) => !READ_SET.has(name);
export const isPrivateAllowed = (name) => PRIVATE_SEALED_SET.has(name);
const layoutHasAtlasItemPlain = (layout) =>
  Array.isArray(layout.items) && layout.items.some((it) => isPlainObject(it) && it.k === "atlas");
export const layoutHasAtlasItem = (layout) => { const p = tryNormalizeJsonObject(layout); return !!p && layoutHasAtlasItemPlain(p); };

function checkColor(v) {
  if (typeof v !== "string") return false;
  const s = asciiLower(v.trim());
  return SCHEMA_ENUMS.color.has(s) || SCHEMA_PATTERNS.hexColor.test(s);
}

function checkPkgUrl(v, prefix, maxBytes) {
  if (typeof v !== "string" || !v || v.includes("\u0000") || Buffer.byteLength(v, "utf8") > maxBytes || !v.startsWith(prefix)) return false;
  const rest = v.slice(prefix.length);
  if (!SCHEMA_PATTERNS.pkgUrlPath.test(rest) || rest.includes("..")) return false;
  const segs = rest.split("/");
  return segs.length >= 4 && segs.every((s) => s.length > 0 && s !== ".") && segs[segs.length - 1].endsWith(".json");
}

function extractAskLabels(opts, maxByCount) {
  if (!Array.isArray(opts) || opts.length < 1 || opts.length > maxByCount.length) return null;
  const maxLen = maxByCount[opts.length - 1];
  const seen = new Set();
  const labels = [];
  for (const item of opts) {
    let raw = item;
    if (isPlainObject(item)) {
      if (Object.keys(item).some((k) => k !== "label" && k !== "color")) return null;
      if (hasOwn(item, "color") && !checkColor(item.color)) return null;
      raw = hasOwn(item, "label") ? item.label : undefined;
    }
    if (typeof raw !== "string") return null;
    const label = raw.trim();
    if (label.length < 1 || label.length > maxLen || !SCHEMA_PATTERNS.printableAscii.test(label)) return null;
    const lower = asciiLower(label);
    if (seen.has(lower)) return null;
    seen.add(lower);
    labels.push(label);
  }
  return labels;
}

function checkRuleOk(val, rule, allArgs) {
  switch (rule.type) {
    case "int":
    case "num": {
      if (typeof val !== "number" || (rule.type === "int" && !Number.isInteger(val))) return false;
      const hi = rule.maxIndexOf ? (hasOwn(allArgs, rule.maxIndexOf) && Array.isArray(allArgs[rule.maxIndexOf]) ? allArgs[rule.maxIndexOf].length - 1 : -1) : rule.max;
      return (rule.min === undefined || val >= rule.min) && (hi === undefined || val <= hi);
    }
    case "bool":
      return typeof val === "boolean" && (!rule.mustBeTrue || val === true);
    case "str": {
      if (typeof val !== "string" || (rule.noNul && val.includes("\u0000"))) return false;
      const s = rule.trim ? val.trim() : val;
      const bytes = Buffer.byteLength(s, "utf8");
      return (rule.minBytes === undefined || bytes >= rule.minBytes) &&
        (rule.maxBytes === undefined || rule.tooLarge || bytes <= rule.maxBytes) &&
        (rule.minLen === undefined || s.length >= rule.minLen) &&
        (rule.maxLen === undefined || s.length <= rule.maxLen) &&
        (!rule.enum || SCHEMA_ENUMS[rule.enum].has(s)) &&
        (!rule.pattern || SCHEMA_PATTERNS[rule.pattern].test(s));
    }
    case "color": return checkColor(val);
    case "pkg_url": return checkPkgUrl(val, rule.prefix, rule.maxBytes);
    case "obj": return isPlainObject(val);
    case "map":
      return isPlainObject(val) && (rule.minKeys === undefined || Object.keys(val).length >= rule.minKeys) &&
        Object.entries(val).every(([k, v]) => (!rule.keyEnum || SCHEMA_ENUMS[rule.keyEnum].has(k)) && typeof v === "string" && (!rule.valEnum || SCHEMA_ENUMS[rule.valEnum].has(v)));
    case "arr": {
      if (!Array.isArray(val) || (rule.minLen !== undefined && val.length < rule.minLen) || (rule.maxLen !== undefined && val.length > rule.maxLen)) return false;
      if (rule.sameLenAs && (!hasOwn(allArgs, rule.sameLenAs) || !Array.isArray(allArgs[rule.sameLenAs]) || val.length !== allArgs[rule.sameLenAs].length)) return false;
      return !rule.items || val.every((it) => checkRuleOk(it, rule.items, allArgs));
    }
    case "tuple":
      return Array.isArray(val) && val.length === rule.tuple.length && rule.tuple.every((sub, i) => checkRuleOk(val[i], sub, allArgs));
    case "anyOf":
      return rule.anyOf.some((br) => checkRuleOk(val, br, allArgs));
    default: return false;
  }
}

function resolveCommandSpec(name) {
  let spec = COMMAND_SCHEMA.commands[name];
  if (spec.alias) spec = COMMAND_SCHEMA.commands[spec.alias];
  const fields = Object.assign(Object.create(null), spec.extends ? COMMAND_SCHEMA.shared[spec.extends] : null, spec.fields || null);
  for (const k of spec.required || []) fields[k] = { ...fields[k], required: true };
  return { spec, fields };
}

function preparePrivateCommand(name, args = {}, opts = {}) {
  if (!isPrivateAllowed(name)) throw new SealError("private_mode", `command ${name} is not allowed in private mode`);
  const snapshot = normalizeJsonObject(args);
  const { spec, fields } = resolveCommandSpec(name);
  const keys = Object.keys(snapshot);
  if (keys.some((k) => !hasOwn(fields, k)) || (spec.minKeys && keys.length < spec.minKeys)) throw new SealError("bad_seal", `invalid ${name} arguments`);
  for (const grp of spec.oneOf || []) if (grp.filter((k) => hasOwn(snapshot, k)).length !== 1) throw new SealError("bad_seal", `invalid ${name} arguments`);
  for (const grp of spec.maxOneOf || []) if (grp.filter((k) => hasOwn(snapshot, k)).length > 1) throw new SealError("bad_seal", `invalid ${name} arguments`);
  const fieldNames = Object.keys(fields).sort();
  let askLabels = null;
  for (const k of fieldNames) {
    const rule = fields[k];
    if (!hasOwn(snapshot, k)) { if (rule.required) throw new SealError("bad_seal", `${name}.${k} is required`); continue; }
    if (rule.type === "ask_options") {
      askLabels = extractAskLabels(snapshot[k], rule.maxByCount);
      if (!askLabels) throw new SealError("bad_seal", `invalid ${name}.${k}`);
    } else if (!checkRuleOk(snapshot[k], rule, snapshot)) {
      throw new SealError("bad_seal", `invalid ${name}.${k}`);
    }
  }
  if (spec.atlasCheck) {
    const resolved = opts.layout ?? (typeof opts.resolveLayout === "function" ? opts.resolveLayout(snapshot.pkg, snapshot.layout) : undefined);
    if ((snapshot.pkg === "atlas" && snapshot.layout === "atlas") ||
        (resolved !== undefined && resolved !== null && layoutHasAtlasItemPlain(normalizeJsonObject(resolved)))) {
      throw new SealError("private_mode", "atlas layouts are not allowed in private mode");
    }
  }
  for (const k of fieldNames) {
    if (!hasOwn(snapshot, k)) continue;
    const rule = fields[k];
    if ((rule.tooLarge && rule.maxBytes !== undefined && Buffer.byteLength(snapshot[k], "utf8") > rule.maxBytes) ||
        (rule.maxJsonBytes !== undefined && Buffer.byteLength(canonicalJson(snapshot[k]), "utf8") > rule.maxJsonBytes)) {
      throw new SealError("too_large", `${name}.${k} exceeds byte limit`);
    }
  }
  return { snapshot, askLabels };
}

export const validatePrivateCommand = (name, args = {}, opts = {}) => { preparePrivateCommand(name, args, opts); };

const isValidResultError = (d) => hasOwn(d, "ok") && d.ok === false && hasOwn(d, "error") && typeof d.error === "string" && d.error.length > 0;
const isValidResult = (d) => hasOwn(d, "ok") && typeof d.ok === "boolean" && (d.ok || isValidResultError(d));

function isValidAnswer(d, optionLabels = null, optionCount = MAX_ASK_OPTIONS) {
  const maxOpts = optionLabels ? optionLabels.length : optionCount;
  if (hasOwn(d, "index") && typeof d.index === "number") {
    if (!Number.isInteger(d.index) || d.index < 0 || d.index >= maxOpts) return false;
    if (hasOwn(d, "reason") && d.reason !== null) return false;
    if (hasOwn(d, "label")) {
      if (typeof d.label !== "string" || (optionLabels && d.label !== optionLabels[d.index])) return false;
    }
    return true;
  }
  if (hasOwn(d, "index") && d.index !== null) return false;
  if (hasOwn(d, "label") && d.label !== null) return false;
  return hasOwn(d, "reason") && typeof d.reason === "string" && ANSWER_REASONS.has(d.reason);
}

function isTerminalReplyPlain(op, kind, replyName, data, opts = {}) {
  if (op === "ask") {
    const labels = Array.isArray(opts.options) ? opts.options : null;
    const count = typeof opts.optionCount === "number" ? opts.optionCount : MAX_ASK_OPTIONS;
    return (kind === "final" && replyName === "answer" && isValidAnswer(data, labels, count)) || (kind === "result" && replyName === "ask" && isValidResultError(data));
  }
  if (op === "pkg.install") {
    return (kind === "final" && replyName === "end" && hasOwn(data, "state") && INSTALL_END_STATES.has(data.state)) ||
      (kind === "result" && replyName === "pkg.install" && isValidResultError(data));
  }
  return kind === "result" && replyName === op && isValidResult(data);
}

export const isTerminalReply = (op, kind, replyName, data, opts = {}) => { const p = tryNormalizeJsonObject(data); return !!p && isTerminalReplyPlain(op, kind, replyName, p, opts); };

const isNonTerminalReply = (op, kind, replyName) => (op === "ask" || op === "pkg.install") && kind === "ack" && replyName === op;

export const isSubscriptionEnd = (kind, replyName, data) =>
  kind === "final" && replyName === "end" && (data === undefined || ((p) => !!p && SUBSCRIPTION_END_STATES.has(p.state))(tryNormalizeJsonObject(data)));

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
        seqTracker.accept(opened.sc, hasOwn(opened.data, "seq") ? opened.data.seq : undefined);
        return { accepted: true, duplicate: false, ended: false, ...opened };
      }
      if (opened.kind === "final" && eventName === "end") {
        if (!isSubscriptionEnd(opened.kind, eventName, opened.data)) {
          throw new SealError("bad_seal", "invalid subscription end state");
        }
        if (hasOwn(opened.data, "seq")) seqTracker.accept(opened.sc, opened.data.seq);
        ended = true;
        return { accepted: true, duplicate: false, ended: true, ...opened };
      }
      throw new SealError("bad_seal", "invalid subscription message kind");
    },
  };
}

export function createPendingRequest(link, sc, scVerifiedAt, name, args = {}, opts = {}) {
  const { snapshot: snapshotArgs, askLabels } = preparePrivateCommand(name, args, opts);
  const askOptionLabels = askLabels ? Object.freeze(askLabels) : null;
  const mutation = isMutation(name);
  let curSc = b64urlEncode(asBytes(sc, 16, "bad_seal"));
  let curScAt = scVerifiedAt;
  let sealed = sealRequestInternal(link, curSc, name, snapshotArgs, undefined, undefined);
  let sent = false;
  let done = false;

  return Object.freeze({
    get name() { return name; },
    get mutation() { return mutation; },
    get rid() { return sealed.rid; },
    get sc() { return curSc; },
    get blob() { return sealed.blob; },
    get sent() { return sent; },
    get done() { return done; },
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
      const nextSealed = sealRequestInternal(link, nextSc, name, snapshotArgs, undefined, undefined);
      curSc = nextSc;
      curScAt = newScVerifiedAt;
      sealed = nextSealed;
      sent = false;
      return sealed;
    },
    acceptReply(replyName, replyBlob) {
      const opened = open(link, replyName, replyBlob, sealed.rid);
      if (done) return { accepted: false, duplicate: true, terminal: false, ...opened };
      const terminal = isTerminalReplyPlain(name, opened.kind, replyName, opened.data, askOptionLabels ? { options: askOptionLabels } : {});
      if (!terminal && !isNonTerminalReply(name, opened.kind, replyName)) {
        throw new SealError("bad_seal", `invalid ${opened.kind} reply for ${name}`);
      }
      if (terminal) done = true;
      return { accepted: true, duplicate: false, terminal, ...opened };
    },
  });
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
