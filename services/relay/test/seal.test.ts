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

/** Seals raw JSON bytes directly as a traffic reply for testing decode-side rejection of invalid JSON/numbers/surrogates. */
function sealRawReplyJson(link: any, scB64: string, name: string, ridB64: string, rawJson: string) {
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
  const raw = Buffer.from(rawJson, "utf8");
  const padded = Buffer.alloc(Math.ceil(raw.length / seal.PAD_BLOCK) * seal.PAD_BLOCK);
  raw.copy(padded);
  const { kD2a } = seal.deriveSessionKeys(rootBytes, scBytes);
  const kMsg = seal.deriveMessageKey(kD2a, nBytes);
  const cipher = crypto.createCipheriv("aes-256-gcm", kMsg, Buffer.alloc(12));
  cipher.setAAD(ad);
  const ct = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  return seal.b64urlEncode(Buffer.concat([header, ct]));
}

describe("seal.mjs: module constraints and public API surface", () => {
  it("imports only Node built-in node:crypto and keeps raw AEAD/deterministic hooks off the public surface", () => {
    const src = fs.readFileSync(SEAL_PATH, "utf8");
    const imports = [...src.matchAll(/^\s*import\s+.*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(imports).toEqual(["node:crypto"]);

    // No raw AEAD or observer export on the public module surface.
    expect((seal as any).noiseAeadEncrypt).toBeUndefined();
    expect((seal as any).noiseAeadDecrypt).toBeUndefined();
    expect((seal as any)._setTrafficSealObserver).toBeUndefined();
  });

  it("Blocker 3: public seal, sealReply and notesSeal ignore caller randomness and draw fresh n every call", () => {
    const { link, sc } = makePairedLink();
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
    const { link, sc } = makePairedLink();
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
      const { link, sc } = makePairedLink();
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
    expectCode(() => seal.scVerify(link, { ...q, kid: "deadbeef01234567" }, rep, { now: t0 }), "bad_seal");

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
    const { link, sc } = makePairedLink();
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
    const { link, sc } = makePairedLink();
    const t0 = 1700000000000;

    // Format-only seal accepts synthetic 32,768-byte args and enforces 33,792-byte padded ceiling.
    const synthVal = "a".repeat(32768 - '{"x":""}'.length);
    const { blob } = seal.seal(link, sc, "show", { x: synthVal });
    expect(blob.length).toBeLessThan(65536);

    const overhead = '{"args":{"x":""},"rid":""}'.length + 22;
    const exactVal = "b".repeat(seal.MAX_SEALED_PLAINTEXT - overhead);
    const exact = seal.seal(link, sc, "show", { x: exactVal });
    expect(seal.openRequest(link, "show", exact.blob).args.x).toBe(exactVal);
    expectCode(() => seal.seal(link, sc, "show", { x: exactVal + "b" }), "too_large");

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
    const ask1 = seal.createPendingRequest(link, sc1, t0, "ask", { text: "q1" });
    const ask2 = seal.createPendingRequest(link, sc1, t0, "ask", { text: "q2" });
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
    const pkg = seal.createPendingRequest(link, sc1, t0, "pkg.install", { id: "cat" });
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
