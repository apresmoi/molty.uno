#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Deterministic differential test harness comparing skills/molty/scripts/lib/seal.mjs (Node)
// against apps/cli/internal/seal (Go) across mutated conformance cases and valid wire messages.
// Fixed seed, zero external dependencies. Fails on any differing decision, error code or output bytes.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as seal from "../../skills/molty/scripts/lib/seal.mjs";

const SEED = 0x5eed2026;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FX = JSON.parse(fs.readFileSync(path.join(ROOT, "tools/e2e-fixture/noise-nnpsk0.json"), "utf8"));
const VEC = JSON.parse(fs.readFileSync(path.join(ROOT, "tools/e2e-fixture/vectors.json"), "utf8"));
const CONF = JSON.parse(fs.readFileSync(path.join(ROOT, "tools/e2e-fixture/conformance.json"), "utf8"));

const fxApi = seal._fixture;
const LINK = { v: 1, device_id: VEC.device_id, kid: VEC.kid, root: VEC.root_b64 };
const T0 = 1700000000000;
const NOW = T0 + 1000;
const SC_BYTES = Buffer.from(FX.sc, "hex");
const SC_B64 = VEC.session.sc;
const Q_BYTES = Buffer.from("c0c1c2c3c4c5c6c7c8c9cacbcccdcecf", "hex");
const SC_QUERY = fxApi.scQuery(LINK, Q_BYTES, T0);
const VALID_SC_REPLY = { sc: VEC.sc_get.sc, t: VEC.sc_get.t };
const RID_BYTES = Buffer.from("d0d1d2d3d4d5d6d7d8d9dadbdcdddedf", "hex");
const RID_B64 = seal.b64urlEncode(RID_BYTES);
const FIXED_N = Buffer.from("e0e1e2e3e4e5e6e7e8e9eaebecedeeef", "hex");
const E_INIT_PRIV = Buffer.from(FX.e_init_priv, "hex");
const E_RESP_PRIV = Buffer.from(FX.e_resp_priv, "hex");
const CRID_BYTES = Buffer.from(VEC.crid, "hex");
const DEV_BYTES = Buffer.from(LINK.device_id, "ascii");
const KID_BYTES = Buffer.from(LINK.kid, "hex");
const ROOT_BYTES = seal.b64urlDecode(LINK.root);
const { kA2d, kD2a } = seal.deriveSessionKeys(ROOT_BYTES, SC_BYTES);
const K_NOTES = Buffer.from(VEC.k_notes, "hex");

// Deterministic PRNG (Mulberry32).
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = makeRng(SEED);
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const randInt = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));

// Raw AES-GCM blob sealers that encrypt arbitrary raw plaintext bytes without JSON canonicalization
// so malformed/mutated wire JSON reaches the decoder boundary on both Node and Go.
function padRaw(raw, maxPadded) {
  const paddedLen = Math.max(seal.PAD_BLOCK, Math.ceil(Math.max(1, raw.length) / seal.PAD_BLOCK) * seal.PAD_BLOCK);
  if (paddedLen > maxPadded) return null;
  const out = Buffer.alloc(paddedLen);
  raw.copy(out);
  return out;
}

function aesGcmRaw(key, ad, padded) {
  const cipher = crypto.createCipheriv("aes-256-gcm", key, Buffer.alloc(12));
  cipher.setAAD(ad);
  return Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
}

function sealRawTraffic(dir, kindByte, name, bindBytes, rawBytes) {
  const padded = padRaw(rawBytes, seal.MAX_SEALED_PLAINTEXT);
  if (!padded) return null;
  const header = seal.buildBlobHeader(kindByte, KID_BYTES, SC_BYTES, FIXED_N);
  const ad = seal.buildBlobAd(dir, DEV_BYTES, Buffer.from(name, "ascii"), bindBytes, header);
  const kMsg = seal.deriveMessageKey(dir === seal.DIR_A2D ? kA2d : kD2a, FIXED_N);
  return seal.b64urlEncode(Buffer.concat([header, aesGcmRaw(kMsg, ad, padded)]));
}

function sealRawNotes(rawBytes) {
  const padded = padRaw(rawBytes, seal.MAX_NOTES_PLAINTEXT);
  if (!padded) return null;
  const kMsg = seal.deriveMessageKey(K_NOTES, FIXED_N);
  const ct = aesGcmRaw(kMsg, seal.buildNotesAd(DEV_BYTES, KID_BYTES), padded);
  return seal.b64urlEncode(Buffer.concat([Buffer.from([seal.NOTES_VERSION]), FIXED_N, ct]));
}

function sealRawM1(rawBytes) {
  const psk = seal.parseInvite(FX.invite);
  const hs = fxApi.noiseInit(psk, seal.buildPrologue(FX.device_id, seal.deriveInviteId(psk)));
  return seal.b64urlEncode(fxApi.noiseWriteM1(hs, rawBytes, E_INIT_PRIV));
}

function sealRawM2(rawBytes) {
  const psk = seal.parseInvite(FX.invite);
  const hs = fxApi.noiseInit(psk, seal.buildPrologue(FX.device_id, seal.deriveInviteId(psk)));
  const ps = fxApi.pairStart(FX.invite, FX.device_id, "test-agent", E_INIT_PRIV);
  fxApi.noiseReadM1(hs, seal.b64urlDecode(ps.m1));
  return seal.b64urlEncode(fxApi.noiseWriteM2(hs, rawBytes, E_RESP_PRIV).m2);
}

// Mutation building blocks.
const ODD_NUMBERS = [
  "9007199254740991", "-9007199254740991", "9007199254740992", "9007199254740993",
  "-9007199254740992", "-9007199254740993", "9007199254740991.5", "9007199254740991.0",
  "9007199254740992.0", "18446744073709551615", "999999999999999999999999999999",
  "-0", "-0.0", "-0e0", "0.0", "1e-400", "-1e-400", "5e-324", "1e-7", "1e-6",
  "1e20", "1e309", "-1e309", "1.5", "-1", "0", "01", "+1", ".5", "1.", "1e", "0x1.ep0", "NaN", "Infinity",
];

const EXTRA_KEYS = [
  "extra", "toString", "__proto__", "constructor", "valueOf", "hasOwnProperty",
  "at", "At", "SC", "T", "OK", "Args", "RID", "\u0130", "\u212a", "\ud83d\ude00",
];

const EXTRA_VALS = [
  "1", "0", "null", "true", "false", '""', "{}", "[]",
  "9007199254740992", "9007199254740993", "-9007199254740992", "1e-400", "1e309",
  '"\\ud800"', '"\\udc00"', '"\\udc00\\ud800"', '"\\ud83d\\ude00"', '"\\u0000"', '"\u2028\u2029"',
];

const UNICODE_SNIPPETS = [
  "\\ud800", "\\udc00", "\\udc00\\ud800", "\\ud83d\\ude00", "\\u0000", "\\u0061",
  "\u2028", "\u2029", "\ufeff", "\u0085", "\u00a0", "\u0130", "\u212a", "<a>&b</a>",
];

function flipCase(s, mode) {
  if (!s) return s;
  if (mode === 0) return s.toUpperCase();
  if (mode === 1) return s[0].toUpperCase() + s.slice(1);
  if (mode === 2) return s.slice(0, -1) + s[s.length - 1].toUpperCase();
  return [...s].map((c, i) => (i % 2 === 0 ? c.toUpperCase() : c.toLowerCase())).join("");
}

function escapeFirstChar(k) {
  if (!k) return k;
  const code = k.charCodeAt(0);
  return "\\u" + code.toString(16).padStart(4, "0") + k.slice(1);
}

// Generate raw JSON byte mutations from a valid JSON object string.
function mutateJsonObject(validObj, count, labelPrefix) {
  const baseStr = JSON.stringify(validObj);
  const keys = Object.keys(validObj);
  const out = [];
  const add = (tag, buf) => out.push([`${labelPrefix}:${tag}`, Buffer.isBuffer(buf) ? buf : Buffer.from(buf, "utf8")]);

  // 1. Exact baseline
  add("valid", baseStr);
  // 2. Root nulls and wrong types
  add("root_null", "null");
  add("root_array", "[]");
  add("root_num", "1");
  add("root_str", '"x"');
  add("root_bool", "true");
  // 3. Framing errors (BOM, invalid UTF-8, trailing garbage)
  add("bom", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(baseStr, "utf8")]));
  add("invalid_utf8", Buffer.concat([Buffer.from('{"x":"', "utf8"), Buffer.from([0xff]), Buffer.from('"}', "utf8")]));
  add("trailing_data", baseStr + " 1");
  add("truncated", baseStr.slice(0, Math.max(1, baseStr.length - 1)));

  // 4. Case changes on keys
  if (keys.length > 0) {
    const allUpper = {};
    for (const k of keys) allUpper[k.toUpperCase()] = validObj[k];
    add("all_upper_keys", JSON.stringify(allUpper));
    for (const k of keys) {
      const m = {};
      for (const kk of keys) m[kk === k ? flipCase(kk, 1) : kk] = validObj[kk];
      add(`case_${k}`, JSON.stringify(m));
    }
    // Null each key
    for (const k of keys) {
      const m = { ...validObj, [k]: null };
      add(`null_${k}`, JSON.stringify(m));
    }
    // Duplicate key (exact & unicode-escaped)
    const k0 = keys[0];
    const v0 = JSON.stringify(validObj[k0]);
    add("dup_exact", "{" + `"${k0}":${v0},` + baseStr.slice(1));
    add("dup_escaped", "{" + `"${escapeFirstChar(k0)}":${v0},` + baseStr.slice(1));
    add("dup_shadow_unsafe", "{" + `"${k0}":9007199254740992,` + baseStr.slice(1));
    add("dup_shadow_surr", "{" + `"${k0}":"\\ud800",` + baseStr.slice(1));
    // Drop each key
    for (const k of keys) {
      const m = { ...validObj };
      delete m[k];
      add(`drop_${k}`, JSON.stringify(m));
    }
  }

  // 5. Deterministic extra-key, unsafe-number, null, and unicode injections
  const insertExtra = (kRaw, vRaw) => (baseStr === "{}" ? `{${kRaw}:${vRaw}}` : baseStr.slice(0, -1) + `,${kRaw}:${vRaw}}`);
  add("extra_unsafe_2p53", insertExtra('"extra"', "9007199254740992"));
  add("extra_unsafe_odd", insertExtra('"extra"', "9007199254740993"));
  add("extra_safe_int", insertExtra('"extra"', "1"));
  add("extra_null", insertExtra('"extra"', "null"));
  add("extra_toString", insertExtra('"toString"', '"example"'));
  add("extra_proto", insertExtra('"__proto__"', "{}"));
  add("extra_underflow", insertExtra('"extra"', "1e-400"));

  // 6. Seeded random mutations up to `count`
  while (out.length < count) {
    const idx = out.length;
    const mode = randInt(0, 7);
    if (mode === 0) {
      // Extra key with random key & value
      add(`rand_extra_${idx}`, insertExtra(JSON.stringify(pick(EXTRA_KEYS)), pick(EXTRA_VALS)));
    } else if (mode === 1 && keys.length > 0) {
      // Mutate a key's value to an odd number
      const tk = pick(keys);
      const parts = keys.map((k) => `${JSON.stringify(k)}:${k === tk ? pick(ODD_NUMBERS) : JSON.stringify(validObj[k])}`);
      add(`rand_num_${idx}`, `{${parts.join(",")}}`);
    } else if (mode === 2 && keys.length > 0) {
      // Mutate a key's casing randomly
      const tk = pick(keys);
      const cMode = randInt(0, 3);
      const parts = keys.map((k) => `${JSON.stringify(k === tk ? flipCase(k, cMode) : k)}:${JSON.stringify(validObj[k])}`);
      add(`rand_case_${idx}`, `{${parts.join(",")}}`);
    } else if (mode === 3 && keys.length > 0) {
      // Mutate a key's value with unicode snippet or null
      const tk = pick(keys);
      const valRaw = rng() < 0.3 ? "null" : `"${pick(UNICODE_SNIPPETS)}"`;
      const parts = keys.map((k) => `${JSON.stringify(k)}:${k === tk ? valRaw : JSON.stringify(validObj[k])}`);
      add(`rand_uni_${idx}`, `{${parts.join(",")}}`);
    } else if (mode === 4 && keys.length > 0) {
      // Duplicate key with mutated value
      const tk = pick(keys);
      const dupK = rng() < 0.5 ? tk : escapeFirstChar(tk);
      const dupV = rng() < 0.5 ? pick(ODD_NUMBERS) : pick(EXTRA_VALS);
      add(`rand_dup_${idx}`, `{"${dupK}":${dupV},${baseStr.slice(1)}`);
    } else if (mode === 5) {
      // Whitespace + unicode escaped key equivalent (should be valid if original is valid!)
      const parts = keys.map((k) => `${rng() < 0.5 ? `"${escapeFirstChar(k)}"` : JSON.stringify(k)} : ${JSON.stringify(validObj[k])}`);
      add(`rand_ws_esc_${idx}`, `  { ${parts.join(" , ")} }\n`);
    } else if (mode === 6) {
      // Nested object / array / control char / UTF-8 corruption
      const sub = randInt(0, 4);
      if (sub === 0) add(`rand_ctrl_${idx}`, Buffer.from(`{"x":"\x01"}`, "latin1"));
      else if (sub === 1) add(`rand_badutf8_${idx}`, Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from('"}')]));
      else if (sub === 2) add(`rand_depth64_${idx}`, `${"[".repeat(64)}0${"]".repeat(64)}`);
      else if (sub === 3) add(`rand_depth65_${idx}`, `{"x":${"[".repeat(64)}0${"]".repeat(64)}}`);
      else add(`rand_comma_${idx}`, baseStr.slice(0, -1) + ",}");
    } else {
      // Swap string value case or pad with whitespace
      const m = {};
      for (const k of keys) {
        const v = validObj[k];
        m[k] = typeof v === "string" && rng() < 0.6 ? flipCase(v, randInt(0, 2)) : v;
      }
      add(`rand_valcase_${idx}`, JSON.stringify(m));
    }
  }
  return out;
}

// Build the full deterministic differential corpus.
const cases = [];
const pushCase = (c) => cases.push(c);

// 1. Canonical JSON round-trip (conformance decode cases + generated odd numbers/unicode/nesting).
for (const tc of CONF.cases) {
  if (tc.role === "canonical_decode") {
    let raw;
    if (tc.input.raw_hex !== undefined) raw = Buffer.from(tc.input.raw_hex, "hex");
    else if (tc.input.array_depth !== undefined) raw = Buffer.from(`{"ok":true,"result":{"x":${"[".repeat(tc.input.array_depth)}0${"]".repeat(tc.input.array_depth)}}}`, "utf8");
    else raw = Buffer.from(tc.input.raw_utf8, "utf8");
    pushCase({ id: `cjson:conf:${tc.id}`, op: "canonical_roundtrip", raw_hex: raw.toString("hex") });
  }
}
for (let i = 0; i < ODD_NUMBERS.length; i++) {
  const raw = Buffer.from(`{"n":${ODD_NUMBERS[i]}}`, "utf8");
  pushCase({ id: `cjson:num:${i}`, op: "canonical_roundtrip", raw_hex: raw.toString("hex") });
}
for (const [tag, buf] of mutateJsonObject({ "\u{10000}": 1, "\uE000": 2, a: 0.5, b: "hi", c: [true, false, null] }, 320, "cjson")) {
  pushCase({ id: tag, op: "canonical_roundtrip", raw_hex: buf.toString("hex") });
}

// 2. Session reply (`sc_reply`) - heavily fuzzed around valid reply (catches struct unmarshalling!).
for (const [tag, buf] of mutateJsonObject(VALID_SC_REPLY, 260, "sc_reply")) {
  pushCase({ id: tag, op: "sc_reply", raw_hex: buf.toString("hex") });
}

// 3. Session query (`sc_query`) - wire JSON queries (must always reject!).
for (const [tag, buf] of mutateJsonObject({ kid: SC_QUERY.kid, q: SC_QUERY.q }, 120, "sc_query")) {
  pushCase({ id: tag, op: "sc_query", raw_hex: buf.toString("hex") });
}

// 4. Private commands (`private_command`) - every conformance case + rich mutations across all command families.
const cmdSeeds = [];
for (const tc of CONF.cases) {
  if (tc.role !== "private_command") continue;
  const args = Object.hasOwn(tc.input, "args") ? structuredClone(tc.input.args) : {};
  if (tc.input.repeat_field) {
    const parts = tc.input.repeat_field.split(".");
    let cur = args;
    for (let i = 0; i < parts.length - 1; i++) {
      cur[parts[i]] ??= {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = tc.input.repeat_char.repeat(tc.input.repeat_len);
  }
  const c = {
    id: `cmd:conf:${tc.id}`,
    op: "private_command",
    name: tc.input.name,
    args_hex: Buffer.from(JSON.stringify(args), "utf8").toString("hex"),
  };
  if (tc.input.layout) c.layout_hex = Buffer.from(JSON.stringify(tc.input.layout), "utf8").toString("hex");
  pushCase(c);
  if (tc.expect.accept && args && typeof args === "object" && !Array.isArray(args) && !tc.input.repeat_field) {
    cmdSeeds.push({ id: tc.id, name: tc.input.name, args, layout: tc.input.layout });
  }
}
for (const seed of cmdSeeds) {
  for (const [tag, buf] of mutateJsonObject(seed.args, 42, `cmd:${seed.id}`)) {
    const c = { id: tag, op: "private_command", name: seed.name, args_hex: buf.toString("hex") };
    if (seed.layout) c.layout_hex = Buffer.from(JSON.stringify(seed.layout), "utf8").toString("hex");
    pushCase(c);
  }
}
// Also mutate scene.play layouts directly.
for (const [tag, buf] of mutateJsonObject({ items: [{ k: "atlas", r: 1 }] }, 60, "cmd:layout_atlas")) {
  pushCase({
    id: tag,
    op: "private_command",
    name: "scene.play",
    args_hex: Buffer.from(JSON.stringify({ pkg: "custom", layout: "sky" }), "utf8").toString("hex"),
    layout_hex: buf.toString("hex"),
  });
}

// 5. Sealed requests (`sealed_request`) - mutated A2D request envelopes.
for (const [tag, buf] of mutateJsonObject({ rid: RID_B64, args: { text: "hello", wpm: 250 } }, 220, "sealed_req")) {
  const blob = sealRawTraffic(seal.DIR_A2D, seal.KIND_REQUEST, "show", Buffer.alloc(16), buf);
  if (blob) pushCase({ id: tag, op: "sealed_request", name: "show", blob });
}

// 6. Board replies (`board_reply`) - mutated D2A replies across status/ask/pkg.install/show.
const replySeeds = [
  { cmd: "status", kind: seal.KIND_RESULT, replyName: "status", data: { ok: true, result: { fw: "1.0" } }, n: 120 },
  { cmd: "status", kind: seal.KIND_RESULT, replyName: "status", data: { ok: false, error: "busy" }, n: 80 },
  { cmd: "ask", kind: seal.KIND_FINAL, replyName: "answer", data: { index: 0, label: "yes" }, n: 140 },
  { cmd: "ask", kind: seal.KIND_FINAL, replyName: "answer", data: { index: null, reason: "timeout" }, n: 100 },
  { cmd: "ask", kind: seal.KIND_ACK, replyName: "ask", data: { id: "a1" }, n: 60 },
  { cmd: "pkg.install", kind: seal.KIND_FINAL, replyName: "end", data: { state: "installed", version: "1.0.0" }, n: 100 },
  { cmd: "show", kind: seal.KIND_RESULT, replyName: "show", data: { ok: true }, n: 80 },
];
for (const rs of replySeeds) {
  for (const [tag, buf] of mutateJsonObject(rs.data, rs.n, `reply:${rs.cmd}:${rs.replyName}`)) {
    const blob = sealRawTraffic(seal.DIR_D2A, rs.kind, rs.replyName, RID_BYTES, buf);
    if (blob) pushCase({ id: tag, op: "board_reply", cmd: rs.cmd, reply_name: rs.replyName, blob });
  }
}

// 7. Subscription events (`subscription_event`).
for (const [tag, buf] of mutateJsonObject({ delta: 1, seq: 1 }, 120, "sub:ring")) {
  const blob = sealRawTraffic(seal.DIR_D2A, seal.KIND_EVENT, "ring", RID_BYTES, buf);
  if (blob) pushCase({ id: tag, op: "subscription_event", event_name: "ring", blob });
}
for (const [tag, buf] of mutateJsonObject({ state: "done", seq: 2 }, 120, "sub:end")) {
  const blob = sealRawTraffic(seal.DIR_D2A, seal.KIND_FINAL, "end", RID_BYTES, buf);
  if (blob) pushCase({ id: tag, op: "subscription_event", event_name: "end", blob });
}

// 8. Pairing payloads (`pair_m1`, `pair_m2`) and receipts (`pair_receipt`).
for (const [tag, buf] of mutateJsonObject({ name: "test-agent" }, 120, "pair_m1")) {
  pushCase({ id: tag, op: "pair_m1", m1: sealRawM1(buf) });
}
for (const [tag, buf] of mutateJsonObject({ sc: SC_B64 }, 120, "pair_m2")) {
  pushCase({ id: tag, op: "pair_m2", m2: sealRawM2(buf) });
}
const receiptRaw = seal.b64urlDecode(VEC.receipt_ok);
const receiptMutants = [
  ["ok", VEC.receipt_ok],
  ["reject", VEC.receipt_reject],
  ["empty", ""],
  ["short", seal.b64urlEncode(receiptRaw.subarray(0, 32))],
  ["long", seal.b64urlEncode(Buffer.concat([receiptRaw, Buffer.from([0])]))],
  ["padded", VEC.receipt_ok + "="],
  ["bad_char", VEC.receipt_ok.slice(0, -1) + "+"],
  ["decision_2", seal.b64urlEncode(Buffer.concat([Buffer.from([2]), receiptRaw.subarray(1)]))],
];
for (let b = 0; b < receiptRaw.length; b++) {
  const flipped = Buffer.from(receiptRaw);
  flipped[b] ^= 1 << (b % 8);
  receiptMutants.push([`flip_${b}`, seal.b64urlEncode(flipped)]);
}
for (const [tag, receipt] of receiptMutants) {
  pushCase({ id: `pair_rcpt:${tag}`, op: "pair_receipt", receipt });
}

// 9. Notes payloads (`notes_open`).
for (const [tag, buf] of mutateJsonObject({ greeting: "hello", theme: "calm" }, 140, "notes")) {
  const record = sealRawNotes(buf);
  if (record) pushCase({ id: tag, op: "notes_open", record });
}

// 10. Link JSON (`link_json`) - catches struct unmarshalling on Link.
for (const [tag, buf] of mutateJsonObject({ ...LINK, name: "agent", relay: "https://relay.example", paired_at: "2026-12-06T00:00:00.000Z" }, 200, "link")) {
  pushCase({ id: tag, op: "link_json", raw_hex: buf.toString("hex") });
}

// 11. CueMark tuple JSON (`cue_mark_json`) - catches fixed-array/struct unmarshalling on CueMark.
const cueMarkRawCases = [
  '[0,"nod"]', '[4096,"happy"]', '[0,"nod",1]', '[0]', '[]', 'null', '{}',
  '[null,"nod"]', '[0,null]', '[null,null]', '[-1,"nod"]', '[4097,"nod"]',
  '[1.5,"nod"]', '[9007199254740992,"nod"]', '[9007199254740993,"nod"]',
  '[0,"NOD"]', '[0,"not_a_cue"]', '[0,""]', '["0","nod"]', '[0,"\\ud800"]',
  '[0,"nod"] 1', '\ufeff[0,"nod"]', '[0,"p\\u0130nk"]', '[0,"pee\\u212a"]',
];
for (let i = 0; i < cueMarkRawCases.length; i++) {
  pushCase({ id: `cuemark:${i}`, op: "cue_mark_json", raw_hex: Buffer.from(cueMarkRawCases[i], "utf8").toString("hex") });
}
for (let i = 0; i < 60; i++) {
  const w = rng() < 0.5 ? pick(ODD_NUMBERS) : String(randInt(-5, 4110));
  const cueName = rng() < 0.5 ? pick([...seal.MOODS, ...seal.ACTIONS]) : pick(["NOD", "HAPPY", "unknown", "", "p\u0130nk"]);
  const extra = rng() < 0.25 ? ",1" : "";
  pushCase({ id: `cuemark:rand_${i}`, op: "cue_mark_json", raw_hex: Buffer.from(`[${w},${JSON.stringify(cueName)}${extra}]`, "utf8").toString("hex") });
}

// 12. Inline cues (`cues_text`).
const cueBase = CONF.cases.filter((c) => c.role === "cues").map((c) => c.input.text);
const cueMutants = [
  ...cueBase,
  "[nod] hello", "  [HAPPY]  world ", "[shake-head] a [Glance Left] b",
  "\ufeff[nod] a\u0085 [happy] b \u00a0", "[pee\u212a] [\u0130dle] [w\u0130ggle]",
  "a [nod\\] b \\[nod\\] c", "a [nod\n] b [nod\r] c",
];
for (let i = 0; i < 60; i++) {
  const prefix = pick(["", " ", "\ufeff", "\u0085", "\u00a0", "\u2003"]);
  const tag = pick(["nod", "NOD", "Shake-Head", "pee\u212a", "\u0130dle", "not_real", "\ud83d\ude00".repeat(12), "\ud83d\ude00".repeat(13)]);
  const body = pick(["hello", "a  b", "x\ny", "\\[nod\\]", ""]);
  cueMutants.push(`${prefix}[${tag}] ${body}`);
}
for (let i = 0; i < cueMutants.length; i++) {
  pushCase({ id: `cues:${i}`, op: "cues_text", text: cueMutants[i] });
}

// ---- Execute every case in Node ----
const CUE_SET = new Set([...seal.MOODS, ...seal.ACTIONS]);

function makeOfferedPairStateNode() {
  const ps = fxApi.pairStart(FX.invite, FX.device_id, "test-agent", E_INIT_PRIV);
  const ra = fxApi.responderAccept(FX.invite, FX.device_id, ps.m1, SC_BYTES, E_RESP_PRIV);
  return fxApi.pairOffer(ps.state, ra.m2, CRID_BYTES).state;
}

function makePendingNode(cmd) {
  const argsByCmd = {
    status: {},
    show: { text: "hi" },
    ask: { options: ["yes", "no"] },
    "pkg.install": {
      id: "astro", url: "https://raw.githubusercontent.com/org/repo/main/astro.json",
      sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      size: 1024, name: "Astro",
    },
  };
  // Create a PendingRequest pinned to RID_B64 by using a tiny deterministic crypto.randomBytes stub?
  // Better: seal the reply blobs using a fixed RID and test via open + isTerminalReply / createPendingRequest?
  // Actually, PendingRequest checks open(link, replyName, replyBlob, sealed.rid), so pin randomBytes ONLY for this one call.
  const origRand = crypto.randomBytes;
  let calls = 0;
  crypto.randomBytes = (n) => {
    calls++;
    if (calls === 1 && n === 16) return Buffer.from(RID_BYTES);
    return origRand(n);
  };
  try {
    return seal.createPendingRequest(LINK, SC_B64, T0, cmd, argsByCmd[cmd]);
  } finally {
    crypto.randomBytes = origRand;
  }
}

function runNodeCase(tc) {
  const res = { id: tc.id, accept: false, error: "", out: "" };
  try {
    switch (tc.op) {
      case "canonical_roundtrip": {
        const val = seal.parseStrictJson(Buffer.from(tc.raw_hex, "hex"), "bad_seal");
        const enc = seal.canonicalJson(val);
        res.accept = true;
        res.out = Buffer.from(enc, "utf8").toString("hex");
        break;
      }
      case "sc_reply": {
        const raw = Buffer.from(tc.raw_hex, "hex");
        const gotSc = seal.scVerify(LINK, SC_QUERY, raw, { now: NOW });
        res.accept = true;
        res.out = gotSc;
        break;
      }
      case "sc_query": {
        const raw = Buffer.from(tc.raw_hex, "hex");
        const parsed = seal.parseJsonObject(raw, "bad_seal");
        if (Object.keys(parsed).length !== 2 || typeof parsed.kid !== "string" || typeof parsed.q !== "string") {
          throw new seal.SealError("bad_seal", "invalid sc.get query");
        }
        const gotSc = seal.scVerify(LINK, parsed, VALID_SC_REPLY, { now: NOW });
        res.accept = true;
        res.out = gotSc;
        break;
      }
      case "private_command": {
        const val = seal.parseStrictJson(Buffer.from(tc.args_hex, "hex"), "bad_seal");
        const opts = {};
        if (tc.layout_hex) {
          const lv = seal.parseStrictJson(Buffer.from(tc.layout_hex, "hex"), "bad_seal");
          if (lv === null || typeof lv !== "object" || Array.isArray(lv)) {
            throw new seal.SealError("bad_seal", "layout must be object");
          }
          opts.layout = lv;
        }
        seal.validatePrivateCommand(tc.name, val, opts);
        const sealed = fxApi.seal(LINK, SC_B64, tc.name, val, RID_BYTES, FIXED_N);
        res.accept = true;
        res.out = sealed.blob;
        break;
      }
      case "sealed_request": {
        const opened = seal.openRequest(LINK, tc.name, tc.blob);
        res.accept = true;
        res.out = `${opened.rid}:${seal.canonicalJson(opened.args)}`;
        break;
      }
      case "board_reply": {
        const req = makePendingNode(tc.cmd);
        const out = req.acceptReply(tc.reply_name, tc.blob);
        res.accept = true;
        res.out = seal.canonicalJson({ accepted: out.accepted, terminal: out.terminal, done: req.done, data: out.data });
        break;
      }
      case "subscription_event": {
        const sub = seal.createSubscription(LINK, RID_B64);
        const out = sub.acceptEvent(tc.event_name, tc.blob);
        res.accept = true;
        res.out = seal.canonicalJson({ accepted: out.accepted, ended: out.ended, data: out.data });
        break;
      }
      case "pair_m1": {
        const out = fxApi.responderAccept(FX.invite, FX.device_id, tc.m1, SC_BYTES, E_RESP_PRIV);
        res.accept = true;
        res.out = `${out.name}:${out.m2}`;
        break;
      }
      case "pair_m2": {
        const ps = fxApi.pairStart(FX.invite, FX.device_id, "test-agent", E_INIT_PRIV);
        const out = fxApi.pairOffer(ps.state, tc.m2, CRID_BYTES);
        res.accept = true;
        res.out = `${out.sc}:${out.confirm}`;
        break;
      }
      case "pair_receipt": {
        const st = makeOfferedPairStateNode();
        const link = seal.pairFinish(st, tc.receipt, { pairedAt: "2026-12-06T00:00:00.000Z" });
        res.accept = true;
        res.out = `${link.kid}:${link.root}`;
        break;
      }
      case "notes_open": {
        const doc = seal.notesOpen(LINK, tc.record);
        res.accept = true;
        res.out = Buffer.from(seal.canonicalJson(doc), "utf8").toString("hex");
        break;
      }
      case "link_json": {
        const obj = seal.decodeLink(Buffer.from(tc.raw_hex, "hex"));
        res.accept = true;
        res.out = seal.canonicalJson({
          v: obj.v ?? 0,
          relay: obj.relay ?? "",
          device_id: obj.device_id,
          kid: obj.kid,
          root: obj.root,
          name: obj.name ?? "",
          paired_at: obj.paired_at ?? "",
        });
        break;
      }
      case "cue_mark_json": {
        const val = seal.parseStrictJson(Buffer.from(tc.raw_hex, "hex"), "bad_seal");
        if (!Array.isArray(val) || val.length !== 2 || typeof val[0] !== "number" || !Number.isInteger(val[0]) || val[0] < 0 || val[0] > 4096 || typeof val[1] !== "string" || !CUE_SET.has(val[1])) {
          throw new seal.SealError("bad_seal", "invalid cue mark tuple");
        }
        res.accept = true;
        res.out = seal.canonicalJson(val);
        break;
      }
      case "cues_text": {
        const got = seal.parseCues(tc.text);
        res.accept = true;
        res.out = seal.canonicalJson({ text: got.text, marks: got.marks });
        break;
      }
      default:
        throw new Error(`unknown op ${tc.op}`);
    }
  } catch (err) {
    res.accept = false;
    res.error = err instanceof seal.SealError ? err.code : "bad_seal";
  }
  return res;
}

const nodeResults = cases.map(runNodeCase);

// ---- Execute every case in Go ----
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "molty-diff-"));
const inPath = path.join(tmpDir, "cases.ndjson");
const outPath = path.join(tmpDir, "go-results.ndjson");
try {
  fs.writeFileSync(inPath, cases.map((c) => JSON.stringify(c)).join("\n") + "\n", "utf8");
  execFileSync("go", ["test", "-count=1", "-run", "^TestDifferentialHarness$", "./internal/seal"], {
    cwd: path.join(ROOT, "apps/cli"),
    env: { ...process.env, TMPDIR: process.env.TMPDIR || "/tmp", MOLTY_DIFF_IN: inPath, MOLTY_DIFF_OUT: outPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const goLines = fs.readFileSync(outPath, "utf8").trim().split("\n");
  if (goLines.length !== cases.length) {
    throw new Error(`Go returned ${goLines.length} results for ${cases.length} cases`);
  }

  let mismatches = 0;
  let accepted = 0;
  let rejected = 0;
  const byOp = {};
  for (let i = 0; i < cases.length; i++) {
    const nr = nodeResults[i];
    const gr = JSON.parse(goLines[i]);
    byOp[cases[i].op] = (byOp[cases[i].op] || 0) + 1;
    if (nr.accept) accepted++; else rejected++;
    const same = nr.id === gr.id && nr.accept === gr.accept && (nr.error || "") === (gr.error || "") && (nr.out || "") === (gr.out || "");
    if (!same) {
      mismatches++;
      if (mismatches <= 15) {
        console.error(`MISMATCH [${cases[i].op}] ${cases[i].id}`);
        console.error(`  input: ${JSON.stringify(cases[i]).slice(0, 240)}`);
        console.error(`  node:  ${JSON.stringify(nr)}`);
        console.error(`  go:    ${JSON.stringify(gr)}`);
      }
    }
  }
  if (mismatches > 0) {
    console.error(`e2e-diff-test: FAILED (${mismatches} mismatches out of ${cases.length} inputs)`);
    process.exit(1);
  }
  const summary = Object.entries(byOp).map(([k, v]) => `${k}=${v}`).join(" ");
  console.log(`e2e-diff-test: ok (${cases.length} inputs, ${accepted} accepted, ${rejected} rejected, 0 mismatches; seed=0x${SEED.toString(16)}; ${summary})`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
