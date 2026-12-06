#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Generates tools/e2e-fixture/vectors.json from tools/e2e-fixture/noise-nnpsk0.json
// using skills/molty/scripts/lib/seal.mjs (the reference implementation).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as seal from "../../skills/molty/scripts/lib/seal.mjs";

const fxApi = seal._fixture;
const dir = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(dir, "noise-nnpsk0.json");
const outPath = process.argv[2] === "--out" && process.argv[3] ? process.argv[3] : path.join(dir, "vectors.json");

const fx = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const psk = Buffer.from(fx.psk, "hex");
const prologue = Buffer.from(fx.prologue, "hex");
const p = Buffer.from(fx.p, "hex");

// Replay Noise NNpsk0 in both roles and verify byte-for-byte match against the flynn/noise fixture.
const initHs = fxApi.noiseInit(psk, prologue);
const m1 = fxApi.noiseWriteM1(initHs, Buffer.from(fx.m1_payload, "utf8"), Buffer.from(fx.e_init_priv, "hex"));
if (m1.toString("hex") !== fx.m1) throw new Error("m1 mismatch against fixture");

const respHs = fxApi.noiseInit(psk, prologue);
const gotP1 = fxApi.noiseReadM1(respHs, m1);
if (gotP1.toString("utf8") !== fx.m1_payload) throw new Error("m1 payload mismatch");

const respOut = fxApi.noiseWriteM2(respHs, Buffer.from(fx.m2_payload, "utf8"), Buffer.from(fx.e_resp_priv, "hex"));
if (respOut.m2.toString("hex") !== fx.m2) throw new Error("m2 mismatch against fixture");

const initOut = fxApi.noiseReadM2(initHs, respOut.m2);
if (initOut.payload.toString("utf8") !== fx.m2_payload) throw new Error("m2 payload mismatch");
if (initOut.h.toString("hex") !== fx.h || respOut.h.toString("hex") !== fx.h) throw new Error("h mismatch");
if (!initOut.k1.equals(respOut.k1) || !initOut.k2.equals(respOut.k2)) throw new Error("k1/k2 role mismatch");
if (fxApi.noiseAeadEncrypt(initOut.k1, 0, Buffer.alloc(0), p).toString("hex") !== fx.c1) throw new Error("c1 mismatch");
if (fxApi.noiseAeadEncrypt(initOut.k1, 1, Buffer.alloc(0), p).toString("hex") !== fx.c1_n1) throw new Error("c1_n1 mismatch");
if (fxApi.noiseAeadEncrypt(initOut.k2, 0, Buffer.alloc(0), p).toString("hex") !== fx.c2) throw new Error("c2 mismatch");

const derived = seal.deriveRootAndSubkeys(initOut.h, initOut.k1, initOut.k2);

// Full high-level pairing vectors (fixed crid).
const cridHex = "b0b1b2b3b4b5b6b7b8b9babbbcbdbebf";
const crid = Buffer.from(cridHex, "hex");
const ps = fxApi.pairStart(fx.invite, fx.device_id, "test-agent", Buffer.from(fx.e_init_priv, "hex"));
const ra = fxApi.responderAccept(fx.invite, fx.device_id, ps.m1, Buffer.from(fx.sc, "hex"), Buffer.from(fx.e_resp_priv, "hex"));
const po = fxApi.pairOffer(ps.state, ra.m2, crid);
seal.responderVerifyConfirm(ra.state, po.confirm);

// Compute both approved and rejected receipts on separate responder states.
const raReject = fxApi.responderAccept(fx.invite, fx.device_id, ps.m1, Buffer.from(fx.sc, "hex"), Buffer.from(fx.e_resp_priv, "hex"));
seal.responderVerifyConfirm(raReject.state, po.confirm);
const receiptOk = seal.responderReceipt(ra.state, true);
const receiptReject = seal.responderReceipt(raReject.state, false);

const link = seal.pairFinish(po.state, receiptOk, { pairedAt: "2026-12-06T00:00:00.000Z" });

// sc.get vector
const qHex = "c0c1c2c3c4c5c6c7c8c9cacbcccdcecf";
const qBytes = Buffer.from(qHex, "hex");
const scBytes = Buffer.from(fx.sc, "hex");
const scQueryObj = fxApi.scQuery(link, qBytes, 1700000000000);
const scReply = seal.scAnswer(link, scQueryObj.q, scBytes);
const verifiedSc = seal.scVerify(link, scQueryObj, scReply, { now: 1700000001000 });
if (verifiedSc !== seal.b64urlEncode(scBytes)) throw new Error("scVerify mismatch");

// Session keys
const { kA2d, kD2a } = seal.deriveSessionKeys(derived.root, scBytes);

function padJson(obj) {
  const raw = Buffer.from(seal.canonicalJson(obj), "utf8");
  const paddedLen = Math.ceil(raw.length / seal.PAD_BLOCK) * seal.PAD_BLOCK;
  const out = Buffer.alloc(paddedLen);
  raw.copy(out);
  return out;
}

const deviceIdBytes = Buffer.from(fx.device_id, "ascii");
const ridHex = "d0d1d2d3d4d5d6d7d8d9dadbdcdddedf";
const ridBytes = Buffer.from(ridHex, "hex");
const ridB64 = seal.b64urlEncode(ridBytes);

// Request blob vector
const reqNHex = "e0e1e2e3e4e5e6e7e8e9eaebecedeeef";
const reqN = Buffer.from(reqNHex, "hex");
const reqArgs = { text: "hello", wpm: 250 };
const reqSealed = fxApi.seal(link, scBytes, "show", reqArgs, ridBytes, reqN);
const reqHeader = seal.buildBlobHeader(seal.KIND_REQUEST, derived.kid, scBytes, reqN);
const reqAd = seal.buildBlobAd(seal.DIR_A2D, deviceIdBytes, Buffer.from("show", "ascii"), Buffer.alloc(16), reqHeader);
const reqPt = padJson({ rid: ridB64, args: reqArgs });
const reqKMsg = seal.deriveMessageKey(kA2d, reqN);

function replyVector(kind, kindByte, name, nHex, data) {
  const n = Buffer.from(nHex, "hex");
  const { blob } = fxApi.sealReply(link, scBytes, kind, name, ridBytes, data, n);
  const header = seal.buildBlobHeader(kindByte, derived.kid, scBytes, n);
  const ad = seal.buildBlobAd(seal.DIR_D2A, deviceIdBytes, Buffer.from(name, "ascii"), ridBytes, header);
  const pt = padJson(data);
  const kMsg = seal.deriveMessageKey(kD2a, n);
  return {
    name,
    kind,
    kind_byte: kindByte,
    rid_hex: ridHex,
    rid: ridB64,
    n_hex: nHex,
    data,
    k_msg: kMsg.toString("hex"),
    ad: ad.toString("hex"),
    plaintext: pt.toString("hex"),
    blob,
  };
}

// Notes vector
const notesNHex = "f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff";
const notesN = Buffer.from(notesNHex, "hex");
const notesDoc = { greeting: "hello", theme: "calm" };
const notesRecord = fxApi.notesSeal(link, notesDoc, notesN);
const notesAd = seal.buildNotesAd(deviceIdBytes, derived.kid);
const notesPt = padJson(notesDoc);
const notesKMsg = seal.deriveMessageKey(derived.kNotes, notesN);

// Canonical JSON cross-language vectors (UTF-8 key order, literal U+2028/U+2029, safe numbers).
const canonicalCases = [
  { "\u{10000}": 1, "\uE000": 2, a: 3 },
  { ls: "\u2028\u2029", html: "<a>&b</a>", ctrl: "\b\t\n\f\r\u0001" },
  { zero: -0, max: 9007199254740991, min: -9007199254740991, f1: 0.5, f2: 0.000001, f3: 1e-7, f4: 1.25e-7, f5: 123456.789 },
].map((value) => ({
  value,
  hex: Buffer.from(seal.canonicalJson(value), "utf8").toString("hex"),
}));

// Shared parseCues goldens (matching services/relay/src/core/speech.ts)
const cueInputs = [
  "[happy] Build passed! [thinking] Three tests were flaky\u2026 [surprised] wait, one is new.",
  "[nod] a b c",
  "a b [nod] c",
  "great[happy]! go",
  "gr[happy]eat go",
  "a b c [yawn]",
  "a [happy] [nod] [wiggle]b",
  "[happy]Hi",
  "Hi [laughs] there [music]",
  "[ ] x",
  "a [b c",
  "a ] b",
  "[]x",
  "a [abc[nod] b",
  `x [${"a".repeat(25)}] y`,
  `x [${"a".repeat(24)}] y`,
  `a [${"\u{1F600}".repeat(13)}] b`,
  `a [${"\u{1F600}".repeat(12)}] b`,
  "a [nod\n] b",
  "\u00a0 [happy] Hello there",
  "\u2003a [nod] b",
  "\ufeff [nod] hello \ufeff",
  "\u0085[nod] hello",
  "say \\[happy\\] literally",
  "a\\b \\n [nod] c",
  "[nod\\] x",
  "passed! [thinking] Three",
  "a  [nod]  b",
  "one [nod]\ntwo\n\nthree",
  "no cues  here\n ok",
  "[Shake Head] a [shake-head] b [ HAPPY ] c [glance - left] d",
  "[nod][nod] [Nod] x [nod] y",
  Array.from({ length: 20 }, (_, i) => `[nod] w${i}`).join(" "),
];
const cues = cueInputs.map((input) => ({ input, ...seal.parseCues(input) }));

const vectors = {
  device_id: fx.device_id,
  invite: fx.invite,
  psk: fx.psk,
  invite_id: fx.invite_id,
  prologue: fx.prologue,
  h: initOut.h.toString("hex"),
  k1: initOut.k1.toString("hex"),
  k2: initOut.k2.toString("hex"),
  root: derived.root.toString("hex"),
  root_b64: link.root,
  kid: derived.kidHex,
  k_conf: derived.kConf.toString("hex"),
  k_rcpt: derived.kRcpt.toString("hex"),
  k_sc: derived.kSc.toString("hex"),
  k_notes: derived.kNotes.toString("hex"),
  crid: cridHex,
  confirm: po.confirm,
  receipt_ok: receiptOk,
  receipt_reject: receiptReject,
  sc_get: {
    kid: link.kid,
    q_hex: qHex,
    q: scQueryObj.q,
    sc_hex: fx.sc,
    sc: scReply.sc,
    t: scReply.t,
  },
  session: {
    sc_hex: fx.sc,
    sc: seal.b64urlEncode(scBytes),
    k_a2d: kA2d.toString("hex"),
    k_d2a: kD2a.toString("hex"),
  },
  blobs: {
    request: {
      name: "show",
      kind: "request",
      kind_byte: seal.KIND_REQUEST,
      rid_hex: ridHex,
      rid: ridB64,
      n_hex: reqNHex,
      args: reqArgs,
      k_msg: reqKMsg.toString("hex"),
      ad: reqAd.toString("hex"),
      plaintext: reqPt.toString("hex"),
      blob: reqSealed.blob,
    },
    ack: replyVector("ack", seal.KIND_ACK, "ask", "e1e2e3e4e5e6e7e8e9eaebecedeeeff0", { id: "a1" }),
    result: replyVector("result", seal.KIND_RESULT, "show", "e2e3e4e5e6e7e8e9eaebecedeeeff0f1", { ok: true, result: {} }),
    event: replyVector("event", seal.KIND_EVENT, "ring", "e3e4e5e6e7e8e9eaebecedeeeff0f1f2", { delta: 1, seq: 1 }),
    final: replyVector("final", seal.KIND_FINAL, "answer", "e4e5e6e7e8e9eaebecedeeeff0f1f2f3", { index: 0 }),
  },
  notes: {
    doc: notesDoc,
    n_hex: notesNHex,
    k_msg: notesKMsg.toString("hex"),
    ad: notesAd.toString("hex"),
    plaintext: notesPt.toString("hex"),
    record: notesRecord,
  },
  canonical_json: canonicalCases,
  cues,
};

fs.writeFileSync(outPath, JSON.stringify(vectors, null, 2) + "\n", "utf8");
