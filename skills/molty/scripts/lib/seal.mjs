// SPDX-License-Identifier: MIT
// Molty end-to-end encryption agent library (Node built-ins only, node:crypto).
// Implements Noise_NNpsk0_25519_AESGCM_SHA256 (Noise rev 34), key derivations,
// sealed traffic blobs and replay rules, sc.get, sealed notes records and parseCues.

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

const NAME_TO_KIND = Object.freeze({
  request: KIND_REQUEST,
  ack: KIND_ACK,
  result: KIND_RESULT,
  event: KIND_EVENT,
  final: KIND_FINAL,
});

export const PAD_BLOCK = 64;
export const BLOB_HEADER_BYTES = 42;
export const GCM_TAG_BYTES = 16;
export const BLOB_OVERHEAD = BLOB_HEADER_BYTES + GCM_TAG_BYTES; // 58
export const MAX_SEALED_PLAINTEXT = 33792; // 528 * 64
export const MAX_SEALED_BLOB = MAX_SEALED_PLAINTEXT + BLOB_OVERHEAD; // 33850

export const NOTES_HEADER_BYTES = 17; // 1 version + 16 nonce
export const NOTES_OVERHEAD = NOTES_HEADER_BYTES + GCM_TAG_BYTES; // 33
export const MAX_NOTES_PLAINTEXT = 6080; // 95 * 64
export const MAX_NOTES_RECORD = MAX_NOTES_PLAINTEXT + NOTES_OVERHEAD; // 6113

export const SC_QUERY_TIMEOUT_MS = 10_000;
export const SC_FRESH_MS = 4 * 60 * 1000;
export const REPLAY_SET_MAX = 128;

export const READ_COMMANDS = Object.freeze(new Set(["status", "creature.list", "pkg.list", "imu"]));
export const SUBSCRIPTION_COMMANDS = Object.freeze(new Set(["scene.play", "scene.queue", "rhythm.play", "wave.play"]));
export const PRIVATE_SEALED_COMMANDS = Object.freeze(
  new Set([
    "show",
    "ask",
    "progress",
    "mood",
    "act",
    "buzz",
    "volume",
    "gestures",
    "scene.play",
    "scene.queue",
    "scene.clear",
    "creature.select",
    "creature.list",
    "rhythm.play",
    "rhythm.set",
    "rhythm.stop",
    "wave.play",
    "wave.set",
    "wave.stop",
    "pkg.install",
    "pkg.remove",
    "pkg.list",
    "status",
    "imu",
    "unpair",
  ]),
);
export const PRIVATE_UNSEALED_COMMANDS = Object.freeze(
  new Set(["status", "mood", "act", "progress", "scene.clear", "sc.get"]),
);

export const MOODS = Object.freeze([
  "idle",
  "listening",
  "thinking",
  "speaking",
  "happy",
  "sleepy",
  "surprised",
  "working",
]);
export const ACTIONS = Object.freeze([
  "wiggle",
  "nod",
  "shake_head",
  "bounce",
  "peek",
  "glance_left",
  "glance_right",
  "blink",
  "wobble",
  "stretch",
  "look_up",
  "yawn",
  "inspect",
  "paddle",
]);
export const MAX_SAY_MARKS = 16;

const ZERO_NONCE_12 = Buffer.alloc(12);
const ZERO_BIND_16 = Buffer.alloc(16);
const EMPTY_BUF = Buffer.alloc(0);

// ASN.1 DER prefixes for raw 32-byte X25519 keys in Node crypto.
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

const INVITE_PREFIX = "mi1.";
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const HEX_KID_RE = /^[0-9a-f]{16}$/;

let trafficSealObserver = null;

/** Test hook to observe calls to the traffic AES-256-GCM sealer. Pass null to clear. */
export function _setTrafficSealObserver(fn) {
  trafficSealObserver = typeof fn === "function" ? fn : null;
}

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
  if (buf.toString("base64url") !== text) {
    throw new SealError(code, "non-canonical base64url");
  }
  return buf;
}

function asBytes(value, expectedLen, code) {
  let buf;
  if (Buffer.isBuffer(value)) {
    buf = value;
  } else if (value instanceof Uint8Array) {
    buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  } else if (typeof value === "string") {
    buf = b64urlDecode(value, code);
  } else {
    throw new SealError(code, "invalid byte input");
  }
  if (expectedLen !== undefined && buf.length !== expectedLen) {
    throw new SealError(code, `expected ${expectedLen} bytes, got ${buf.length}`);
  }
  return buf;
}

function kidToBytes(kid, code = "bad_seal") {
  if (Buffer.isBuffer(kid) || kid instanceof Uint8Array) {
    if (kid.length !== 8) throw new SealError(code, "kid must be 8 bytes");
    return Buffer.from(kid);
  }
  if (typeof kid === "string" && HEX_KID_RE.test(kid)) {
    return Buffer.from(kid, "hex");
  }
  throw new SealError(code, "invalid kid");
}

function validateDeviceId(deviceId, code = "bad_seal") {
  if (typeof deviceId !== "string" || deviceId.length === 0 || deviceId.length > 255) {
    throw new SealError(code, "invalid device_id");
  }
  for (let i = 0; i < deviceId.length; i++) {
    const c = deviceId.charCodeAt(i);
    if (c === 0 || c > 0x7f) throw new SealError(code, "device_id must be non-NUL ASCII");
  }
  return Buffer.from(deviceId, "ascii");
}

function validateName(name, code = "bad_seal") {
  if (typeof name !== "string" || name.length === 0 || name.length > 255) {
    throw new SealError(code, "invalid name");
  }
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c === 0 || c > 0x7f) throw new SealError(code, "name must be non-NUL ASCII");
  }
  return Buffer.from(name, "ascii");
}

function validateAgentName(name) {
  if (typeof name !== "string" || name.length < 1 || name.length > 32) {
    throw new SealError("bad_invite", "agent name must be 1..32 printable ASCII characters");
  }
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) {
      throw new SealError("bad_invite", "agent name must be printable ASCII");
    }
  }
}

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deterministic compact JSON with recursively sorted object keys. */
export function canonicalJson(value) {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (!Number.isFinite(value)) throw new SealError("bad_seal", "non-finite JSON number");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (t === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  if (t === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
  }
  throw new SealError("bad_seal", "unsupported JSON value");
}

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

function hkdfSha256(salt, ikm, info, len = 32) {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, len));
}

function isAllZero(buf) {
  let acc = 0;
  for (let i = 0; i < buf.length; i++) acc |= buf[i];
  return acc === 0;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ---- Invite & prologue ----

export function formatInvite(sBytes) {
  const s = asBytes(sBytes, 32, "bad_invite");
  return INVITE_PREFIX + b64urlEncode(s);
}

export function parseInvite(invite) {
  if (typeof invite !== "string" || !invite.startsWith(INVITE_PREFIX)) {
    throw new SealError("bad_invite", "invite must start with mi1.");
  }
  const rest = invite.slice(INVITE_PREFIX.length);
  if (rest.length !== 43) {
    throw new SealError("bad_invite", "invite secret must be 43 base64url chars");
  }
  const s = b64urlDecode(rest, "bad_invite");
  if (s.length !== 32) throw new SealError("bad_invite", "invite secret must be 32 bytes");
  return s;
}

export function deriveInviteId(sBytes) {
  const s = asBytes(sBytes, 32, "bad_invite");
  return sha256(Buffer.from("molty/1 invite", "ascii"), s).subarray(0, 8);
}

export function buildPrologue(deviceId, inviteIdBytes) {
  const dev = validateDeviceId(deviceId, "bad_invite");
  const inv = asBytes(inviteIdBytes, 8, "bad_invite");
  return Buffer.concat([Buffer.from("molty-pair/1", "ascii"), Buffer.from([0x00]), dev, Buffer.from([0x00]), inv]);
}

// ---- X25519 ----

export function x25519PublicKey(priv32) {
  const priv = asBytes(priv32, 32, "bad_invite");
  const privKey = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, priv]),
    format: "der",
    type: "pkcs8",
  });
  const spki = crypto.createPublicKey(privKey).export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32));
}

export function x25519DH(priv32, pub32) {
  const priv = asBytes(priv32, 32, "bad_invite");
  const pub = asBytes(pub32, 32, "bad_invite");
  const privKey = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, priv]),
    format: "der",
    type: "pkcs8",
  });
  const pubKey = crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, pub]),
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

// ---- Noise_NNpsk0_25519_AESGCM_SHA256 (Noise spec revision 34) ----

function noiseHkdf(ck, ikm, numOutputs) {
  const tempKey = hmacSha256(ck, ikm);
  const out1 = hmacSha256(tempKey, Buffer.from([0x01]));
  const out2 = hmacSha256(tempKey, out1, Buffer.from([0x02]));
  if (numOutputs === 2) {
    zeroize(tempKey);
    return [out1, out2];
  }
  const out3 = hmacSha256(tempKey, out2, Buffer.from([0x03]));
  zeroize(tempKey);
  return [out1, out2, out3];
}

function noiseNonce(n) {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(BigInt(n), 4);
  return nonce;
}

export function noiseAeadEncrypt(key32, nonceU64, ad, plaintext) {
  const cipher = crypto.createCipheriv("aes-256-gcm", key32, noiseNonce(nonceU64));
  if (ad && ad.length > 0) cipher.setAAD(ad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ct, tag]);
}

export function noiseAeadDecrypt(key32, nonceU64, ad, ciphertextWithTag) {
  if (ciphertextWithTag.length < GCM_TAG_BYTES) {
    throw new SealError("bad_invite", "ciphertext too short");
  }
  const ct = ciphertextWithTag.subarray(0, ciphertextWithTag.length - GCM_TAG_BYTES);
  const tag = ciphertextWithTag.subarray(ciphertextWithTag.length - GCM_TAG_BYTES);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key32, noiseNonce(nonceU64));
  if (ad && ad.length > 0) decipher.setAAD(ad);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new SealError("bad_invite", "Noise AEAD verification failed");
  }
}

function mixHash(hs, data) {
  hs.h = sha256(hs.h, data);
}

function mixKey(hs, ikm) {
  const [ck, tempK] = noiseHkdf(hs.ck, ikm, 2);
  zeroize(hs.ck);
  if (hs.k) zeroize(hs.k);
  hs.ck = ck;
  hs.k = tempK;
  hs.n = 0;
  hs.hasK = true;
}

function mixKeyAndHash(hs, ikm) {
  const [ck, tempH, tempK] = noiseHkdf(hs.ck, ikm, 3);
  zeroize(hs.ck);
  if (hs.k) zeroize(hs.k);
  hs.ck = ck;
  mixHash(hs, tempH);
  zeroize(tempH);
  hs.k = tempK;
  hs.n = 0;
  hs.hasK = true;
}

function encryptAndHash(hs, plaintext) {
  if (!hs.hasK) {
    mixHash(hs, plaintext);
    return Buffer.from(plaintext);
  }
  const ct = noiseAeadEncrypt(hs.k, hs.n, hs.h, plaintext);
  hs.n += 1;
  mixHash(hs, ct);
  return ct;
}

function decryptAndHash(hs, ciphertext) {
  if (!hs.hasK) {
    mixHash(hs, ciphertext);
    return Buffer.from(ciphertext);
  }
  const pt = noiseAeadDecrypt(hs.k, hs.n, hs.h, ciphertext);
  hs.n += 1;
  mixHash(hs, ciphertext);
  return pt;
}

function eraseNoiseState(hs) {
  zeroize(hs.ck);
  zeroize(hs.k);
  zeroize(hs.psk);
  zeroize(hs.ePriv);
}

export function noiseInit(psk32, prologue) {
  const psk = Buffer.from(asBytes(psk32, 32, "bad_invite"));
  const proto = Buffer.from(PROTOCOL_NAME, "ascii");
  let h;
  if (proto.length <= 32) {
    h = Buffer.alloc(32);
    proto.copy(h);
  } else {
    h = sha256(proto);
  }
  const hs = {
    h,
    ck: Buffer.from(h),
    k: null,
    n: 0,
    hasK: false,
    psk,
    ePriv: null,
    ePub: null,
    rePub: null,
  };
  mixHash(hs, Buffer.from(prologue));
  return hs;
}

/** Initiator message 1: -> psk, e */
export function noiseWriteM1(hs, payloadBytes, ephemeralPrivOpt) {
  mixKeyAndHash(hs, hs.psk);
  const ePriv = ephemeralPrivOpt ? Buffer.from(asBytes(ephemeralPrivOpt, 32, "bad_invite")) : crypto.randomBytes(32);
  const ePub = x25519PublicKey(ePriv);
  hs.ePriv = ePriv;
  hs.ePub = ePub;
  mixHash(hs, ePub);
  mixKey(hs, ePub);
  const ct = encryptAndHash(hs, Buffer.from(payloadBytes));
  return Buffer.concat([ePub, ct]);
}

/** Responder reads message 1: -> psk, e */
export function noiseReadM1(hs, m1Bytes) {
  const m1 = Buffer.from(m1Bytes);
  if (m1.length < 32 + GCM_TAG_BYTES) {
    throw new SealError("bad_invite", "m1 too short");
  }
  mixKeyAndHash(hs, hs.psk);
  const rePub = Buffer.from(m1.subarray(0, 32));
  hs.rePub = rePub;
  mixHash(hs, rePub);
  mixKey(hs, rePub);
  return decryptAndHash(hs, m1.subarray(32));
}

/** Responder message 2: <- e, ee. Returns { m2, h, k1, k2 } and erases handshake secrets. */
export function noiseWriteM2(hs, payloadBytes, ephemeralPrivOpt) {
  const ePriv = ephemeralPrivOpt ? Buffer.from(asBytes(ephemeralPrivOpt, 32, "bad_invite")) : crypto.randomBytes(32);
  const ePub = x25519PublicKey(ePriv);
  hs.ePriv = ePriv;
  hs.ePub = ePub;
  mixHash(hs, ePub);
  mixKey(hs, ePub);
  const dh = x25519DH(ePriv, hs.rePub);
  mixKey(hs, dh);
  zeroize(dh);
  const ct = encryptAndHash(hs, Buffer.from(payloadBytes));
  const [k1, k2] = noiseHkdf(hs.ck, EMPTY_BUF, 2);
  const h = Buffer.from(hs.h);
  eraseNoiseState(hs);
  return { m2: Buffer.concat([ePub, ct]), h, k1, k2 };
}

/** Initiator reads message 2: <- e, ee. Returns { payload, h, k1, k2 } and erases handshake secrets. */
export function noiseReadM2(hs, m2Bytes) {
  const m2 = Buffer.from(m2Bytes);
  if (m2.length < 32 + GCM_TAG_BYTES) {
    eraseNoiseState(hs);
    throw new SealError("bad_invite", "m2 too short");
  }
  const rePub = Buffer.from(m2.subarray(0, 32));
  hs.rePub = rePub;
  mixHash(hs, rePub);
  mixKey(hs, rePub);
  let dh;
  try {
    dh = x25519DH(hs.ePriv, rePub);
  } catch (err) {
    eraseNoiseState(hs);
    throw err;
  }
  mixKey(hs, dh);
  zeroize(dh);
  let payload;
  try {
    payload = decryptAndHash(hs, m2.subarray(32));
  } catch (err) {
    eraseNoiseState(hs);
    throw err;
  }
  const [k1, k2] = noiseHkdf(hs.ck, EMPTY_BUF, 2);
  const h = Buffer.from(hs.h);
  eraseNoiseState(hs);
  return { payload, h, k1, k2 };
}

// ---- Key derivations ----

export function deriveRootAndSubkeys(hBytes, k1Bytes, k2Bytes) {
  const h = asBytes(hBytes, 32, "bad_invite");
  const k1 = asBytes(k1Bytes, 32, "bad_invite");
  const k2 = asBytes(k2Bytes, 32, "bad_invite");
  const ikm = Buffer.concat([k1, k2]);
  const root = hkdfSha256(h, ikm, Buffer.from("molty/1 root", "ascii"), 32);
  zeroize(ikm);
  const kid = sha256(Buffer.from("molty/1 kid", "ascii"), h).subarray(0, 8);
  const kConf = hkdfSha256(EMPTY_BUF, root, Buffer.from("molty/1 confirm", "ascii"), 32);
  const kRcpt = hkdfSha256(EMPTY_BUF, root, Buffer.from("molty/1 receipt", "ascii"), 32);
  const kSc = hkdfSha256(EMPTY_BUF, root, Buffer.from("molty/1 sc", "ascii"), 32);
  const kNotes = hkdfSha256(EMPTY_BUF, root, Buffer.from("molty/1 notes", "ascii"), 32);
  return { root, kid, kidHex: kid.toString("hex"), kConf, kRcpt, kSc, kNotes };
}

export function deriveSessionKeys(rootBytes, scBytes) {
  const root = asBytes(rootBytes, 32, "bad_seal");
  const sc = asBytes(scBytes, 16, "bad_seal");
  return {
    kA2d: hkdfSha256(sc, root, Buffer.from("molty/1 a2d", "ascii"), 32),
    kD2a: hkdfSha256(sc, root, Buffer.from("molty/1 d2a", "ascii"), 32),
  };
}

export function deriveMessageKey(kDirBytes, nBytes) {
  const kDir = asBytes(kDirBytes, 32, "bad_seal");
  const n = asBytes(nBytes, 16, "bad_seal");
  return hkdfSha256(n, kDir, Buffer.from("molty/1 msg", "ascii"), 32);
}

function confirmTag(kConf, h, crid) {
  return hmacSha256(kConf, Buffer.from("molty/1 confirm", "ascii"), h, crid);
}

function receiptTag(kRcpt, h, crid, decisionByte, kid) {
  return hmacSha256(kRcpt, Buffer.from("molty/1 receipt", "ascii"), h, crid, Buffer.from([decisionByte]), kid);
}

// ---- Pairing (agent initiator) ----

export function pairStart(invite, deviceId, name, opts = {}) {
  const psk = parseInvite(invite);
  validateDeviceId(deviceId, "bad_invite");
  validateAgentName(name);
  const inviteId = deriveInviteId(psk);
  const prologue = buildPrologue(deviceId, inviteId);
  const hs = noiseInit(psk, prologue);
  zeroize(psk);
  const payload = Buffer.from(canonicalJson({ name }), "utf8");
  const m1 = noiseWriteM1(hs, payload, opts.ephemeralPriv);
  return {
    state: {
      stage: "started",
      deviceId,
      name,
      inviteId: inviteId.toString("hex"),
      hs,
    },
    m1: b64urlEncode(m1),
    inviteId: inviteId.toString("hex"),
  };
}

export function pairOffer(state, m2Input, opts = {}) {
  if (!state || state.stage !== "started" || !state.hs) {
    throw new SealError("bad_invite", "invalid pairing state");
  }
  const m2Bytes = asBytes(m2Input, undefined, "bad_invite");
  const { payload, h, k1, k2 } = noiseReadM2(state.hs, m2Bytes);
  state.hs = null;

  let parsed;
  try {
    parsed = JSON.parse(payload.toString("utf8"));
  } catch {
    zeroize(k1);
    zeroize(k2);
    throw new SealError("bad_invite", "invalid m2 JSON payload");
  }
  if (!isPlainObject(parsed) || typeof parsed.sc !== "string") {
    zeroize(k1);
    zeroize(k2);
    throw new SealError("bad_invite", "m2 payload missing sc");
  }
  let scBytes;
  try {
    scBytes = b64urlDecode(parsed.sc, "bad_invite");
    if (scBytes.length !== 16) throw new SealError("bad_invite", "m2 sc must be 16 bytes");
  } catch (err) {
    zeroize(k1);
    zeroize(k2);
    throw err;
  }

  const derived = deriveRootAndSubkeys(h, k1, k2);
  zeroize(k1);
  zeroize(k2);
  zeroize(derived.kSc);
  zeroize(derived.kNotes);

  const crid = opts.crid ? Buffer.from(asBytes(opts.crid, 16, "bad_invite")) : crypto.randomBytes(16);
  const tag = confirmTag(derived.kConf, h, crid);
  zeroize(derived.kConf);
  const confirm = b64urlEncode(Buffer.concat([crid, tag]));

  return {
    state: {
      stage: "offered",
      deviceId: state.deviceId,
      name: state.name,
      h,
      crid,
      kid: derived.kid,
      kidHex: derived.kidHex,
      root: derived.root,
      kRcpt: derived.kRcpt,
    },
    confirm,
    sc: b64urlEncode(scBytes),
  };
}

export function pairFinish(state, receiptInput, opts = {}) {
  if (!state || state.stage !== "offered" || !state.kRcpt || !state.root) {
    throw new SealError("not_confirmed", "invalid pairing state");
  }
  if (receiptInput === undefined || receiptInput === null || receiptInput === "") {
    throw new SealError("not_confirmed", "missing receipt");
  }
  let raw;
  try {
    raw = asBytes(receiptInput, 33, "not_confirmed");
  } catch {
    throw new SealError("not_confirmed", "malformed receipt");
  }
  const decision = raw[0];
  const tag = raw.subarray(1);
  if (decision !== 0x01) {
    throw new SealError("not_confirmed", "pairing rejected or invalid decision");
  }
  const expected = receiptTag(state.kRcpt, state.h, state.crid, 0x01, state.kid);
  const ok = constantTimeEqual(tag, expected);
  zeroize(expected);
  if (!ok) {
    throw new SealError("not_confirmed", "invalid receipt tag");
  }
  const rootB64 = b64urlEncode(state.root);
  const link = {
    v: 1,
    device_id: state.deviceId,
    kid: state.kidHex,
    root: rootB64,
    name: state.name,
    paired_at: opts.pairedAt ?? new Date().toISOString(),
  };
  if (opts.relay) link.relay = opts.relay;
  // Erase pairing secrets once the link has been extracted.
  zeroize(state.kRcpt);
  zeroize(state.h);
  zeroize(state.crid);
  zeroize(state.root);
  state.stage = "finished";
  return link;
}

// ---- Pairing (device responder, for tests and fake device) ----

export function responderAccept(invite, deviceId, m1Input, scInput, opts = {}) {
  const psk = parseInvite(invite);
  validateDeviceId(deviceId, "bad_invite");
  const scBytes = asBytes(scInput, 16, "bad_invite");
  const inviteId = deriveInviteId(psk);
  const prologue = buildPrologue(deviceId, inviteId);
  const hs = noiseInit(psk, prologue);
  zeroize(psk);

  const m1Bytes = asBytes(m1Input, undefined, "bad_invite");
  const payload1 = noiseReadM1(hs, m1Bytes);
  let parsed1;
  try {
    parsed1 = JSON.parse(payload1.toString("utf8"));
  } catch {
    eraseNoiseState(hs);
    throw new SealError("bad_invite", "invalid m1 JSON payload");
  }
  if (!isPlainObject(parsed1) || typeof parsed1.name !== "string") {
    eraseNoiseState(hs);
    throw new SealError("bad_invite", "m1 missing name");
  }
  try {
    validateAgentName(parsed1.name);
  } catch (err) {
    eraseNoiseState(hs);
    throw err;
  }

  const payload2 = Buffer.from(canonicalJson({ sc: b64urlEncode(scBytes) }), "utf8");
  const { m2, h, k1, k2 } = noiseWriteM2(hs, payload2, opts.ephemeralPriv);
  const derived = deriveRootAndSubkeys(h, k1, k2);
  zeroize(k1);
  zeroize(k2);
  zeroize(derived.kSc);
  zeroize(derived.kNotes);

  return {
    state: {
      stage: "offered",
      deviceId,
      name: parsed1.name,
      h,
      kid: derived.kid,
      kidHex: derived.kidHex,
      root: derived.root,
      kConf: derived.kConf,
      kRcpt: derived.kRcpt,
      crid: null,
    },
    name: parsed1.name,
    m2: b64urlEncode(m2),
  };
}

export function responderVerifyConfirm(state, confirmInput) {
  if (!state || state.stage !== "offered" || !state.kConf) {
    throw new SealError("bad_seal", "invalid responder state");
  }
  const raw = asBytes(confirmInput, 48, "bad_seal");
  const crid = Buffer.from(raw.subarray(0, 16));
  const tag = raw.subarray(16);
  const expected = confirmTag(state.kConf, state.h, crid);
  const ok = constantTimeEqual(tag, expected);
  zeroize(expected);
  if (!ok) {
    throw new SealError("bad_seal", "invalid confirm tag");
  }
  state.crid = crid;
  zeroize(state.kConf);
  state.stage = "confirmed";
  return true;
}

export function responderReceipt(state, approved) {
  if (!state || state.stage !== "confirmed" || !state.crid || !state.kRcpt) {
    throw new SealError("bad_seal", "responder not confirmed");
  }
  const decision = approved ? 0x01 : 0x00;
  const tag = receiptTag(state.kRcpt, state.h, state.crid, decision, state.kid);
  const out = b64urlEncode(Buffer.concat([Buffer.from([decision]), tag]));
  zeroize(state.kRcpt);
  zeroize(state.h);
  zeroize(state.crid);
  state.stage = "done";
  return out;
}

// ---- sc.get ----

function parseLink(link, code = "bad_seal") {
  if (!isPlainObject(link)) throw new SealError(code, "invalid link");
  const deviceIdBytes = validateDeviceId(link.device_id, code);
  const kidBytes = kidToBytes(link.kid, code);
  const rootBytes = asBytes(link.root, 32, code);
  return { deviceId: link.device_id, deviceIdBytes, kidBytes, rootBytes };
}

function scMac(kSc, deviceIdBytes, kidBytes, qBytes, scBytes) {
  return hmacSha256(
    kSc,
    Buffer.from("molty/1 sc", "ascii"),
    Buffer.from([deviceIdBytes.length]),
    deviceIdBytes,
    kidBytes,
    qBytes,
    scBytes,
  ).subarray(0, 16);
}

export function scQuery(link, opts = {}) {
  const { kidBytes } = parseLink(link, "bad_seal");
  const q = opts.q ? Buffer.from(asBytes(opts.q, 16, "bad_seal")) : crypto.randomBytes(16);
  const at = opts.now ?? Date.now();
  return { kid: kidBytes.toString("hex"), q: b64urlEncode(q), at };
}

export function scAnswer(link, qInput, scInput) {
  const { deviceIdBytes, kidBytes, rootBytes } = parseLink(link, "bad_seal");
  const qBytes = asBytes(qInput, 16, "bad_seal");
  const scBytes = asBytes(scInput, 16, "bad_seal");
  const kSc = hkdfSha256(EMPTY_BUF, rootBytes, Buffer.from("molty/1 sc", "ascii"), 32);
  const t = scMac(kSc, deviceIdBytes, kidBytes, qBytes, scBytes);
  zeroize(kSc);
  return { sc: b64urlEncode(scBytes), t: b64urlEncode(t) };
}

export function scVerify(link, queryOrQ, reply, opts = {}) {
  const { deviceIdBytes, kidBytes, rootBytes } = parseLink(link, "bad_seal");
  let qInput = queryOrQ;
  let sentAt = opts.sentAt;
  if (isPlainObject(queryOrQ)) {
    qInput = queryOrQ.q;
    if (sentAt === undefined && typeof queryOrQ.at === "number") sentAt = queryOrQ.at;
  }
  const qBytes = asBytes(qInput, 16, "bad_seal");
  if (!isPlainObject(reply)) throw new SealError("bad_seal", "invalid sc.get reply");
  const scBytes = asBytes(reply.sc, 16, "bad_seal");
  const tBytes = asBytes(reply.t, 16, "bad_seal");

  if (sentAt !== undefined) {
    const now = opts.now ?? Date.now();
    const maxAge = opts.maxAgeMs ?? SC_QUERY_TIMEOUT_MS;
    if (now < sentAt || now - sentAt > maxAge) {
      throw new SealError("bad_seal", "sc.get reply expired");
    }
  }

  const kSc = hkdfSha256(EMPTY_BUF, rootBytes, Buffer.from("molty/1 sc", "ascii"), 32);
  const expected = scMac(kSc, deviceIdBytes, kidBytes, qBytes, scBytes);
  zeroize(kSc);
  const ok = constantTimeEqual(tBytes, expected);
  zeroize(expected);
  if (!ok) throw new SealError("bad_seal", "invalid sc.get tag");
  return b64urlEncode(scBytes);
}

export function scIsFresh(verifiedAtMs, nowMs = Date.now()) {
  if (typeof verifiedAtMs !== "number" || !Number.isFinite(verifiedAtMs)) return false;
  const age = nowMs - verifiedAtMs;
  return age >= 0 && age < SC_FRESH_MS;
}

// ---- Padding & traffic AES-256-GCM ----

function padPlaintext(jsonBytes, maxPadded) {
  if (jsonBytes.length === 0) throw new SealError("bad_seal", "empty plaintext");
  const paddedLen = Math.ceil(jsonBytes.length / PAD_BLOCK) * PAD_BLOCK;
  if (paddedLen > maxPadded) {
    throw new SealError("too_large", `padded plaintext ${paddedLen} exceeds ${maxPadded}`);
  }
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
  const padCount = padded.length - end;
  if (end === 0 || padCount >= PAD_BLOCK) {
    throw new SealError("bad_seal", "invalid zero padding");
  }
  for (let i = 0; i < end; i++) {
    if (padded[i] === 0x00) throw new SealError("bad_seal", "embedded NUL byte in plaintext");
  }
  let parsed;
  try {
    parsed = JSON.parse(padded.subarray(0, end).toString("utf8"));
  } catch {
    throw new SealError("bad_seal", "invalid decrypted JSON");
  }
  if (!isPlainObject(parsed)) throw new SealError("bad_seal", "decrypted JSON must be an object");
  return parsed;
}

function trafficGcmEncrypt(kMsg, ad, padded, context) {
  if (trafficSealObserver) trafficSealObserver(context);
  const cipher = crypto.createCipheriv("aes-256-gcm", kMsg, ZERO_NONCE_12);
  cipher.setAAD(ad);
  const ct = Buffer.concat([cipher.update(padded), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ct, tag]);
}

function trafficGcmDecrypt(kMsg, ad, ctAndTag) {
  if (ctAndTag.length < GCM_TAG_BYTES) throw new SealError("bad_seal", "ciphertext too short");
  const ct = ctAndTag.subarray(0, ctAndTag.length - GCM_TAG_BYTES);
  const tag = ctAndTag.subarray(ctAndTag.length - GCM_TAG_BYTES);
  const decipher = crypto.createDecipheriv("aes-256-gcm", kMsg, ZERO_NONCE_12);
  decipher.setAAD(ad);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new SealError("bad_seal", "AEAD verification failed");
  }
}

export function buildBlobHeader(kindByte, kidBytes, scBytes, nBytes) {
  return Buffer.concat([Buffer.from([BLOB_VERSION, kindByte]), kidBytes, scBytes, nBytes]);
}

export function buildBlobAd(dirByte, deviceIdBytes, nameBytes, bindBytes, headerBytes) {
  return Buffer.concat([
    Buffer.from("molty/1", "ascii"),
    Buffer.from([dirByte, deviceIdBytes.length]),
    deviceIdBytes,
    Buffer.from([nameBytes.length]),
    nameBytes,
    bindBytes,
    headerBytes,
  ]);
}

function sealWithDir(link, scInput, dirByte, kindByte, name, bindBytes, payloadObj, opts = {}) {
  const { deviceIdBytes, kidBytes, rootBytes } = parseLink(link, "bad_seal");
  const scBytes = asBytes(scInput, 16, "bad_seal");
  const nameBytes = validateName(name, "bad_seal");
  const jsonBytes = Buffer.from(canonicalJson(payloadObj), "utf8");
  const padded = padPlaintext(jsonBytes, MAX_SEALED_PLAINTEXT);

  const nBytes = opts.n ? Buffer.from(asBytes(opts.n, 16, "bad_seal")) : crypto.randomBytes(16);
  const header = buildBlobHeader(kindByte, kidBytes, scBytes, nBytes);
  const ad = buildBlobAd(dirByte, deviceIdBytes, nameBytes, bindBytes, header);

  const { kA2d, kD2a } = deriveSessionKeys(rootBytes, scBytes);
  const kDir = dirByte === DIR_A2D ? kA2d : kD2a;
  const kMsg = deriveMessageKey(kDir, nBytes);
  zeroize(kA2d);
  zeroize(kD2a);
  const ctAndTag = trafficGcmEncrypt(kMsg, ad, padded, { dir: dirByte, kind: kindByte, name });
  zeroize(kMsg);
  return b64urlEncode(Buffer.concat([header, ctAndTag]));
}

function openWithDir(link, expectedDir, name, blobInput, bindBytes) {
  const { deviceIdBytes, kidBytes, rootBytes } = parseLink(link, "bad_seal");
  const nameBytes = validateName(name, "bad_seal");
  const raw = asBytes(blobInput, undefined, "bad_seal");
  if (raw.length < BLOB_OVERHEAD + PAD_BLOCK || raw.length > MAX_SEALED_BLOB || (raw.length - BLOB_OVERHEAD) % PAD_BLOCK !== 0) {
    throw new SealError("bad_seal", "invalid blob length");
  }
  const header = raw.subarray(0, BLOB_HEADER_BYTES);
  const version = header[0];
  const kindByte = header[1];
  const kid = header.subarray(2, 10);
  const scBytes = header.subarray(10, 26);
  const nBytes = header.subarray(26, 42);

  if (version !== BLOB_VERSION) throw new SealError("bad_seal", "unsupported blob version");
  if (expectedDir === DIR_A2D) {
    if (kindByte !== KIND_REQUEST) throw new SealError("bad_seal", "invalid request kind");
  } else {
    if (kindByte !== KIND_ACK && kindByte !== KIND_RESULT && kindByte !== KIND_EVENT && kindByte !== KIND_FINAL) {
      throw new SealError("bad_seal", "invalid reply kind");
    }
  }
  if (!constantTimeEqual(kid, kidBytes)) throw new SealError("bad_seal", "kid mismatch");

  const ad = buildBlobAd(expectedDir, deviceIdBytes, nameBytes, bindBytes, header);
  const { kA2d, kD2a } = deriveSessionKeys(rootBytes, scBytes);
  const kDir = expectedDir === DIR_A2D ? kA2d : kD2a;
  const kMsg = deriveMessageKey(kDir, nBytes);
  zeroize(kA2d);
  zeroize(kD2a);
  let padded;
  try {
    padded = trafficGcmDecrypt(kMsg, ad, raw.subarray(BLOB_HEADER_BYTES));
  } finally {
    zeroize(kMsg);
  }
  const data = unpadPlaintext(padded, MAX_SEALED_PLAINTEXT);
  return { kind: KIND_NAMES[kindByte], kindByte, sc: b64urlEncode(scBytes), data };
}

/** Agent -> board: seal a command request. Returns { blob, rid }. */
export function seal(link, sc, name, args = {}, opts = {}) {
  if (!isPlainObject(args)) throw new SealError("bad_seal", "args must be an object");
  const ridBytes = opts.rid ? Buffer.from(asBytes(opts.rid, 16, "bad_seal")) : crypto.randomBytes(16);
  const rid = b64urlEncode(ridBytes);
  const blob = sealWithDir(link, sc, DIR_A2D, KIND_REQUEST, name, ZERO_BIND_16, { rid, args }, opts);
  return { blob, rid };
}

/** Agent <- board: open a reply or event bound to rid. Returns { kind, kindByte, sc, data }. */
export function open(link, name, blob, rid) {
  const ridBytes = asBytes(rid, 16, "bad_seal");
  return openWithDir(link, DIR_D2A, name, blob, ridBytes);
}

/** Board <- agent: open a sealed request blob. Returns { kind, kindByte, sc, rid, args }. */
export function openRequest(link, name, blob) {
  const opened = openWithDir(link, DIR_A2D, name, blob, ZERO_BIND_16);
  if (typeof opened.data.rid !== "string" || !isPlainObject(opened.data.args)) {
    throw new SealError("bad_seal", "invalid request plaintext");
  }
  const ridBytes = b64urlDecode(opened.data.rid, "bad_seal");
  if (ridBytes.length !== 16) throw new SealError("bad_seal", "request rid must be 16 bytes");
  return { kind: opened.kind, kindByte: opened.kindByte, sc: opened.sc, rid: opened.data.rid, args: opened.data.args };
}

/** Board -> agent: seal a reply or event bound to rid. Returns { blob }. */
export function sealReply(link, sc, kind, name, rid, data, opts = {}) {
  const kindByte = typeof kind === "number" ? kind : NAME_TO_KIND[kind];
  if (kindByte !== KIND_ACK && kindByte !== KIND_RESULT && kindByte !== KIND_EVENT && kindByte !== KIND_FINAL) {
    throw new SealError("bad_seal", "invalid reply kind");
  }
  if (!isPlainObject(data)) throw new SealError("bad_seal", "reply data must be an object");
  const ridBytes = asBytes(rid, 16, "bad_seal");
  const blob = sealWithDir(link, sc, DIR_D2A, kindByte, name, ridBytes, data, opts);
  return { blob };
}

// ---- Replay, retry and completion rules ----

export function isMutation(name) {
  return !READ_COMMANDS.has(name);
}

export function isPrivateAllowed(name) {
  return PRIVATE_SEALED_COMMANDS.has(name);
}

export function isTerminalReply(op, kind, replyName, data) {
  if (op === "ask") {
    if (kind === "final" && replyName === "answer") return true;
    if (kind === "result" && replyName === "ask" && isPlainObject(data) && data.ok === false) return true;
    return false;
  }
  if (op === "pkg.install") {
    if (kind === "final" && replyName === "end") return true;
    if (kind === "result" && replyName === "pkg.install" && isPlainObject(data) && data.ok === false) return true;
    return false;
  }
  if (SUBSCRIPTION_COMMANDS.has(op)) {
    return kind === "result" && replyName === op;
  }
  return kind === "result" && replyName === op;
}

export function isSubscriptionEnd(kind, replyName) {
  return kind === "final" && replyName === "end";
}

/** Board-side per-slot replay tracker across current and previous session challenges. */
export function createReplayWindow(initialSc) {
  let current = { sc: b64urlEncode(asBytes(initialSc, 16, "bad_seal")), rids: new Set() };
  let prev = null;

  return {
    get currentSc() {
      return current.sc;
    },
    get prevSc() {
      return prev ? prev.sc : null;
    },
    roll(newSc) {
      prev = current;
      current = { sc: b64urlEncode(asBytes(newSc, 16, "bad_seal")), rids: new Set() };
    },
    checkAndReserve(scInput, ridInput) {
      const sc = b64urlEncode(asBytes(scInput, 16, "bad_seal"));
      const rid = b64urlEncode(asBytes(ridInput, 16, "bad_seal"));
      let target = null;
      if (sc === current.sc) target = current;
      else if (prev && sc === prev.sc) target = prev;
      else throw new SealError("stale_session", "unknown session challenge");

      if (current.rids.has(rid) || (prev && prev.rids.has(rid))) {
        throw new SealError("replay", "duplicate request id");
      }
      if (target.rids.size >= REPLAY_SET_MAX) {
        throw new SealError("busy", "replay set full");
      }
      target.rids.add(rid);
      return true;
    },
  };
}

/** Agent-side subscription event seq tracker (monotonically increasing per session, from 1). */
export function createSeqTracker(initial = {}) {
  const highest = new Map();
  for (const [k, v] of Object.entries(initial)) {
    if (typeof v === "number" && Number.isInteger(v) && v >= 0) highest.set(k, v);
  }
  return {
    accept(scInput, seq) {
      const sc = b64urlEncode(asBytes(scInput, 16, "bad_seal"));
      if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) {
        throw new SealError("bad_seal", "invalid event seq");
      }
      const prev = highest.get(sc) ?? 0;
      if (seq <= prev) throw new SealError("replay", "replayed event seq");
      highest.set(sc, seq);
      return seq;
    },
    highest(scInput) {
      const sc = b64urlEncode(asBytes(scInput, 16, "bad_seal"));
      return highest.get(sc) ?? 0;
    },
    toJSON() {
      return Object.fromEntries(highest);
    },
  };
}

/** Agent-side single-owner pending request enforcing no-reseal for mutations and one terminal reply. */
export function createPendingRequest(link, sc, scVerifiedAt, name, args = {}, opts = {}) {
  if (!isPrivateAllowed(name)) {
    throw new SealError("private_mode", `command ${name} is not allowed in private mode`);
  }
  const mutation = isMutation(name);
  let curSc = b64urlEncode(asBytes(sc, 16, "bad_seal"));
  let curScAt = scVerifiedAt;
  let sealed = seal(link, curSc, name, args, opts);
  let sent = false;
  let done = false;

  return {
    get name() {
      return name;
    },
    get mutation() {
      return mutation;
    },
    get rid() {
      return sealed.rid;
    },
    get sc() {
      return curSc;
    },
    get blob() {
      return sealed.blob;
    },
    get sent() {
      return sent;
    },
    get done() {
      return done;
    },
    markSent() {
      sent = true;
    },
    /** Returns the blob to send. Once a mutation may have left, never reseals; returns identical blob while sc is fresh, else throws outcome_unknown. */
    blobForSend(nowMs = Date.now()) {
      if (!sent) {
        if (!scIsFresh(curScAt, nowMs)) throw new SealError("stale_session", "sc is not fresh");
        sent = true;
        return sealed.blob;
      }
      if (mutation) {
        if (!scIsFresh(curScAt, nowMs)) {
          throw new SealError("outcome_unknown", "mutation sc expired; refusing to reseal");
        }
        return sealed.blob;
      }
      if (!scIsFresh(curScAt, nowMs)) throw new SealError("stale_session", "read sc expired");
      return sealed.blob;
    },
    /** Reseals a read with a fresh rid/sc. Refused for mutations that may have left. */
    resealRead(newSc, newScVerifiedAt, resealOpts = {}) {
      if (mutation && sent) {
        throw new SealError("outcome_unknown", "never reseal a mutation after it may have left");
      }
      curSc = b64urlEncode(asBytes(newSc, 16, "bad_seal"));
      curScAt = newScVerifiedAt;
      sealed = seal(link, curSc, name, args, resealOpts);
      sent = false;
      return sealed;
    },
    /** Opens and validates one incoming reply for this request. Accepts at most one terminal reply. */
    acceptReply(replyName, replyBlob) {
      const opened = open(link, replyName, replyBlob, sealed.rid);
      if (done) {
        return { accepted: false, duplicate: true, terminal: false, ...opened };
      }
      const terminal = isTerminalReply(name, opened.kind, replyName, opened.data);
      if (terminal) done = true;
      return { accepted: true, duplicate: false, terminal, ...opened };
    },
  };
}

// ---- Sealed notes ----

export function buildNotesAd(deviceIdBytes, kidBytes) {
  return Buffer.concat([
    Buffer.from("molty/1 notes", "ascii"),
    Buffer.from([deviceIdBytes.length]),
    deviceIdBytes,
    kidBytes,
  ]);
}

export function notesSeal(link, doc, opts = {}) {
  const { deviceIdBytes, kidBytes, rootBytes } = parseLink(link, "bad_seal");
  if (!isPlainObject(doc)) throw new SealError("bad_seal", "notes doc must be an object");
  const jsonBytes = Buffer.from(canonicalJson(doc), "utf8");
  const padded = padPlaintext(jsonBytes, MAX_NOTES_PLAINTEXT);

  const nBytes = opts.n ? Buffer.from(asBytes(opts.n, 16, "bad_seal")) : crypto.randomBytes(16);
  const kNotes = hkdfSha256(EMPTY_BUF, rootBytes, Buffer.from("molty/1 notes", "ascii"), 32);
  const kMsg = deriveMessageKey(kNotes, nBytes);
  zeroize(kNotes);
  const ad = buildNotesAd(deviceIdBytes, kidBytes);
  const ctAndTag = trafficGcmEncrypt(kMsg, ad, padded, { dir: DIR_A2D, kind: 0, name: "notes" });
  zeroize(kMsg);
  return b64urlEncode(Buffer.concat([Buffer.from([NOTES_VERSION]), nBytes, ctAndTag]));
}

export function notesOpen(link, recordInput) {
  const { deviceIdBytes, kidBytes, rootBytes } = parseLink(link, "bad_seal");
  const raw = asBytes(recordInput, undefined, "bad_seal");
  if (raw.length < NOTES_OVERHEAD + PAD_BLOCK || raw.length > MAX_NOTES_RECORD || (raw.length - NOTES_OVERHEAD) % PAD_BLOCK !== 0) {
    throw new SealError("bad_seal", "invalid notes record length");
  }
  if (raw[0] !== NOTES_VERSION) throw new SealError("bad_seal", "unsupported notes version");
  const nBytes = raw.subarray(1, 17);
  const ctAndTag = raw.subarray(17);

  const kNotes = hkdfSha256(EMPTY_BUF, rootBytes, Buffer.from("molty/1 notes", "ascii"), 32);
  const kMsg = deriveMessageKey(kNotes, nBytes);
  zeroize(kNotes);
  const ad = buildNotesAd(deviceIdBytes, kidBytes);
  let padded;
  try {
    padded = trafficGcmDecrypt(kMsg, ad, ctAndTag);
  } finally {
    zeroize(kMsg);
  }
  return unpadPlaintext(padded, MAX_NOTES_PLAINTEXT);
}

// ---- Inline cues (port of services/relay/src/core/speech.ts parseCues) ----

const CUE_MAX_CHARS = 24;
const CUE_NAMES = new Set([...MOODS, ...ACTIONS]);
const isAsciiWs = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\v" || c === "\f";

export function parseCues(text) {
  let out = "";
  let cut = false;
  const found = [];
  const remove = () => {
    cut = true;
  };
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
    if (c === "]") {
      remove();
      i++;
      continue;
    }
    if (c !== "[") {
      append(c);
      i++;
      continue;
    }
    let close = -1;
    for (let j = i + 1; j <= i + CUE_MAX_CHARS + 1 && j < text.length; j++) {
      const d = text[j];
      if (d === "]") {
        if (j > i + 1) close = j;
        break;
      }
      if (d === "[" || d === "\n" || d === "\r") break;
      if (d === "\\" && (text[j + 1] === "[" || text[j + 1] === "]")) break;
    }
    if (close < 0) {
      remove();
      i++;
      continue;
    }
    const name = text.slice(i + 1, close).trim().toLowerCase().replace(/[ \t-]+/g, "_");
    if (CUE_NAMES.has(name)) found.push([out.length, name]);
    remove();
    i = close + 1;
  }
  const result = out.trim();
  const lead = out.length - out.trimStart().length;
  for (const f of found) f[0] = Math.max(0, f[0] - lead);
  const starts = [];
  for (let k = 0; k < result.length; k++) {
    if (!isAsciiWs(result[k]) && (k === 0 || isAsciiWs(result[k - 1]))) starts.push(k);
  }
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
