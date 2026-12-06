// SPDX-License-Identifier: MIT
// Phase 1 E2E encryption tests for skills/molty/scripts/lib/seal.mjs:
// Noise NNpsk0 fixture replay (both roles, counters 0 and 1) with negative controls,
// cross-language vectors, canonical JSON contract, pairing receipt separation and cleanup,
// sc.get expiry, public randomness isolation, replay/retry/subscription/completion rules,
// private command boundary checks, sealed notes and parseCues parity with speech.ts.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCues as relayParseCues } from "../src/core/speech.js";
// @ts-expect-error -- plain ESM module outside relay tsconfig rootDir
import * as seal from "../../../skills/molty/scripts/lib/seal.mjs";

const fxApi = seal._fixture;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const FIXTURE_DIR = path.join(ROOT, "tools/e2e-fixture");
const FIXTURE_PATH = path.join(FIXTURE_DIR, "noise-nnpsk0.json");
const VECTORS_PATH = path.join(FIXTURE_DIR, "vectors.json");
const CONFORMANCE_PATH = path.join(FIXTURE_DIR, "conformance.json");
const SEAL_PATH = path.join(ROOT, "skills/molty/scripts/lib/seal.mjs");

function replayNoiseFixture(
  fixturePath: string,
  opts: { flipPrologue?: boolean; flipPsk?: boolean; swapSplit?: boolean } = {},
) {
  const fx = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
  const psk = Buffer.from(fx.psk, "hex");
  const prologue = Buffer.from(fx.prologue, "hex");
  const eInitPriv = Buffer.from(fx.e_init_priv, "hex");
  const eRespPriv = Buffer.from(fx.e_resp_priv, "hex");
  const p = Buffer.from(fx.p, "hex");

  if (opts.flipPrologue) prologue[prologue.length - 1] ^= 0x01;
  if (opts.flipPsk) psk[0] ^= 0x01;

  const initHs = fxApi.noiseInit(psk, prologue);
  const m1 = fxApi.noiseWriteM1(initHs, Buffer.from(fx.m1_payload, "utf8"), eInitPriv);
  if (m1.toString("hex") !== fx.m1) throw new Error("m1 mismatch");

  const respHs = fxApi.noiseInit(psk, prologue);
  const gotP1 = fxApi.noiseReadM1(respHs, Buffer.from(fx.m1, "hex"));
  if (gotP1.toString("utf8") !== fx.m1_payload) throw new Error("m1 payload mismatch");

  const respOut = fxApi.noiseWriteM2(respHs, Buffer.from(fx.m2_payload, "utf8"), eRespPriv);
  if (respOut.m2.toString("hex") !== fx.m2) throw new Error("m2 mismatch");

  const initOut = fxApi.noiseReadM2(initHs, Buffer.from(fx.m2, "hex"));
  if (initOut.payload.toString("utf8") !== fx.m2_payload) throw new Error("m2 payload mismatch");
  if (initOut.h.toString("hex") !== fx.h || respOut.h.toString("hex") !== fx.h) {
    throw new Error("h mismatch");
  }

  for (const out of [initOut, respOut]) {
    const k1 = opts.swapSplit ? out.k2 : out.k1;
    const k2 = opts.swapSplit ? out.k1 : out.k2;
    const c1 = fxApi.noiseAeadEncrypt(k1, 0, Buffer.alloc(0), p);
    if (c1.toString("hex") !== fx.c1) throw new Error("c1 mismatch");
    const c1n1 = fxApi.noiseAeadEncrypt(k1, 1, Buffer.alloc(0), p);
    if (c1n1.toString("hex") !== fx.c1_n1) throw new Error("c1_n1 mismatch");
    const c2 = fxApi.noiseAeadEncrypt(k2, 0, Buffer.alloc(0), p);
    if (c2.toString("hex") !== fx.c2) throw new Error("c2 mismatch");
  }
  return { fx, initOut, respOut };
}

function makePairedLink(deviceId = "molty-0123456789abcdef0123456789abcdef") {
  const invite = seal.formatInvite(crypto.randomBytes(32));
  const sc = crypto.randomBytes(16);
  const ps = seal.pairStart(invite, deviceId, "agent-1");
  const rs = seal.responderAccept(invite, deviceId, ps.m1, sc);
  const po = seal.pairOffer(ps.state, rs.m2);
  seal.responderVerifyConfirm(rs.state, po.confirm);
  const rcpt = seal.responderReceipt(rs.state, true);
  const link = seal.pairFinish(po.state, rcpt);
  return { link, sc: po.sc, invite };
}

function expectCode(fn: () => unknown, code: string) {
  let caught: any;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught, `expected SealError(${code})`).toBeDefined();
  expect(caught.code).toBe(code);
}

/** Seals raw bytes directly as a traffic reply for testing decode-side rejection of invalid JSON/BOM/depth/surrogates. */
function sealRawReplyBytes(link: any, scB64: string, name: string, ridB64: string, raw: Buffer) {
  const scBytes = seal.b64urlDecode(scB64);
  const ridBytes = seal.b64urlDecode(ridB64);
  const kidBytes = Buffer.from(link.kid, "hex");
  const rootBytes = seal.b64urlDecode(link.root);
  const nBytes = crypto.randomBytes(16);
  const header = seal.buildBlobHeader(seal.KIND_RESULT, kidBytes, scBytes, nBytes);
  const ad = seal.buildBlobAd(
    seal.DIR_D2A,
    Buffer.from(link.device_id, "ascii"),
    Buffer.from(name, "ascii"),
    ridBytes,
    header,
  );
  const padded = Buffer.alloc(Math.ceil(raw.length / seal.PAD_BLOCK) * seal.PAD_BLOCK);
  raw.copy(padded);
  const { kD2a } = seal.deriveSessionKeys(rootBytes, scBytes);
  const kMsg = seal.deriveMessageKey(kD2a, nBytes);
  const cipher = crypto.createCipheriv("aes-256-gcm", kMsg, Buffer.alloc(12));
  cipher.setAAD(ad);
  const ct = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  return seal.b64urlEncode(Buffer.concat([header, ct]));
}

function sealRawReplyJson(link: any, scB64: string, name: string, ridB64: string, rawJson: string) {
  return sealRawReplyBytes(link, scB64, name, ridB64, Buffer.from(rawJson, "utf8"));
}

function sealRawRequestBytes(link: any, scB64: string, name: string, raw: Buffer) {
  const scBytes = seal.b64urlDecode(scB64);
  const kidBytes = Buffer.from(link.kid, "hex");
  const rootBytes = seal.b64urlDecode(link.root);
  const nBytes = crypto.randomBytes(16);
  const header = seal.buildBlobHeader(seal.KIND_REQUEST, kidBytes, scBytes, nBytes);
  const ad = seal.buildBlobAd(
    seal.DIR_A2D,
    Buffer.from(link.device_id, "ascii"),
    Buffer.from(name, "ascii"),
    Buffer.alloc(16),
    header,
  );
  const padded = Buffer.alloc(Math.ceil(raw.length / seal.PAD_BLOCK) * seal.PAD_BLOCK);
  raw.copy(padded);
  const { kA2d } = seal.deriveSessionKeys(rootBytes, scBytes);
  const kMsg = seal.deriveMessageKey(kA2d, nBytes);
  const cipher = crypto.createCipheriv("aes-256-gcm", kMsg, Buffer.alloc(12));
  cipher.setAAD(ad);
  const ct = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  return seal.b64urlEncode(Buffer.concat([header, ct]));
}

describe("seal.mjs: module constraints and public API surface", () => {
  it("imports only Node built-in modules and keeps raw AEAD/deterministic hooks off the public surface", () => {
    const src = fs.readFileSync(SEAL_PATH, "utf8");
    const imports = [...src.matchAll(/^\s*import\s+.*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(imports).toEqual(["node:crypto", "node:fs"]);

    // No raw AEAD or observer export on the public module surface.
    expect((seal as any).noiseAeadEncrypt).toBeUndefined();
    expect((seal as any).noiseAeadDecrypt).toBeUndefined();
    expect((seal as any)._setTrafficSealObserver).toBeUndefined();
  });

  it("Blocker 3: public seal, sealReply and notesSeal ignore caller randomness and draw fresh n every call", () => {
    const { link, sc, invite } = makePairedLink();
    const fixedN = Buffer.alloc(16, 0xaa);
    const fixedRid = Buffer.alloc(16, 0xbb);

    const s1 = (seal.seal as any)(link, sc, "show", { text: "a" }, { n: fixedN, rid: fixedRid });
    const s2 = (seal.seal as any)(link, sc, "show", { text: "a" }, { n: fixedN, rid: fixedRid });
    const n1 = seal.b64urlDecode(s1.blob).subarray(26, 42);
    const n2 = seal.b64urlDecode(s2.blob).subarray(26, 42);
    expect(n1.equals(fixedN)).toBe(false);
    expect(n2.equals(fixedN)).toBe(false);
    expect(n1.equals(n2)).toBe(false);
    expect(s1.rid).not.toBe(seal.b64urlEncode(fixedRid));
    expect(s1.rid).not.toBe(s2.rid);

    const r1 = (seal.sealReply as any)(link, sc, "result", "show", s1.rid, { ok: true }, { n: fixedN });
    const r2 = (seal.sealReply as any)(link, sc, "result", "show", s1.rid, { ok: true }, { n: fixedN });
    const rn1 = seal.b64urlDecode(r1.blob).subarray(26, 42);
    const rn2 = seal.b64urlDecode(r2.blob).subarray(26, 42);
    expect(rn1.equals(fixedN)).toBe(false);
    expect(rn1.equals(rn2)).toBe(false);

    const note1 = (seal.notesSeal as any)(link, { k: "v" }, { n: fixedN });
    const note2 = (seal.notesSeal as any)(link, { k: "v" }, { n: fixedN });
    const nn1 = seal.b64urlDecode(note1).subarray(1, 17);
    const nn2 = seal.b64urlDecode(note2).subarray(1, 17);
    expect(nn1.equals(fixedN)).toBe(false);
    expect(nn1.equals(nn2)).toBe(false);
  });
});

describe("seal.mjs: Noise NNpsk0 fixture replay, counter-one oracle and cleanup", () => {
  it("replays noise-nnpsk0.json byte for byte in both roles including counter-one oracle", () => {
    const { fx, initOut, respOut } = replayNoiseFixture(FIXTURE_PATH);
    expect(fx.suite).toBe(seal.PROTOCOL_NAME);
    expect(initOut.k1.equals(respOut.k1)).toBe(true);
    expect(initOut.k2.equals(respOut.k2)).toBe(true);

    // Confirm little-endian counter 1 does NOT match the big-endian c1_n1 oracle.
    const leNonce = Buffer.alloc(12);
    leNonce.writeBigUInt64LE(1n, 4);
    const cipher = crypto.createCipheriv("aes-256-gcm", initOut.k1, leNonce);
    const leCt = Buffer.concat([cipher.update(Buffer.from(fx.p, "hex")), cipher.final(), cipher.getAuthTag()]);
    expect(leCt.toString("hex")).not.toBe(fx.c1_n1);
  });

  it("negative controls: swapped k1/k2, flipped prologue byte, flipped psk byte and deleted fixture all fail", () => {
    expect(() => replayNoiseFixture(FIXTURE_PATH, { swapSplit: true })).toThrow(/c1 mismatch/);
    expect(() => replayNoiseFixture(FIXTURE_PATH, { flipPrologue: true })).toThrow(/m1 mismatch/);
    expect(() => replayNoiseFixture(FIXTURE_PATH, { flipPsk: true })).toThrow(/m1 mismatch/);
    const missing = path.join(os.tmpdir(), `molty-missing-fixture-${Date.now()}.json`);
    expect(() => replayNoiseFixture(missing)).toThrow(/ENOENT/);
  });

  it("rejects all-zero X25519 output, wipes PKCS#8 import buffers, erases failure paths and retires failed initiator state", () => {
    const priv = Buffer.from("202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f", "hex");
    const zeroPub = Buffer.alloc(32);
    expectCode(() => seal.x25519DH(priv, zeroPub), "bad_invite");

    // Spy on Buffer.concat to ensure temporary PKCS#8 buffers holding priv are zeroized before return.
    const origConcat = Buffer.concat;
    const pkcs8Seen: Buffer[] = [];
    (Buffer as any).concat = (list: Uint8Array[], totalLength?: number) => {
      const out = origConcat(list, totalLength);
      if (out.length === 48 && out.subarray(16).equals(priv)) pkcs8Seen.push(out);
      return out;
    };
    try {
      const pub = seal.x25519PublicKey(priv);
      const otherPriv = Buffer.from("404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f", "hex");
      const otherPub = seal.x25519PublicKey(otherPriv);
      const shared = seal.x25519DH(priv, otherPub);
      expect(pub.length).toBe(32);
      expect(shared.length).toBe(32);
    } finally {
      Buffer.concat = origConcat;
    }
    expect(pkcs8Seen.length).toBe(2);
    for (const buf of pkcs8Seen) {
      expect(buf.every((b) => b === 0)).toBe(true);
    }

    // Handshake secrets erased on success, bad m1 tag, and failed m2 (and initiator state retired).
    const fx = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));
    const initHs = fxApi.noiseInit(Buffer.from(fx.psk, "hex"), Buffer.from(fx.prologue, "hex"));
    fxApi.noiseWriteM1(initHs, Buffer.from(fx.m1_payload, "utf8"), priv);
    fxApi.noiseReadM2(initHs, Buffer.from(fx.m2, "hex"));
    for (const buf of [initHs.ck, initHs.k, initHs.psk, initHs.ePriv]) {
      expect(buf.every((b: number) => b === 0)).toBe(true);
    }

    const respHs = fxApi.noiseInit(Buffer.from(fx.psk, "hex"), Buffer.from(fx.prologue, "hex"));
    const badM1 = Buffer.from(fx.m1, "hex");
    badM1[badM1.length - 1] ^= 0xff;
    expectCode(() => fxApi.noiseReadM1(respHs, badM1), "bad_invite");
    for (const buf of [respHs.ck, respHs.k, respHs.psk]) {
      expect(buf.every((b: number) => b === 0)).toBe(true);
    }

    // Failed pairOffer (bad m2 tag) erases hs and retires initiator state so a retry with valid m2 fails.
    const ps = fxApi.pairStart(fx.invite, fx.device_id, "test-agent", priv);
    const savedHs = ps.state.hs;
    const badM2 = Buffer.from(fx.m2, "hex");
    badM2[badM2.length - 1] ^= 0x01;
    expectCode(() => seal.pairOffer(ps.state, seal.b64urlEncode(badM2)), "bad_invite");
    expect(ps.state.hs).toBeNull();
    for (const buf of [savedHs.ck, savedHs.k, savedHs.psk, savedHs.ePriv]) {
      expect(buf.every((b: number) => b === 0)).toBe(true);
    }
    expectCode(() => seal.pairOffer(ps.state, seal.b64urlEncode(Buffer.from(fx.m2, "hex"))), "bad_invite");
  });
});

describe("seal.mjs: cross-language vectors, canonical JSON and Python stdlib check", () => {
  it("matches vectors.json byte for byte across derivations, pairing, sc.get, blobs, notes, canonical JSON and cues", () => {
    const vec = JSON.parse(fs.readFileSync(VECTORS_PATH, "utf8"));
    const { fx, initOut } = replayNoiseFixture(FIXTURE_PATH);

    expect(initOut.h.toString("hex")).toBe(vec.h);
    expect(initOut.k1.toString("hex")).toBe(vec.k1);
    expect(initOut.k2.toString("hex")).toBe(vec.k2);

    const d = seal.deriveRootAndSubkeys(initOut.h, initOut.k1, initOut.k2);
    expect(d.root.toString("hex")).toBe(vec.root);
    expect(d.kidHex).toBe(vec.kid);
    expect(d.kConf.toString("hex")).toBe(vec.k_conf);
    expect(d.kRcpt.toString("hex")).toBe(vec.k_rcpt);
    expect(d.kSc.toString("hex")).toBe(vec.k_sc);
    expect(d.kNotes.toString("hex")).toBe(vec.k_notes);

    const swapped = seal.deriveRootAndSubkeys(initOut.h, initOut.k2, initOut.k1);
    expect(swapped.root.toString("hex")).not.toBe(vec.root);

    const ps = fxApi.pairStart(vec.invite, vec.device_id, "test-agent", Buffer.from(fx.e_init_priv, "hex"));
    expect(ps.inviteId).toBe(vec.invite_id);
    expect(ps.m1).toBe(seal.b64urlEncode(Buffer.from(fx.m1, "hex")));

    const rs = fxApi.responderAccept(vec.invite, vec.device_id, ps.m1, Buffer.from(fx.sc, "hex"), Buffer.from(fx.e_resp_priv, "hex"));
    expect(rs.name).toBe("test-agent");
    expect(rs.m2).toBe(seal.b64urlEncode(Buffer.from(fx.m2, "hex")));

    const po = fxApi.pairOffer(ps.state, rs.m2, Buffer.from(vec.crid, "hex"));
    expect(po.confirm).toBe(vec.confirm);
    expect(po.sc).toBe(vec.session.sc);

    seal.responderVerifyConfirm(rs.state, po.confirm);
    expect(seal.responderReceipt(rs.state, true)).toBe(vec.receipt_ok);

    const rsRej = fxApi.responderAccept(vec.invite, vec.device_id, ps.m1, Buffer.from(fx.sc, "hex"), Buffer.from(fx.e_resp_priv, "hex"));
    seal.responderVerifyConfirm(rsRej.state, po.confirm);
    expect(seal.responderReceipt(rsRej.state, false)).toBe(vec.receipt_reject);
    expect(rsRej.state.root.every((b: number) => b === 0)).toBe(true);

    const link = seal.pairFinish(po.state, vec.receipt_ok, { pairedAt: "2026-12-06T00:00:00.000Z" });
    expect(link.root).toBe(vec.root_b64);
    expect(link.kid).toBe(vec.kid);

    const q = fxApi.scQuery(link, Buffer.from(vec.sc_get.q_hex, "hex"), 1700000000000);
    expect(q.q).toBe(vec.sc_get.q);
    const rep = seal.scAnswer(link, q.q, Buffer.from(vec.sc_get.sc_hex, "hex"));
    expect(rep).toEqual({ sc: vec.sc_get.sc, t: vec.sc_get.t });
    expect(seal.scVerify(link, q, rep, { now: 1700000001000 })).toBe(vec.sc_get.sc);

    const reqV = vec.blobs.request;
    const reqSealed = fxApi.seal(link, vec.session.sc, reqV.name, reqV.args, Buffer.from(reqV.rid_hex, "hex"), Buffer.from(reqV.n_hex, "hex"));
    expect(reqSealed).toEqual({ blob: reqV.blob, rid: reqV.rid });
    const reqOpened = seal.openRequest(link, reqV.name, reqSealed.blob);
    expect(reqOpened.rid).toBe(reqV.rid);
    expect(reqOpened.args).toEqual(reqV.args);

    for (const k of ["ack", "result", "event", "final"] as const) {
      const bv = vec.blobs[k];
      const { blob } = fxApi.sealReply(link, vec.session.sc, bv.kind, bv.name, bv.rid, bv.data, Buffer.from(bv.n_hex, "hex"));
      expect(blob).toBe(bv.blob);
      const opened = seal.open(link, bv.name, blob, bv.rid);
      expect(opened.kind).toBe(bv.kind);
      expect(opened.kindByte).toBe(bv.kind_byte);
      expect(opened.data).toEqual(bv.data);
    }

    const notesRec = fxApi.notesSeal(link, vec.notes.doc, Buffer.from(vec.notes.n_hex, "hex"));
    expect(notesRec).toBe(vec.notes.record);
    expect(seal.notesOpen(link, notesRec)).toEqual(vec.notes.doc);

    for (const entry of vec.canonical_json) {
      expect(Buffer.from(seal.canonicalJson(entry.value), "utf8").toString("hex")).toBe(entry.hex);
    }

    for (const c of vec.cues) {
      expect(seal.parseCues(c.input)).toEqual({ text: c.text, marks: c.marks });
      expect(relayParseCues(c.input)).toEqual({ text: c.text, marks: c.marks });
    }
  });

  it("Blocker 2: canonical JSON contract matches Go on U+2028, UTF-8 sort, -0, safe integers and rejects lone surrogates/unsafe ints", () => {
    // 1,500 U+2028 line separators take 4,508 bytes (literal UTF-8, not \u2028) and round-trip in notes.
    const { link, sc, invite } = makePairedLink();
    const lsDoc = { x: "\u2028".repeat(1500) };
    expect(Buffer.byteLength(seal.canonicalJson(lsDoc), "utf8")).toBe(4508);
    expect(seal.notesOpen(link, seal.notesSeal(link, lsDoc))).toEqual(lsDoc);

    // UTF-8 byte order (code point order): U+E000 before U+10000.
    expect(seal.canonicalJson({ "\u{10000}": 1, "\uE000": 2 })).toBe('{"\uE000":2,"\u{10000}":1}');
    expect(seal.canonicalJson({ z: -0 })).toBe('{"z":0}');
    expect(seal.canonicalJson({ max: 9007199254740991, min: -9007199254740991 })).toBe(
      '{"max":9007199254740991,"min":-9007199254740991}',
    );

    // Out-of-safe-range numbers, non-finite numbers and lone surrogates refused on encode.
    expectCode(() => seal.canonicalJson({ x: 9007199254740992 }), "bad_seal");
    expectCode(() => seal.canonicalJson({ x: -9007199254740992 }), "bad_seal");
    expectCode(() => seal.canonicalJson({ x: 1e20 }), "bad_seal");
    expectCode(() => seal.canonicalJson({ x: Number.NaN }), "bad_seal");
    expectCode(() => seal.canonicalJson({ x: Number.POSITIVE_INFINITY }), "bad_seal");
    expectCode(() => seal.canonicalJson({ x: "\uD800" }), "bad_seal");
    expectCode(() => seal.canonicalJson({ x: "\uDC00" }), "bad_seal");
    expectCode(() => seal.canonicalJson({ "\uD800": 1 }), "bad_seal");

    // On decode: unsafe integer 9007199254740993 and escaped lone high surrogate \ud800 are rejected, never rounded/kept.
    const rid = seal.b64urlEncode(crypto.randomBytes(16));
    const unsafeIntBlob = sealRawReplyJson(link, sc, "status", rid, '{"ok":true,"x":9007199254740993}');
    expectCode(() => seal.open(link, "status", unsafeIntBlob, rid), "bad_seal");

    const loneSurrogateBlob = sealRawReplyJson(link, sc, "status", rid, '{"ok":true,"x":"\\ud800"}');
    expectCode(() => seal.open(link, "status", loneSurrogateBlob, rid), "bad_seal");
  });

  it("Python stdlib script independently verifies vectors.json from h, k1 and k2", () => {
    const out = execFileSync("python3", [path.join(FIXTURE_DIR, "verify_vectors.py")], { encoding: "utf8" });
    expect(out.trim()).toBe("verify_vectors.py: ok");
  });
});

describe("seal.mjs: pairing receipt separation, responder decision validation and rejection", () => {
  it("spy on traffic GCM sealer counts zero calls during pairing", () => {
    let calls = 0;
    fxApi.setTrafficSealObserver(() => {
      calls++;
    });
    try {
      const { link, sc, invite } = makePairedLink();
      expect(calls).toBe(0);
      seal.seal(link, sc, "show", { text: "hi" });
      expect(calls).toBe(1);
    } finally {
      fxApi.setTrafficSealObserver(null);
    }
  });

  it("rejects non-boolean responderReceipt input leaving decision pending, erases root on decline, and enforces receipt binding", () => {
    const deviceId = "molty-0123456789abcdef0123456789abcdef";
    const invite = seal.formatInvite(crypto.randomBytes(32));
    const sc = crypto.randomBytes(16);

    const ps1 = seal.pairStart(invite, deviceId, "agent-1");
    const rs1 = seal.responderAccept(invite, deviceId, ps1.m1, sc);
    const po1 = seal.pairOffer(ps1.state, rs1.m2);
    seal.responderVerifyConfirm(rs1.state, po1.confirm);

    // Malformed non-boolean approval leaves responder state confirmed/pending.
    for (const bad of ["false", "true", 1, 0, null, undefined]) {
      expectCode(() => seal.responderReceipt(rs1.state, bad), "bad_seal");
      expect(rs1.state.stage).toBe("confirmed");
    }

    const ps2 = seal.pairStart(invite, deviceId, "agent-2");
    const rs2 = seal.responderAccept(invite, deviceId, ps2.m1, sc);
    const po2 = seal.pairOffer(ps2.state, rs2.m2);
    seal.responderVerifyConfirm(rs2.state, po2.confirm);
    const otherApproved = seal.responderReceipt(rs2.state, true);

    const ps3 = seal.pairStart(invite, deviceId, "agent-3");
    const rs3 = seal.responderAccept(invite, deviceId, ps3.m1, sc);
    const po3 = seal.pairOffer(ps3.state, rs3.m2);
    seal.responderVerifyConfirm(rs3.state, po3.confirm);
    const rejectedReceipt = seal.responderReceipt(rs3.state, false);
    expect(rs3.state.root.every((b: number) => b === 0)).toBe(true);

    expectCode(() => seal.pairFinish(po3.state, rejectedReceipt), "not_confirmed");
    expectCode(() => seal.pairFinish(po1.state, ""), "not_confirmed");
    expectCode(() => seal.pairFinish(po1.state, null), "not_confirmed");
    expectCode(() => seal.pairFinish(po1.state, otherApproved), "not_confirmed");
    expectCode(() => seal.pairFinish(po1.state, po1.confirm), "not_confirmed");
    const confRaw = seal.b64urlDecode(po1.confirm);
    const forged = seal.b64urlEncode(Buffer.concat([Buffer.from([0x01]), confRaw.subarray(16)]));
    expectCode(() => seal.pairFinish(po1.state, forged), "not_confirmed");

    const okReceipt = seal.responderReceipt(rs1.state, true);
    const link = seal.pairFinish(po1.state, okReceipt);
    expect(link.kid).toMatch(/^[0-9a-f]{16}$/);
  });

  it("rejects malformed or legacy invites before any Noise step", () => {
    const dev = "molty-0123456789abcdef0123456789abcdef";
    for (const bad of ["", "ABCDEF12", "mi1.short", "mi2." + "A".repeat(43), "mi1." + "!".repeat(43)]) {
      expectCode(() => seal.pairStart(bad, dev, "agent"), "bad_invite");
    }
  });
});

describe("seal.mjs: sc.get authentication and fail-closed expiry", () => {
  it("Blocker 1: rejects bare q string, missing/zero/invalid timestamp, wrong kid, wrong tag or expired reply", () => {
    const { link } = makePairedLink();
    const scBytes = crypto.randomBytes(16);
    const t0 = 1700000000000;
    const q = seal.scQuery(link, { now: t0 });
    const rep = seal.scAnswer(link, q.q, scBytes);

    expect(seal.scVerify(link, q, rep, { now: t0 + 10_000 })).toBe(seal.b64urlEncode(scBytes));
    expectCode(() => seal.scVerify(link, q, rep, { now: t0 + 10_001 }), "bad_seal");
    expectCode(() => seal.scVerify(link, q, rep, { now: t0 - 1 }), "bad_seal");

    // Fail closed when given bare q string or missing/invalid timestamp (even with valid MAC).
    expectCode(() => seal.scVerify(link, q.q, rep, { now: t0 + 10_001 }), "bad_seal");
    expectCode(() => seal.scVerify(link, q.q, rep, { now: t0 }), "bad_seal");
    expectCode(() => seal.scVerify(link, { kid: q.kid, q: q.q }, rep, { now: t0 }), "bad_seal");
    expectCode(() => seal.scVerify(link, { ...q, at: 0 }, rep, { now: t0 }), "bad_seal");
    expectCode(() => seal.scVerify(link, { ...q, at: Number.NaN }, rep, { now: t0 }), "bad_seal");
    expectCode(() => seal.scVerify(link, { kid: "deadbeef01234567", q: q.q, at: q.at }, rep, { now: t0 }), "bad_seal");

    const q2 = seal.scQuery(link, { now: t0 });
    expectCode(() => seal.scVerify(link, q2, rep, { now: t0 }), "bad_seal");
    expectCode(
      () => seal.scVerify({ ...link, device_id: "molty-fedcba9876543210fedcba9876543210" }, q, rep, { now: t0 }),
      "bad_seal",
    );
    const badT = seal.b64urlDecode(rep.t);
    badT[0] ^= 0x01;
    expectCode(() => seal.scVerify(link, q, { sc: rep.sc, t: seal.b64urlEncode(badT) }, { now: t0 }), "bad_seal");

    expect(seal.scIsFresh(t0, t0 + seal.SC_FRESH_MS - 1)).toBe(true);
    expect(seal.scIsFresh(t0, t0 + seal.SC_FRESH_MS)).toBe(false);
  });
});

describe("seal.mjs: sealed blob binding, limits, private command boundary and notes", () => {
  it("rejects blobs moved across device, slot, kid (same root), command name, direction, kind or rid", () => {
    const { link, sc, invite } = makePairedLink();
    const { link: otherSlot } = makePairedLink();
    const otherDev = { ...link, device_id: "molty-fedcba9876543210fedcba9876543210" };
    const sameRootOtherKid = { ...link, kid: "deadbeef01234567" };

    const { blob, rid } = seal.seal(link, sc, "show", { text: "canary" });
    expectCode(() => seal.openRequest(otherDev, "show", blob), "bad_seal");
    expectCode(() => seal.openRequest(otherSlot, "show", blob), "bad_seal");
    expectCode(() => seal.openRequest(sameRootOtherKid, "show", blob), "bad_seal");
    expectCode(() => seal.openRequest(link, "ask", blob), "bad_seal");
    expectCode(() => seal.open(link, "show", blob, rid), "bad_seal");

    const { blob: replyBlob } = seal.sealReply(link, sc, "result", "show", rid, { ok: true });
    const otherRid = seal.b64urlEncode(crypto.randomBytes(16));
    expectCode(() => seal.open(link, "show", replyBlob, otherRid), "bad_seal");
    expectCode(() => seal.openRequest(link, "show", replyBlob), "bad_seal");

    const raw = seal.b64urlDecode(replyBlob);
    raw[1] = seal.KIND_FINAL;
    expectCode(() => seal.open(link, "show", seal.b64urlEncode(raw), rid), "bad_seal");
  });

  it("enforces format-only 33,792-byte ceiling and private client boundary rules (4,096-byte show.text and atlas layouts)", () => {
    const { link, sc, invite } = makePairedLink();
    const t0 = 1700000000000;

    // Low-level format sealer accepts synthetic 32,768-byte args and enforces 33,792-byte padded ceiling.
    const synthVal = "a".repeat(32768 - '{"x":""}'.length);
    const { blob } = fxApi.seal(link, sc, "show", { x: synthVal });
    expect(blob.length).toBeLessThan(65536);

    const overhead = '{"args":{"x":""},"rid":""}'.length + 22;
    const exactVal = "b".repeat(seal.MAX_SEALED_PLAINTEXT - overhead);
    const exact = fxApi.seal(link, sc, "show", { x: exactVal });
    expect(seal.openRequest(link, "show", exact.blob).args.x).toBe(exactVal);
    expectCode(() => fxApi.seal(link, sc, "show", { x: exactVal + "b" }), "too_large");

    // Private client boundary: show.text 4,096-byte limit.
    const okShow = seal.createPendingRequest(link, sc, t0, "show", { text: "s".repeat(4096) });
    expect(okShow.name).toBe("show");
    expectCode(() => seal.createPendingRequest(link, sc, t0, "show", { text: "s".repeat(4097) }), "too_large");

    // Private client boundary: atlas.load, bundled atlas/atlas layout, and resolved layouts with an atlas item refused.
    expect(seal.isPrivateAllowed("atlas.load")).toBe(false);
    expectCode(() => seal.createPendingRequest(link, sc, t0, "atlas.load", {}), "private_mode");
    expectCode(
      () => seal.createPendingRequest(link, sc, t0, "scene.play", { pkg: "atlas", layout: "atlas" }),
      "private_mode",
    );
    expectCode(
      () => seal.createPendingRequest(link, sc, t0, "scene.queue", { pkg: "atlas", layout: "atlas" }),
      "private_mode",
    );
    expectCode(
      () =>
        seal.createPendingRequest(
          link,
          sc,
          t0,
          "scene.play",
          { pkg: "custom", layout: "sky" },
          { layout: { items: [{ k: "atlas", r: 1 }] } },
        ),
      "private_mode",
    );
    // Non-atlas layout is allowed.
    const okScene = seal.createPendingRequest(
      link,
      sc,
      t0,
      "scene.play",
      { pkg: "rhythm", layout: "clock" },
      { layout: { items: [{ k: "beat", r: 0.672 }] } },
    );
    expect(okScene.name).toBe("scene.play");
  });

  it("notes: isolates kid binding (same root), rejects other device; 6,080-byte doc fits 8 KiB cap; +1 byte is too_large", () => {
    const { link } = makePairedLink();
    const { link: otherSlot } = makePairedLink();
    const otherDev = { ...link, device_id: "molty-fedcba9876543210fedcba9876543210" };
    const sameRootOtherKid = { ...link, kid: "deadbeef01234567" };

    const rec = seal.notesSeal(link, { k: "v" });
    expectCode(() => seal.notesOpen(otherSlot, rec), "bad_seal");
    expectCode(() => seal.notesOpen(sameRootOtherKid, rec), "bad_seal");
    expectCode(() => seal.notesOpen(otherDev, rec), "bad_seal");

    const exactVal = "n".repeat(seal.MAX_NOTES_PLAINTEXT - '{"d":""}'.length);
    const maxRec = seal.notesSeal(link, { d: exactVal });
    expect(maxRec.length).toBeLessThanOrEqual(8192);
    expect(seal.notesOpen(link, maxRec)).toEqual({ d: exactVal });
    expectCode(() => seal.notesSeal(link, { d: exactVal + "n" }), "too_large");
  });
});

describe("seal.mjs: replay sets, atomic state transitions, subscriptions and completion rules", () => {
  it("board replay window checks both live sessions, isolates slots, rolls atomically and is idempotent on repeat sc", () => {
    const sc1 = seal.b64urlEncode(crypto.randomBytes(16));
    const sc2 = seal.b64urlEncode(crypto.randomBytes(16));
    const sc3 = seal.b64urlEncode(crypto.randomBytes(16));
    const winA = seal.createReplayWindow(sc1);
    const winB = seal.createReplayWindow(sc1);

    const rid1 = seal.b64urlEncode(crypto.randomBytes(16));
    expect(winA.checkAndReserve(sc1, rid1)).toBe(true);
    expectCode(() => winA.checkAndReserve(sc1, rid1), "replay");

    // Invalid 1-byte sc to roll leaves window untouched.
    expectCode(() => winA.roll(Buffer.from([0x01])), "bad_seal");
    expect(winA.currentSc).toBe(sc1);
    expect(winA.prevSc).toBeNull();

    // Repeat roll with current sc1 is idempotent and retains reservations across a later roll.
    winA.roll(sc1);
    expect(winA.currentSc).toBe(sc1);
    expect(winA.prevSc).toBeNull();

    winA.roll(sc2);
    expectCode(() => winA.checkAndReserve(sc2, rid1), "replay");
    expectCode(() => winA.checkAndReserve(sc1, rid1), "replay");
    expectCode(() => winA.checkAndReserve(sc3, rid1), "stale_session");
    expectCode(() => winA.checkAndReserve(sc2, rid1), "replay");

    for (let i = 0; i < seal.REPLAY_SET_MAX; i++) {
      winB.checkAndReserve(sc1, seal.b64urlEncode(crypto.randomBytes(16)));
    }
    expectCode(() => winB.checkAndReserve(sc1, seal.b64urlEncode(crypto.randomBytes(16))), "busy");
    expectCode(() => winA.checkAndReserve(sc1, rid1), "replay");
  });

  it("seq tracker rejects duplicates, backwards seq and non-positive seq", () => {
    const sc1 = seal.b64urlEncode(crypto.randomBytes(16));
    const tracker = seal.createSeqTracker();
    expect(tracker.accept(sc1, 1)).toBe(1);
    expect(tracker.accept(sc1, 2)).toBe(2);
    expectCode(() => tracker.accept(sc1, 2), "replay");
    expectCode(() => tracker.accept(sc1, 1), "replay");
    expectCode(() => tracker.accept(sc1, 0), "bad_seal");
  });

  it("enforces atomic resealRead, refuses resealing completed reads, validates terminal payloads and routes subscriptions", () => {
    const { link, sc: sc1 } = makePairedLink();
    const sc2 = seal.b64urlEncode(crypto.randomBytes(16));
    const t0 = 1700000000000;

    // Mutation never reseals after send.
    const mut = seal.createPendingRequest(link, sc1, t0, "show", { text: "once" });
    const b1 = mut.blobForSend(t0 + 1000);
    const b2 = mut.blobForSend(t0 + 120_000);
    expect(b2).toBe(b1);
    expectCode(() => mut.resealRead(sc2, t0 + 180_000), "outcome_unknown");
    expectCode(() => mut.blobForSend(t0 + seal.SC_FRESH_MS), "outcome_unknown");

    // Read: invalid reseal leaves live state unchanged; valid reseal works; resealing after completion is refused.
    const rd = seal.createPendingRequest(link, sc1, t0, "status", {});
    const oldRid = rd.rid;
    const oldBlob = rd.blob;
    expectCode(() => rd.resealRead(Buffer.from([0x01]), t0 + 300_000), "bad_seal");
    expect(rd.sc).toBe(sc1);
    expect(rd.rid).toBe(oldRid);
    expect(rd.blob).toBe(oldBlob);
    expectCode(() => rd.blobForSend(t0 + seal.SC_FRESH_MS), "stale_session");

    rd.resealRead(sc2, t0 + 300_000);
    expect(rd.rid).not.toBe(oldRid);
    expect(rd.sc).toBe(sc2);
    const statusRes = seal.sealReply(link, sc2, "result", "status", rd.rid, { ok: true, result: { fw: "1.0" } }).blob;
    expect(rd.acceptReply("status", statusRes).terminal).toBe(true);
    expect(rd.done).toBe(true);
    expectCode(() => rd.resealRead(sc1, t0 + 400_000), "bad_seal");

    // Ask: empty answer does NOT consume request; valid answer completes once.
    const ask1 = seal.createPendingRequest(link, sc1, t0, "ask", { title: "q1", options: ["yes", "no"] });
    const ask2 = seal.createPendingRequest(link, sc1, t0, "ask", { title: "q2", options: ["yes", "no"] });
    const ack1 = seal.sealReply(link, sc1, "ack", "ask", ask1.rid, { id: "a1" }).blob;
    const emptyAns = seal.sealReply(link, sc1, "final", "answer", ask1.rid, {}).blob;
    const okResultOnAsk = seal.sealReply(link, sc1, "result", "ask", ask1.rid, { ok: true }).blob;
    const ans1 = seal.sealReply(link, sc1, "final", "answer", ask1.rid, { index: 0 }).blob;
    const ans2 = seal.sealReply(link, sc1, "final", "answer", ask2.rid, { index: null, reason: "timeout" }).blob;

    expectCode(() => ask1.acceptReply("answer", ans2), "bad_seal");
    expectCode(() => ask1.acceptReply("answer", emptyAns), "bad_seal");
    expect(ask1.done).toBe(false);
    expectCode(() => ask1.acceptReply("ask", okResultOnAsk), "bad_seal");
    expect(ask1.done).toBe(false);

    expect(ask1.acceptReply("ask", ack1).terminal).toBe(false);
    expect(ask1.acceptReply("answer", ans1).terminal).toBe(true);
    expect(ask1.done).toBe(true);
    expect(ask1.acceptReply("ask", ack1).duplicate).toBe(true);
    expect(ask1.acceptReply("answer", ans1).duplicate).toBe(true);
    expect(ask2.acceptReply("answer", ans2).terminal).toBe(true);

    // pkg.install: unknown end state does NOT consume request; valid state finishes it.
    const validPkgArgs = {
      id: "cat",
      url: "https://raw.githubusercontent.com/org/repo/main/cat.json",
      sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      size: 1024,
      name: "Cat",
    };
    const pkg = seal.createPendingRequest(link, sc1, t0, "pkg.install", validPkgArgs);
    const pAck = seal.sealReply(link, sc1, "ack", "pkg.install", pkg.rid, { id: "cat" }).blob;
    const pBadEnd = seal.sealReply(link, sc1, "final", "end", pkg.rid, { state: "pending" }).blob;
    const pEnd = seal.sealReply(link, sc1, "final", "end", pkg.rid, { state: "declined" }).blob;
    expect(pkg.acceptReply("pkg.install", pAck).terminal).toBe(false);
    expectCode(() => pkg.acceptReply("end", pBadEnd), "bad_seal");
    expect(pkg.done).toBe(false);
    expect(pkg.acceptReply("end", pEnd).terminal).toBe(true);

    // Subscriptions: command result finishes PendingRequest; subsequent ring & end route through createSubscription.
    const sceneReq = seal.createPendingRequest(link, sc1, t0, "scene.play", { pkg: "rhythm", layout: "clock" });
    const sceneRes = seal.sealReply(link, sc1, "result", "scene.play", sceneReq.rid, { ok: true }).blob;
    expect(sceneReq.acceptReply("scene.play", sceneRes).terminal).toBe(true);

    const sub = seal.createSubscription(link, sceneReq.rid);
    const ring1 = seal.sealReply(link, sc1, "event", "ring", sceneReq.rid, { delta: 1, seq: 1 }).blob;
    const ring2 = seal.sealReply(link, sc1, "event", "ring", sceneReq.rid, { delta: -1, seq: 2 }).blob;
    const badEnd = seal.sealReply(link, sc1, "final", "end", sceneReq.rid, { state: "unknown" }).blob;
    const goodEnd = seal.sealReply(link, sc1, "final", "end", sceneReq.rid, { state: "replaced" }).blob;

    const ev1 = sub.acceptEvent("ring", ring1);
    expect(ev1.accepted).toBe(true);
    expect(ev1.ended).toBe(false);
    expectCode(() => sub.acceptEvent("ring", ring1), "replay");
    expect(sub.acceptEvent("ring", ring2).accepted).toBe(true);
    expectCode(() => sub.acceptEvent("end", badEnd), "bad_seal");
    expect(sub.ended).toBe(false);
    const endOut = sub.acceptEvent("end", goodEnd);
    expect(endOut.accepted).toBe(true);
    expect(endOut.ended).toBe(true);
    expect(sub.ended).toBe(true);
    expect(sub.acceptEvent("end", goodEnd).duplicate).toBe(true);
  });
});

function buildNestedArray(depth: number): unknown {
  let cur: unknown = 0;
  for (let i = 0; i < depth; i++) cur = [cur];
  return cur;
}

function buildNestedObject(depth: number): unknown {
  let cur: unknown = 0;
  for (let i = 0; i < depth; i++) cur = { a: cur };
  return cur;
}

function applyRepeatField(args: Record<string, any>, field: string, ch: string, len: number) {
  const val = ch.repeat(len);
  const parts = field.split(".");
  let cur: any = args;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (cur[k] === undefined) cur[k] = {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = val;
}

function expandJsonTemplate(tpl: string, rid: string): Buffer {
  const expanded = tpl
    .replaceAll("__RID__", rid)
    .replace(/__ZEROS_(\d+)__/g, (_, n) => new Array(Number(n)).fill("0").join(","))
    .replace(/__LBRACK_(\d+)__/g, (_, n) => "[".repeat(Number(n)))
    .replace(/__RBRACK_(\d+)__/g, (_, n) => "]".repeat(Number(n)));
  const marker = "__BAD_UTF8__";
  const idx = expanded.indexOf(marker);
  if (idx < 0) return Buffer.from(expanded, "utf8");
  return Buffer.concat([
    Buffer.from(expanded.slice(0, idx), "utf8"),
    Buffer.from([0xff]),
    Buffer.from(expanded.slice(idx + marker.length), "utf8"),
  ]);
}

describe("seal.mjs: shared conformance table (tools/e2e-fixture/conformance.json)", () => {
  it("replays every single conformance case identically with Go", () => {
    const table = JSON.parse(fs.readFileSync(CONFORMANCE_PATH, "utf8"));
    expect(Array.isArray(table.cases)).toBe(true);
    expect(table.cases.length).toBeGreaterThan(0);

    const { link, sc, invite } = makePairedLink();
    const sc2 = seal.b64urlEncode(crypto.randomBytes(16));
    const sc3 = seal.b64urlEncode(crypto.randomBytes(16));
    const t0 = 1700000000000;
    let replayed = 0;

    for (const tc of table.cases) {
      const ctx = `case ${tc.id} (${tc.role})`;
      switch (tc.role) {
        case "canonical_encode": {
          let val: any;
          if (tc.input.special) {
            switch (tc.input.special) {
              case "repeat_u2028": val = { x: "\u2028".repeat(tc.input.count) }; break;
              case "neg_zero": val = { z: -0 }; break;
              case "unsafe_int_pos": val = { x: 9007199254740992 }; break;
              case "unsafe_int_odd": val = { x: 9007199254740993 }; break;
              case "unsafe_int_neg": val = { x: -9007199254740992 }; break;
              case "float_too_large": val = { x: 1e20 }; break;
              case "nan": val = { x: Number.NaN }; break;
              case "pos_inf": val = { x: Number.POSITIVE_INFINITY }; break;
              case "neg_inf": val = { x: Number.NEGATIVE_INFINITY }; break;
              case "lone_high_surrogate": val = { x: "\uD800" }; break;
              case "lone_low_surrogate": val = { x: "\uDC00" }; break;
              case "lone_surrogate_key": val = { "\uD800": 1 }; break;
              case "nested_arrays": val = buildNestedArray(tc.input.depth); break;
              case "nested_objects": val = buildNestedObject(tc.input.depth); break;
              case "cycle_object": { const m: any = {}; m.self = m; val = m; break; }
              case "cycle_array": { const a: any[] = []; a.push(a); val = a; break; }
              case "dag_shared": { const shared = [1, 2]; val = { a: shared, b: shared }; break; }
              case "shared_prefix_subslice": { val = { x: [1, [1]] }; break; }
              case "invalid_json_number_hex": {
                // Go tests json.Number("0x1.ep0") on encode; Node rejects non-JSON number literal at decode boundary.
                const rid = seal.b64urlEncode(crypto.randomBytes(16));
                const blob = sealRawReplyJson(link, sc, "status", rid, '{"x":0x1.ep0}');
                expectCode(() => seal.open(link, "status", blob, rid), tc.expect.error);
                replayed++;
                continue;
              }
              case "sparse_array_2": { val = new Array(2); break; }
              case "flat_array": { val = new Array(tc.input.count).fill(0); break; }
              default: throw new Error(`unknown special ${tc.input.special} in ${ctx}`);
            }
          } else {
            val = tc.input.value;
          }
          if (tc.expect.accept) {
            const out = seal.canonicalJson(val);
            if (tc.expect.json !== undefined) expect(out, ctx).toBe(tc.expect.json);
            if (tc.expect.byte_len !== undefined) expect(Buffer.byteLength(out, "utf8"), ctx).toBe(tc.expect.byte_len);
            if (tc.input.roundtrip_notes) {
              const rec = seal.notesSeal(link, val);
              expect(seal.canonicalJson(seal.notesOpen(link, rec)), `${ctx} notes roundtrip`).toBe(out);
            }
          } else {
            expectCode(() => seal.canonicalJson(val), tc.expect.error);
          }
          break;
        }
        case "canonical_decode": {
          const rid = seal.b64urlEncode(crypto.randomBytes(16));
          let raw: Buffer;
          if (tc.input.raw_hex !== undefined) {
            raw = Buffer.from(tc.input.raw_hex, "hex");
          } else if (tc.input.raw_template !== undefined) {
            raw = expandJsonTemplate(tc.input.raw_template, rid);
          } else if (tc.input.array_depth !== undefined) {
            const d = tc.input.array_depth;
            raw = Buffer.from(`{"ok":true,"result":{"x":${"[".repeat(d)}0${"]".repeat(d)}}}`, "utf8");
          } else if (tc.input.array_len !== undefined) {
            raw = Buffer.from(`{"x":[${new Array(tc.input.array_len).fill("0").join(",")}]}`, "utf8");
          } else {
            raw = Buffer.from(tc.input.raw_utf8, "utf8");
          }
          if (tc.input.target === "request") {
            const blob = sealRawRequestBytes(link, sc, "rhythm.play", raw);
            if (tc.expect.accept) {
              seal.openRequest(link, "rhythm.play", blob);
            } else {
              expectCode(() => seal.openRequest(link, "rhythm.play", blob), tc.expect.error);
            }
          } else {
            const blob = sealRawReplyBytes(link, sc, "status", rid, raw);
            if (tc.expect.accept) {
              const opened = seal.open(link, "status", blob, rid);
              if (tc.expect.check_key !== undefined) {
                expect(opened.data[tc.expect.check_key], ctx).toBe(tc.expect.check_value);
              }
            } else {
              expectCode(() => seal.open(link, "status", blob, rid), tc.expect.error);
            }
          }
          break;
        }
        case "private_command": {
          const args = Object.hasOwn(tc.input, "args") ? structuredClone(tc.input.args) : {};
          if (tc.input.repeat_field) {
            applyRepeatField(args, tc.input.repeat_field, tc.input.repeat_char, tc.input.repeat_len);
          }
          const opts = tc.input.layout ? { layout: tc.input.layout } : {};
          if (tc.expect.accept) {
            expect(() => seal.validatePrivateCommand(tc.input.name, args, opts), ctx).not.toThrow();
            const sealed = seal.seal(link, sc, tc.input.name, args, opts);
            const opened = seal.openRequest(link, tc.input.name, sealed.blob);
            expect(() => seal.validatePrivateCommand(tc.input.name, opened.args, opts), `${ctx} opened seal`).not.toThrow();
            const pending = seal.createPendingRequest(link, sc, t0, tc.input.name, args, opts);
            const openedPending = seal.openRequest(link, tc.input.name, pending.blob);
            expect(() => seal.validatePrivateCommand(tc.input.name, openedPending.args, opts), `${ctx} opened pending`).not.toThrow();
          } else {
            expectCode(() => seal.validatePrivateCommand(tc.input.name, args, opts), tc.expect.error);
            expectCode(() => seal.seal(link, sc, tc.input.name, args, opts), tc.expect.error);
            expectCode(() => seal.createPendingRequest(link, sc, t0, tc.input.name, args, opts), tc.expect.error);
          }
          break;
        }
        case "seal_reply_kind": {
          const rid = seal.b64urlEncode(crypto.randomBytes(16));
          if (tc.expect.accept) {
            const { blob } = seal.sealReply(link, sc, tc.input.kind, tc.input.name, rid, tc.input.data);
            const opened = seal.open(link, tc.input.name, blob, rid);
            expect(opened.kind, ctx).toBe(tc.input.kind);
          } else {
            expectCode(() => seal.sealReply(link, sc, tc.input.kind, tc.input.name, rid, tc.input.data), tc.expect.error);
          }
          break;
        }
        case "pending_reply": {
          const req = seal.createPendingRequest(link, sc, t0, tc.input.op, structuredClone(tc.input.args));
          for (let si = 0; si < tc.input.steps.length; si++) {
            const st = tc.input.steps[si];
            const rid = st.wrong_rid ? seal.b64urlEncode(crypto.randomBytes(16)) : req.rid;
            const blob = seal.sealReply(link, sc, st.kind, st.reply_name, rid, st.data).blob;
            if (st.expect.error) {
              expectCode(() => req.acceptReply(st.reply_name, blob), st.expect.error);
            } else {
              const out = req.acceptReply(st.reply_name, blob);
              expect(out.accepted, `${ctx} step ${si}`).toBe(st.expect.accept);
              if (st.expect.terminal !== undefined) expect(out.terminal, `${ctx} step ${si}`).toBe(st.expect.terminal);
              if (st.expect.duplicate !== undefined) expect(out.duplicate, `${ctx} step ${si}`).toBe(st.expect.duplicate);
            }
            if (st.expect.done !== undefined) expect(req.done, `${ctx} step ${si}`).toBe(st.expect.done);
          }
          break;
        }
        case "subscription": {
          const rid = seal.b64urlEncode(crypto.randomBytes(16));
          const sub = seal.createSubscription(link, rid);
          for (let si = 0; si < tc.input.steps.length; si++) {
            const st = tc.input.steps[si];
            const blob = seal.sealReply(link, sc, st.kind, st.event_name, rid, st.data).blob;
            if (st.expect.error) {
              expectCode(() => sub.acceptEvent(st.event_name, blob), st.expect.error);
            } else {
              const out = sub.acceptEvent(st.event_name, blob);
              expect(out.accepted, `${ctx} step ${si}`).toBe(st.expect.accept);
              if (st.expect.ended !== undefined) expect(out.ended, `${ctx} step ${si}`).toBe(st.expect.ended);
              if (st.expect.duplicate !== undefined) expect(out.duplicate, `${ctx} step ${si}`).toBe(st.expect.duplicate);
            }
          }
          break;
        }
        case "reseal": {
          const args = structuredClone(tc.input.args);
          const req = seal.createPendingRequest(link, sc, t0, tc.input.op, args);
          const oldRid = req.rid;
          const oldBlob = req.blob;
          if (tc.input.send_before_reseal) req.blobForSend(t0 + 1000);
          if (tc.input.complete_before_reseal) {
            const resBlob = seal.sealReply(link, sc, "result", tc.input.op, req.rid, { ok: true, result: {} }).blob;
            expect(req.acceptReply(tc.input.op, resBlob).terminal, ctx).toBe(true);
          }
          if (tc.input.mutate_field === "text") {
            args.text = tc.input.mutate_char.repeat(tc.input.mutate_len);
          } else if (tc.input.mutate_field === "options_push") {
            args.options.push(...tc.input.mutate_push);
          }
          const nextSc = tc.input.bad_sc ? Buffer.from([0x01]) : sc2;
          if (tc.expect.accept) {
            req.resealRead(nextSc, t0 + 5000);
            expect(req.rid, ctx).not.toBe(oldRid);
            expect(req.sc, ctx).toBe(sc2);
            if (tc.expect.opened_text !== undefined) {
              const opened = seal.openRequest(link, tc.input.op, req.blob);
              expect(opened.args.text, ctx).toBe(tc.expect.opened_text);
            }
            if (tc.input.reply_after_mutate) {
              const r = tc.input.reply_after_mutate;
              const repBlob = seal.sealReply(link, sc2, r.kind, r.reply_name, req.rid, r.data).blob;
              expectCode(() => req.acceptReply(r.reply_name, repBlob), r.expect_error);
              expect(req.done, ctx).toBe(false);
            }
          } else {
            expectCode(() => req.resealRead(nextSc, t0 + 5000), tc.expect.error);
            if (tc.expect.state_unchanged) {
              expect(req.sc, ctx).toBe(sc);
              expect(req.rid, ctx).toBe(oldRid);
              expect(req.blob, ctx).toBe(oldBlob);
            }
          }
          break;
        }
        case "size_limits": {
          if (tc.input.target === "traffic") {
            const overhead = '{"args":{"x":""},"rid":""}'.length + 22;
            const val = "a".repeat(tc.input.padded_target - overhead);
            if (tc.expect.accept) {
              const res = fxApi.seal(link, sc, "show", { x: val });
              if (tc.expect.max_encoded_len) expect(res.blob.length, ctx).toBeLessThanOrEqual(tc.expect.max_encoded_len);
            } else {
              expectCode(() => fxApi.seal(link, sc, "show", { x: val }), tc.expect.error);
            }
          } else if (tc.input.target === "pair_m1") {
            const ptLen = tc.input.m1_raw_bytes - 48;
            const base = '{"name":"test-agent"}';
            const payload = Buffer.from(base + " ".repeat(ptLen - base.length), "utf8");
            const psk = seal.parseInvite(invite);
            const hs = fxApi.noiseInit(psk, seal.buildPrologue(link.device_id, seal.deriveInviteId(psk)));
            const m1 = seal.b64urlEncode(fxApi.noiseWriteM1(hs, payload, undefined));
            const scRaw = seal.b64urlDecode(sc);
            if (tc.expect.accept) {
              const accepted = seal.responderAccept(invite, link.device_id, m1, scRaw);
              expect(accepted.name, ctx).toBe("test-agent");
            } else {
              expectCode(() => seal.responderAccept(invite, link.device_id, m1, scRaw), tc.expect.error);
            }
          } else if (tc.input.target === "request_values") {
            const k = tc.input.total_values - 10;
            const args = { bpm: 120, pick: 0, rhythms: [{}], regions: [{ p: new Array(k).fill(0) }] };
            if (tc.expect.accept) {
              const sealed = seal.seal(link, sc, "rhythm.play", args);
              const opened = seal.openRequest(link, "rhythm.play", sealed.blob);
              expect(() => seal.validatePrivateCommand("rhythm.play", opened.args), ctx).not.toThrow();
            } else {
              expectCode(() => seal.seal(link, sc, "rhythm.play", args), tc.expect.error);
              const rid = seal.b64urlEncode(crypto.randomBytes(16));
              const raw = Buffer.from(JSON.stringify({ args, rid }), "utf8");
              const blob = sealRawRequestBytes(link, sc, "rhythm.play", raw);
              expectCode(() => seal.openRequest(link, "rhythm.play", blob), tc.expect.error);
            }
          } else if (tc.input.target === "sc_query") {
            const q = seal.scQuery(link, { now: t0 });
            const prefix = `{"kid":${JSON.stringify(q.kid)},`;
            const suffix = `"q":${JSON.stringify(q.q)}}`;
            const pad = tc.input.msg_bytes - prefix.length - suffix.length;
            const raw = Buffer.from(prefix + " ".repeat(pad) + suffix, "utf8");
            expect(raw.length, ctx).toBe(tc.input.msg_bytes);
            if (tc.expect.accept) {
              expect(seal.decodeScQuery(raw), ctx).toEqual({ kid: q.kid, q: q.q });
            } else {
              expectCode(() => seal.decodeScQuery(raw), tc.expect.error);
            }
          } else if (tc.input.target === "sc_reply") {
            const scBytes = crypto.randomBytes(16);
            const q = seal.scQuery(link, { now: t0 });
            const rep = seal.scAnswer(link, q.q, scBytes);
            const prefix = `{"sc":${JSON.stringify(rep.sc)},`;
            const suffix = `"t":${JSON.stringify(rep.t)}}`;
            const pad = tc.input.msg_bytes - prefix.length - suffix.length;
            const raw = Buffer.from(prefix + " ".repeat(pad) + suffix, "utf8");
            expect(raw.length, ctx).toBe(tc.input.msg_bytes);
            if (tc.expect.accept) {
              expect(seal.decodeScReply(raw), ctx).toEqual(rep);
              expect(seal.scVerify(link, q, raw, { now: t0 }), ctx).toBe(rep.sc);
            } else {
              expectCode(() => seal.decodeScReply(raw), tc.expect.error);
              expectCode(() => seal.scVerify(link, q, raw, { now: t0 }), tc.expect.error);
            }
          } else {
            const doc =
              tc.input.payload_mode === "repeat_u2028"
                ? { x: "\u2028".repeat(tc.input.count) }
                : { d: "n".repeat(tc.input.padded_target - '{"d":""}'.length) };
            if (tc.expect.accept) {
              const rec = seal.notesSeal(link, doc);
              if (tc.expect.max_encoded_len) expect(rec.length, ctx).toBeLessThanOrEqual(tc.expect.max_encoded_len);
              expect(seal.notesOpen(link, rec), ctx).toEqual(doc);
            } else {
              expectCode(() => seal.notesSeal(link, doc), tc.expect.error);
            }
          }
          break;
        }
        case "sc_verify": {
          const scBytes = crypto.randomBytes(16);
          const q = seal.scQuery(link, { now: t0 });
          const rep = seal.scAnswer(link, q.q, scBytes);
          let checkLink: any = link;
          let checkQ: any = q;
          let checkRep: any = rep;
          if (tc.input.missing_at) checkQ = { kid: q.kid, q: q.q };
          if (tc.input.bare_query_or_wire_roundtrip || tc.input.json_roundtrip) {
            const wire = JSON.parse(JSON.stringify(q));
            if (tc.expect.wire_keys) {
              expect(Object.keys(wire).sort(), `${ctx} wire keys`).toEqual(tc.expect.wire_keys);
            }
            checkQ = wire;
          }
          if (tc.input.json_with_at) {
            checkQ = JSON.parse(JSON.stringify({ kid: q.kid, q: q.q, at: t0 }));
          }
          if (tc.input.wrong_kid) {
            checkQ = seal.scQuery({ ...link, kid: "deadbeef01234567" }, { now: t0 });
          }
          if (tc.input.wrong_q) checkQ = seal.scQuery(link, { now: t0 });
          if (tc.input.wrong_device) checkLink = { ...link, device_id: "molty-fedcba9876543210fedcba9876543210" };
          if (tc.input.tamper_tag) {
            const tRaw = seal.b64urlDecode(rep.t);
            tRaw[0] ^= 0x01;
            checkRep = { sc: rep.sc, t: seal.b64urlEncode(tRaw) };
          }
          const now = t0 + tc.input.delta_ms;
          const runVerify = () => {
            if (typeof tc.input.reply_json === "string") {
              const rawReply = tc.input.reply_json.replaceAll("__SC__", rep.sc).replaceAll("__T__", rep.t);
              return seal.scVerify(checkLink, checkQ, Buffer.from(rawReply, "utf8"), { now });
            }
            return seal.scVerify(checkLink, checkQ, checkRep, { now });
          };
          if (tc.expect.accept) {
            expect(runVerify(), ctx).toBe(seal.b64urlEncode(scBytes));
          } else {
            expectCode(runVerify, tc.expect.error);
            if (typeof tc.input.reply_json === "string" && !tc.input.reply_json.includes('"sc":"__SC__","sc":')) {
              const rawReply = tc.input.reply_json.replaceAll("__SC__", rep.sc).replaceAll("__T__", rep.t);
              expectCode(() => seal.scVerify(checkLink, checkQ, JSON.parse(rawReply), { now }), tc.expect.error);
            }
            if (tc.expect.original_accepts) {
              expect(seal.scVerify(link, q, rep, { now }), `${ctx} original query`).toBe(seal.b64urlEncode(scBytes));
            }
          }
          break;
        }
        case "cues": {
          const got = seal.parseCues(tc.input.text);
          expect(got, ctx).toEqual({ text: tc.expect.text, marks: tc.expect.marks });
          expect(relayParseCues(tc.input.text), `${ctx} (relay speech.ts)`).toEqual({ text: tc.expect.text, marks: tc.expect.marks });
          if (tc.expect.canonical_show_args !== undefined) {
            expect(seal.canonicalJson({ text: got.text, marks: got.marks }), ctx).toBe(tc.expect.canonical_show_args);
          }
          break;
        }
        case "replay_window": {
          const win = seal.createReplayWindow(sc);
          const r1 = seal.b64urlEncode(crypto.randomBytes(16));
          switch (tc.input.action) {
            case "dup_same_sc":
              win.checkAndReserve(sc, r1);
              expectCode(() => win.checkAndReserve(sc, r1), tc.expect.error);
              break;
            case "invalid_roll_sc":
              win.checkAndReserve(sc, r1);
              expectCode(() => win.roll(Buffer.from([0x01])), tc.expect.error);
              expect(win.currentSc, ctx).toBe(sc);
              expectCode(() => win.checkAndReserve(sc, r1), "replay");
              break;
            case "idempotent_roll_current":
              win.checkAndReserve(sc, r1);
              win.roll(sc);
              win.roll(sc2);
              expectCode(() => win.checkAndReserve(sc, r1), tc.expect.error);
              break;
            case "rollback_prev_sc":
              win.roll(sc2);
              expectCode(() => win.roll(sc), tc.expect.error);
              break;
            case "dup_across_roll":
              win.checkAndReserve(sc, r1);
              win.roll(sc2);
              expectCode(() => win.checkAndReserve(sc2, r1), tc.expect.error);
              break;
            case "unknown_sc_preserves":
              win.checkAndReserve(sc, r1);
              expectCode(() => win.checkAndReserve(sc3, r1), tc.expect.error);
              expectCode(() => win.checkAndReserve(sc, r1), "replay");
              break;
            case "overflow_busy":
              for (let i = 0; i < seal.REPLAY_SET_MAX; i++) win.checkAndReserve(sc, seal.b64urlEncode(crypto.randomBytes(16)));
              expectCode(() => win.checkAndReserve(sc, r1), tc.expect.error);
              break;
            default:
              throw new Error(`unknown replay action ${tc.input.action}`);
          }
          break;
        }
        default:
          throw new Error(`unknown conformance role ${tc.role} in ${ctx}`);
      }
      replayed++;
    }
    expect(replayed).toBe(table.cases.length);
  });

  it("boundary normalization: rejects inherited fields, getters, JSON-supplied query times and live set mutation", () => {
    const { link, sc, invite } = makePairedLink();
    const t0 = 1700000000000;

    // Non-plain prototypes and getter accessors are refused at all command entry points.
    const inherited = Object.assign(Object.create({ extra: 1 }), { text: "ok" });
    const withGetter = Object.defineProperty({}, "text", { enumerable: true, get: () => "ok" });
    for (const badArgs of [inherited, withGetter]) {
      expectCode(() => seal.validatePrivateCommand("show", badArgs), "bad_seal");
      expectCode(() => seal.seal(link, sc, "show", badArgs), "bad_seal");
      expectCode(() => seal.createPendingRequest(link, sc, t0, "show", badArgs), "bad_seal");
    }

    // Mutating exported Sets cannot weaken private validation or mutation tracking.
    seal.PRIVATE_SEALED_COMMANDS.add("atlas.load");
    seal.READ_COMMANDS.add("show");
    try {
      expect(seal.isPrivateAllowed("atlas.load")).toBe(false);
      expect(seal.isMutation("show")).toBe(true);
      expectCode(() => seal.seal(link, sc, "atlas.load", {}), "private_mode");
      const req = seal.createPendingRequest(link, sc, t0, "show", { text: "once" });
      req.blobForSend(t0 + 1000);
      expectCode(() => req.resealRead(sc, t0 + 2000), "outcome_unknown");
    } finally {
      seal.PRIVATE_SEALED_COMMANDS.delete("atlas.load");
      seal.READ_COMMANDS.delete("show");
    }

    // Mutating an own `at` property on a genuine scQuery object does not extend its lifetime.
    const scBytes = crypto.randomBytes(16);
    const q = seal.scQuery(link, { now: t0 });
    const rep = seal.scAnswer(link, q.q, scBytes);
    (q as any).at = t0 + 999_999;
    expectCode(() => seal.scVerify(link, q, rep, { now: t0 + 10_001 }), "bad_seal");
    expect(seal.scVerify(link, q, rep, { now: t0 + 10_000 })).toBe(seal.b64urlEncode(scBytes));
  });

  it("canonical saved link files and non-positive timestamp rejection", () => {
    const { link } = makePairedLink();
    const expected = JSON.stringify({
      device_id: link.device_id,
      kid: link.kid,
      name: "",
      paired_at: "",
      relay: "",
      root: link.root,
      v: 1,
    });
    for (const raw of [
      JSON.stringify({ device_id: link.device_id, kid: link.kid, root: link.root }),
      JSON.stringify({ v: 1, device_id: link.device_id, kid: link.kid, root: link.root, name: "" }),
      JSON.stringify({ v: 1, device_id: link.device_id, kid: link.kid, root: link.root, name: "", relay: "", paired_at: "" }),
    ]) {
      const dec = seal.decodeLink(Buffer.from(raw, "utf8"));
      expect(seal.canonicalJson(dec)).toBe(expected);
      expect(seal.encodeLink(dec)).toBe(expected);
      expect(seal.decodeLink(Buffer.from(expected, "utf8"))).toEqual(dec);
    }
    expectCode(() => seal.decodeLink(Buffer.from(JSON.stringify({ v: 0, device_id: link.device_id, kid: link.kid, root: link.root }), "utf8")), "bad_seal");
    expectCode(() => seal.encodeLink({ ...link, v: 2 }), "bad_seal");

    expect(seal.scIsFresh(0, 1000)).toBe(false);
    expect(seal.scIsFresh(0, 0)).toBe(false);
    expect(seal.scIsFresh(-1000, 1000)).toBe(false);
    expect(seal.scIsFresh(1000, 0)).toBe(false);
    expect(seal.scIsFresh(1, 1000)).toBe(true);

    const q = seal.scQuery(link, { now: 1700000000000 });
    const qRaw = Buffer.from(seal.canonicalJson(q), "utf8");
    expect(seal.decodeScQuery(qRaw)).toEqual({ kid: q.kid, q: q.q });
    expectCode(() => seal.decodeScQuery(Buffer.from('{"kid":"a","q":"b","extra":1}', "utf8")), "bad_seal");
    const rep = seal.scAnswer(link, q.q, crypto.randomBytes(16));
    expect(seal.decodeScReply(Buffer.from(seal.canonicalJson(rep), "utf8"))).toEqual(rep);
  });
});
