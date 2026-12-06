// SPDX-License-Identifier: MIT
// Phase 1 E2E encryption tests for skills/molty/scripts/lib/seal.mjs:
// Noise NNpsk0 fixture replay (both roles) with negative controls, cross-language
// vectors, pairing receipt separation, sc.get, sealed blobs, replay/retry rules,
// sealed notes, size limits and parseCues parity with speech.ts.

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

  const initHs = seal.noiseInit(psk, prologue);
  const m1 = seal.noiseWriteM1(initHs, Buffer.from(fx.m1_payload, "utf8"), eInitPriv);
  if (m1.toString("hex") !== fx.m1) throw new Error("m1 mismatch");

  const respHs = seal.noiseInit(psk, prologue);
  const gotP1 = seal.noiseReadM1(respHs, Buffer.from(fx.m1, "hex"));
  if (gotP1.toString("utf8") !== fx.m1_payload) throw new Error("m1 payload mismatch");

  const respOut = seal.noiseWriteM2(respHs, Buffer.from(fx.m2_payload, "utf8"), eRespPriv);
  if (respOut.m2.toString("hex") !== fx.m2) throw new Error("m2 mismatch");

  const initOut = seal.noiseReadM2(initHs, Buffer.from(fx.m2, "hex"));
  if (initOut.payload.toString("utf8") !== fx.m2_payload) throw new Error("m2 payload mismatch");
  if (initOut.h.toString("hex") !== fx.h || respOut.h.toString("hex") !== fx.h) {
    throw new Error("h mismatch");
  }

  for (const out of [initOut, respOut]) {
    const k1 = opts.swapSplit ? out.k2 : out.k1;
    const k2 = opts.swapSplit ? out.k1 : out.k2;
    const c1 = seal.noiseAeadEncrypt(k1, 0, Buffer.alloc(0), p);
    if (c1.toString("hex") !== fx.c1) throw new Error("c1 mismatch");
    const c2 = seal.noiseAeadEncrypt(k2, 0, Buffer.alloc(0), p);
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

describe("seal.mjs: module constraints", () => {
  it("imports only Node built-in node:crypto (no npm dependencies)", () => {
    const src = fs.readFileSync(SEAL_PATH, "utf8");
    const imports = [...src.matchAll(/^\s*import\s+.*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(imports).toEqual(["node:crypto"]);
  });
});

describe("seal.mjs: Noise NNpsk0 fixture replay and negative controls", () => {
  it("replays noise-nnpsk0.json byte for byte in both initiator and responder roles", () => {
    const { fx, initOut, respOut } = replayNoiseFixture(FIXTURE_PATH);
    expect(fx.suite).toBe(seal.PROTOCOL_NAME);
    expect(initOut.k1.equals(respOut.k1)).toBe(true);
    expect(initOut.k2.equals(respOut.k2)).toBe(true);
  });

  it("negative controls: swapped k1/k2, flipped prologue byte, flipped psk byte and deleted fixture all fail", () => {
    expect(() => replayNoiseFixture(FIXTURE_PATH, { swapSplit: true })).toThrow(/c1 mismatch/);
    expect(() => replayNoiseFixture(FIXTURE_PATH, { flipPrologue: true })).toThrow(/m1 mismatch/);
    expect(() => replayNoiseFixture(FIXTURE_PATH, { flipPsk: true })).toThrow(/m1 mismatch/);
    const missing = path.join(os.tmpdir(), `molty-missing-fixture-${Date.now()}.json`);
    expect(() => replayNoiseFixture(missing)).toThrow(/ENOENT/);
  });

  it("rejects all-zero X25519 shared output and erases handshake secrets after Split", () => {
    const priv = Buffer.from("202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f", "hex");
    const zeroPub = Buffer.alloc(32);
    expectCode(() => seal.x25519DH(priv, zeroPub), "bad_invite");

    const fx = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));
    const initHs = seal.noiseInit(Buffer.from(fx.psk, "hex"), Buffer.from(fx.prologue, "hex"));
    seal.noiseWriteM1(initHs, Buffer.from(fx.m1_payload, "utf8"), priv);
    seal.noiseReadM2(initHs, Buffer.from(fx.m2, "hex"));
    for (const buf of [initHs.ck, initHs.k, initHs.psk, initHs.ePriv]) {
      expect(buf.every((b: number) => b === 0)).toBe(true);
    }
  });
});

describe("seal.mjs: cross-language vectors and Python stdlib check", () => {
  it("matches vectors.json byte for byte across derivations, pairing, sc.get, blobs, notes and cues", () => {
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

    // Swapped k1/k2 yields a different root.
    const swapped = seal.deriveRootAndSubkeys(initOut.h, initOut.k2, initOut.k1);
    expect(swapped.root.toString("hex")).not.toBe(vec.root);

    // Pairing round-trip reproduces m1, m2, confirm, receipt_ok, receipt_reject.
    const ps = seal.pairStart(vec.invite, vec.device_id, "test-agent", {
      ephemeralPriv: Buffer.from(fx.e_init_priv, "hex"),
    });
    expect(ps.inviteId).toBe(vec.invite_id);
    expect(ps.m1).toBe(seal.b64urlEncode(Buffer.from(fx.m1, "hex")));

    const rs = seal.responderAccept(vec.invite, vec.device_id, ps.m1, Buffer.from(fx.sc, "hex"), {
      ephemeralPriv: Buffer.from(fx.e_resp_priv, "hex"),
    });
    expect(rs.name).toBe("test-agent");
    expect(rs.m2).toBe(seal.b64urlEncode(Buffer.from(fx.m2, "hex")));

    const po = seal.pairOffer(ps.state, rs.m2, { crid: Buffer.from(vec.crid, "hex") });
    expect(po.confirm).toBe(vec.confirm);
    expect(po.sc).toBe(vec.session.sc);

    seal.responderVerifyConfirm(rs.state, po.confirm);
    expect(seal.responderReceipt(rs.state, true)).toBe(vec.receipt_ok);

    const rsRej = seal.responderAccept(vec.invite, vec.device_id, ps.m1, Buffer.from(fx.sc, "hex"), {
      ephemeralPriv: Buffer.from(fx.e_resp_priv, "hex"),
    });
    seal.responderVerifyConfirm(rsRej.state, po.confirm);
    expect(seal.responderReceipt(rsRej.state, false)).toBe(vec.receipt_reject);

    const link = seal.pairFinish(po.state, vec.receipt_ok, { pairedAt: "2026-12-06T00:00:00.000Z" });
    expect(link.root).toBe(vec.root_b64);
    expect(link.kid).toBe(vec.kid);

    // sc.get
    const q = seal.scQuery(link, { q: Buffer.from(vec.sc_get.q_hex, "hex"), now: 1700000000000 });
    expect(q.q).toBe(vec.sc_get.q);
    const rep = seal.scAnswer(link, q.q, Buffer.from(vec.sc_get.sc_hex, "hex"));
    expect(rep).toEqual({ sc: vec.sc_get.sc, t: vec.sc_get.t });
    expect(seal.scVerify(link, q, rep, { now: 1700000001000 })).toBe(vec.sc_get.sc);

    // Blobs
    const reqV = vec.blobs.request;
    const reqSealed = seal.seal(link, vec.session.sc, reqV.name, reqV.args, {
      rid: Buffer.from(reqV.rid_hex, "hex"),
      n: Buffer.from(reqV.n_hex, "hex"),
    });
    expect(reqSealed).toEqual({ blob: reqV.blob, rid: reqV.rid });
    const reqOpened = seal.openRequest(link, reqV.name, reqSealed.blob);
    expect(reqOpened.rid).toBe(reqV.rid);
    expect(reqOpened.args).toEqual(reqV.args);

    for (const k of ["ack", "result", "event", "final"] as const) {
      const bv = vec.blobs[k];
      const { blob } = seal.sealReply(link, vec.session.sc, bv.kind, bv.name, bv.rid, bv.data, {
        n: Buffer.from(bv.n_hex, "hex"),
      });
      expect(blob).toBe(bv.blob);
      const opened = seal.open(link, bv.name, blob, bv.rid);
      expect(opened.kind).toBe(bv.kind);
      expect(opened.kindByte).toBe(bv.kind_byte);
      expect(opened.data).toEqual(bv.data);
    }

    // Notes
    const notesRec = seal.notesSeal(link, vec.notes.doc, { n: Buffer.from(vec.notes.n_hex, "hex") });
    expect(notesRec).toBe(vec.notes.record);
    expect(seal.notesOpen(link, notesRec)).toEqual(vec.notes.doc);

    // parseCues parity with both vectors.json and relay speech.ts
    for (const c of vec.cues) {
      expect(seal.parseCues(c.input)).toEqual({ text: c.text, marks: c.marks });
      expect(relayParseCues(c.input)).toEqual({ text: c.text, marks: c.marks });
    }
  });

  it("Python stdlib script independently verifies vectors.json from h, k1 and k2", () => {
    const out = execFileSync("python3", [path.join(FIXTURE_DIR, "verify_vectors.py")], {
      encoding: "utf8",
    });
    expect(out.trim()).toBe("verify_vectors.py: ok");
  });
});

describe("seal.mjs: pairing receipt separation and rejection", () => {
  it("spy on traffic GCM sealer counts zero calls during pairing", () => {
    let calls = 0;
    seal._setTrafficSealObserver(() => {
      calls++;
    });
    try {
      const { link, sc } = makePairedLink();
      expect(calls).toBe(0);
      // Prove the spy increments on the first traffic seal after pairing.
      seal.seal(link, sc, "show", { text: "hi" });
      expect(calls).toBe(1);
    } finally {
      seal._setTrafficSealObserver(null);
    }
  });

  it("rejects owner decline, missing receipt, another pairing's receipt, and confirm tag as receipt", () => {
    const deviceId = "molty-0123456789abcdef0123456789abcdef";
    const invite = seal.formatInvite(crypto.randomBytes(32));
    const sc = crypto.randomBytes(16);

    // Pairing 1
    const ps1 = seal.pairStart(invite, deviceId, "agent-1");
    const rs1 = seal.responderAccept(invite, deviceId, ps1.m1, sc);
    const po1 = seal.pairOffer(ps1.state, rs1.m2);
    seal.responderVerifyConfirm(rs1.state, po1.confirm);

    // Pairing 2 (for cross-pairing approved receipt)
    const ps2 = seal.pairStart(invite, deviceId, "agent-2");
    const rs2 = seal.responderAccept(invite, deviceId, ps2.m1, sc);
    const po2 = seal.pairOffer(ps2.state, rs2.m2);
    seal.responderVerifyConfirm(rs2.state, po2.confirm);
    const otherApproved = seal.responderReceipt(rs2.state, true);

    // Rejected 0x00 receipt for pairing 3
    const ps3 = seal.pairStart(invite, deviceId, "agent-3");
    const rs3 = seal.responderAccept(invite, deviceId, ps3.m1, sc);
    const po3 = seal.pairOffer(ps3.state, rs3.m2);
    seal.responderVerifyConfirm(rs3.state, po3.confirm);
    const rejectedReceipt = seal.responderReceipt(rs3.state, false);

    expectCode(() => seal.pairFinish(po3.state, rejectedReceipt), "not_confirmed");
    expectCode(() => seal.pairFinish(po1.state, ""), "not_confirmed");
    expectCode(() => seal.pairFinish(po1.state, null), "not_confirmed");
    expectCode(() => seal.pairFinish(po1.state, otherApproved), "not_confirmed");
    expectCode(() => seal.pairFinish(po1.state, po1.confirm), "not_confirmed");
    const confRaw = seal.b64urlDecode(po1.confirm);
    const forged = seal.b64urlEncode(Buffer.concat([Buffer.from([0x01]), confRaw.subarray(16)]));
    expectCode(() => seal.pairFinish(po1.state, forged), "not_confirmed");

    // Genuine approved receipt succeeds.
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

describe("seal.mjs: sc.get authentication and expiry", () => {
  it("accepts matching q within 10s, rejects wrong q/device/tag or expired reply", () => {
    const { link } = makePairedLink();
    const scBytes = crypto.randomBytes(16);
    const t0 = 1700000000000;
    const q = seal.scQuery(link, { now: t0 });
    const rep = seal.scAnswer(link, q.q, scBytes);

    expect(seal.scVerify(link, q, rep, { now: t0 + 10_000 })).toBe(seal.b64urlEncode(scBytes));
    expectCode(() => seal.scVerify(link, q, rep, { now: t0 + 10_001 }), "bad_seal");
    expectCode(() => seal.scVerify(link, q, rep, { now: t0 - 1 }), "bad_seal");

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

describe("seal.mjs: sealed blob binding, limits and notes", () => {
  it("rejects blobs moved across device, slot, command name, direction, kind or rid", () => {
    const { link, sc } = makePairedLink();
    const { link: otherSlot } = makePairedLink();
    const otherDev = { ...link, device_id: "molty-fedcba9876543210fedcba9876543210" };

    const { blob, rid } = seal.seal(link, sc, "show", { text: "canary" });
    expectCode(() => seal.openRequest(otherDev, "show", blob), "bad_seal");
    expectCode(() => seal.openRequest(otherSlot, "show", blob), "bad_seal");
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

  it("enforces 33,792-byte padded ceiling (synthetic 32,768-byte args fit; +1 byte over ceiling is too_large) and refuses atlas.load", () => {
    const { link, sc } = makePairedLink();

    const synthVal = "a".repeat(32768 - '{"x":""}'.length);
    const { blob } = seal.seal(link, sc, "show", { x: synthVal });
    expect(blob.length).toBeLessThan(65536);

    const overhead = '{"args":{"x":""},"rid":""}'.length + 22;
    const exactVal = "b".repeat(seal.MAX_SEALED_PLAINTEXT - overhead);
    const exact = seal.seal(link, sc, "show", { x: exactVal });
    expect(seal.openRequest(link, "show", exact.blob).args.x).toBe(exactVal);

    expectCode(() => seal.seal(link, sc, "show", { x: exactVal + "b" }), "too_large");

    expect(seal.isPrivateAllowed("atlas.load")).toBe(false);
    expectCode(() => seal.createPendingRequest(link, sc, Date.now(), "atlas.load", {}), "private_mode");
  });

  it("notes: rejects copy to another kid/device; 6,080-byte doc fits 8 KiB cap; +1 byte is too_large", () => {
    const { link } = makePairedLink();
    const { link: otherSlot } = makePairedLink();
    const otherDev = { ...link, device_id: "molty-fedcba9876543210fedcba9876543210" };

    const rec = seal.notesSeal(link, { k: "v" });
    expectCode(() => seal.notesOpen(otherSlot, rec), "bad_seal");
    expectCode(() => seal.notesOpen(otherDev, rec), "bad_seal");

    const exactVal = "n".repeat(seal.MAX_NOTES_PLAINTEXT - '{"d":""}'.length);
    const maxRec = seal.notesSeal(link, { d: exactVal });
    expect(maxRec.length).toBeLessThanOrEqual(8192);
    expect(seal.notesOpen(link, maxRec)).toEqual({ d: exactVal });
    expectCode(() => seal.notesSeal(link, { d: exactVal + "n" }), "too_large");
  });
});

describe("seal.mjs: replay sets, no-reseal retries and completion rules", () => {
  it("board replay window checks both live sessions, isolates slots, never clears on stale_session", () => {
    const sc1 = seal.b64urlEncode(crypto.randomBytes(16));
    const sc2 = seal.b64urlEncode(crypto.randomBytes(16));
    const sc3 = seal.b64urlEncode(crypto.randomBytes(16));
    const winA = seal.createReplayWindow(sc1);
    const winB = seal.createReplayWindow(sc1);

    const rid1 = seal.b64urlEncode(crypto.randomBytes(16));
    expect(winA.checkAndReserve(sc1, rid1)).toBe(true);
    expectCode(() => winA.checkAndReserve(sc1, rid1), "replay");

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

  it("mutations never reseal after send; reads may reseal; ask and pkg.install complete only on terminal kind", () => {
    const { link, sc: sc1 } = makePairedLink();
    const sc2 = seal.b64urlEncode(crypto.randomBytes(16));
    const t0 = 1700000000000;

    const mut = seal.createPendingRequest(link, sc1, t0, "show", { text: "once" });
    const b1 = mut.blobForSend(t0 + 1000);
    const b2 = mut.blobForSend(t0 + 120_000);
    expect(b2).toBe(b1);
    expectCode(() => mut.resealRead(sc2, t0 + 180_000), "outcome_unknown");
    expectCode(() => mut.blobForSend(t0 + seal.SC_FRESH_MS), "outcome_unknown");

    const rd = seal.createPendingRequest(link, sc1, t0, "status", {});
    const oldRid = rd.rid;
    rd.blobForSend(t0 + 1000);
    rd.resealRead(sc2, t0 + 300_000);
    expect(rd.rid).not.toBe(oldRid);
    expect(rd.sc).toBe(sc2);

    // Two interleaved asks with swapped answers: each only accepts its own rid; ack is non-terminal.
    const ask1 = seal.createPendingRequest(link, sc1, t0, "ask", { text: "q1" });
    const ask2 = seal.createPendingRequest(link, sc1, t0, "ask", { text: "q2" });
    const ack1 = seal.sealReply(link, sc1, "ack", "ask", ask1.rid, { id: "a1" }).blob;
    const ans1 = seal.sealReply(link, sc1, "final", "answer", ask1.rid, { index: 0 }).blob;
    const ans2 = seal.sealReply(link, sc1, "final", "answer", ask2.rid, { index: 1 }).blob;

    expectCode(() => ask1.acceptReply("answer", ans2), "bad_seal");
    expectCode(() => ask2.acceptReply("answer", ans1), "bad_seal");

    const rAck = ask1.acceptReply("ask", ack1);
    expect(rAck.accepted).toBe(true);
    expect(rAck.terminal).toBe(false);
    expect(ask1.done).toBe(false);

    const rAns = ask1.acceptReply("answer", ans1);
    expect(rAns.accepted).toBe(true);
    expect(rAns.terminal).toBe(true);
    expect(ask1.done).toBe(true);

    // Late ack and duplicate answer after completion are ignored.
    expect(ask1.acceptReply("ask", ack1).duplicate).toBe(true);
    expect(ask1.acceptReply("answer", ans1).duplicate).toBe(true);

    // pkg.install: ack is non-terminal, end is terminal.
    const pkg = seal.createPendingRequest(link, sc1, t0, "pkg.install", { id: "cat" });
    const pAck = seal.sealReply(link, sc1, "ack", "pkg.install", pkg.rid, { id: "cat" }).blob;
    const pEnd = seal.sealReply(link, sc1, "final", "end", pkg.rid, { state: "declined" }).blob;
    expect(pkg.acceptReply("pkg.install", pAck).terminal).toBe(false);
    expect(pkg.acceptReply("end", pEnd).terminal).toBe(true);
  });
});
