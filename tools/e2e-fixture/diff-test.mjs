#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Deterministic differential test harness comparing skills/molty/scripts/lib/seal.mjs (Node),
// apps/cli/internal/seal (Go), and device/firmware/main/link/ (C) across every shared function,
// mutated wire messages, and live cross-language protocol runs. Fixed seed, zero external dependencies.

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as seal from "../../skills/molty/scripts/lib/seal.mjs";

const SEED = 0x5eed2026;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FX = JSON.parse(fs.readFileSync(path.join(ROOT, "tools/e2e-fixture/noise-nnpsk0.json"), "utf8"));
const VEC = JSON.parse(fs.readFileSync(path.join(ROOT, "tools/e2e-fixture/vectors.json"), "utf8"));
const CONF = JSON.parse(fs.readFileSync(path.join(ROOT, "tools/e2e-fixture/conformance.json"), "utf8"));

const fxApi = seal._fixture;
const LINK = { v: 1, device_id: VEC.device_id, kid: VEC.kid, root: VEC.root_b64, name: "", relay: "", paired_at: "" };
const T0 = 1700000000000;
const NOW = T0 + 1000;
const SC_BYTES = Buffer.from(FX.sc, "hex");
const SC_B64 = VEC.session.sc;
const SC2_BYTES = Buffer.from("22222222222222222222222222222222", "hex");
const SC2_B64 = seal.b64urlEncode(SC2_BYTES);
const SC3_BYTES = Buffer.from("33333333333333333333333333333333", "hex");
const SC3_B64 = seal.b64urlEncode(SC3_BYTES);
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

// Raw AES-GCM blob sealers for injecting adversarial/malformed wire JSON into public readers.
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

const ODD_NUMBERS = [
  "9007199254740991", "-9007199254740991", "9007199254740992", "9007199254740993",
  "-9007199254740992", "-9007199254740993", "9007199254740991.5", "9007199254740991.0",
  "9007199254740992.0", "18446744073709551615", "999999999999999999999999999999",
  "-0", "-0.0", "-0e0", "0.0", "1e-400", "-1e-400", "5e-324", "1e-7", "1e-6",
  "1e20", "1e309", "-1e309", "1.5", "-1", "0", "01", "+1", ".5", "1.", "1e", "0x1.ep0", "NaN", "Infinity",
  "0.5" + "0".repeat(125), "0.5" + "0".repeat(500), "9007199254740991." + "0".repeat(150),
  "-0." + "0".repeat(150), "0." + "0".repeat(150) + "5e151",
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
  return "\\u" + k.charCodeAt(0).toString(16).padStart(4, "0") + k.slice(1);
}

function mutateJsonObject(validObj, count, labelPrefix) {
  const baseStr = JSON.stringify(validObj);
  const keys = Object.keys(validObj);
  const out = [];
  const add = (tag, buf) => out.push([`${labelPrefix}:${tag}`, Buffer.isBuffer(buf) ? buf : Buffer.from(buf, "utf8")]);

  add("valid", baseStr);
  add("root_null", "null");
  add("root_array", "[]");
  add("root_num", "1");
  add("root_str", '"x"');
  add("root_bool", "true");
  add("bom", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(baseStr, "utf8")]));
  add("invalid_utf8", Buffer.concat([Buffer.from('{"x":"', "utf8"), Buffer.from([0xff]), Buffer.from('"}', "utf8")]));
  add("trailing_data", baseStr + " 1");
  add("truncated", baseStr.slice(0, Math.max(1, baseStr.length - 1)));

  if (keys.length > 0) {
    const allUpper = {};
    for (const k of keys) allUpper[k.toUpperCase()] = validObj[k];
    add("all_upper_keys", JSON.stringify(allUpper));
    for (const k of keys) {
      const m = {};
      for (const kk of keys) m[kk === k ? flipCase(kk, 1) : kk] = validObj[kk];
      add(`case_${k}`, JSON.stringify(m));
    }
    for (const k of keys) add(`null_${k}`, JSON.stringify({ ...validObj, [k]: null }));
    const k0 = keys[0];
    const v0 = JSON.stringify(validObj[k0]);
    add("dup_exact", "{" + `"${k0}":${v0},` + baseStr.slice(1));
    add("dup_escaped", "{" + `"${escapeFirstChar(k0)}":${v0},` + baseStr.slice(1));
    add("dup_shadow_unsafe", "{" + `"${k0}":9007199254740992,` + baseStr.slice(1));
    add("dup_shadow_surr", "{" + `"${k0}":"\\ud800",` + baseStr.slice(1));
    for (const k of keys) {
      const m = { ...validObj };
      delete m[k];
      add(`drop_${k}`, JSON.stringify(m));
    }
  }

  const insertExtra = (kRaw, vRaw) => (baseStr === "{}" ? `{${kRaw}:${vRaw}}` : baseStr.slice(0, -1) + `,${kRaw}:${vRaw}}`);
  add("extra_unsafe_2p53", insertExtra('"extra"', "9007199254740992"));
  add("extra_unsafe_odd", insertExtra('"extra"', "9007199254740993"));
  add("extra_safe_int", insertExtra('"extra"', "1"));
  add("extra_null", insertExtra('"extra"', "null"));
  add("extra_toString", insertExtra('"toString"', '"example"'));
  add("extra_proto", insertExtra('"__proto__"', "{}"));
  add("extra_underflow", insertExtra('"extra"', "1e-400"));

  while (out.length < count) {
    const idx = out.length;
    const mode = randInt(0, 7);
    if (mode === 0) {
      add(`rand_extra_${idx}`, insertExtra(JSON.stringify(pick(EXTRA_KEYS)), pick(EXTRA_VALS)));
    } else if (mode === 1 && keys.length > 0) {
      const tk = pick(keys);
      const parts = keys.map((k) => `${JSON.stringify(k)}:${k === tk ? pick(ODD_NUMBERS) : JSON.stringify(validObj[k])}`);
      add(`rand_num_${idx}`, `{${parts.join(",")}}`);
    } else if (mode === 2 && keys.length > 0) {
      const tk = pick(keys);
      const cMode = randInt(0, 3);
      const parts = keys.map((k) => `${JSON.stringify(k === tk ? flipCase(k, cMode) : k)}:${JSON.stringify(validObj[k])}`);
      add(`rand_case_${idx}`, `{${parts.join(",")}}`);
    } else if (mode === 3 && keys.length > 0) {
      const tk = pick(keys);
      const valRaw = rng() < 0.3 ? "null" : `"${pick(UNICODE_SNIPPETS)}"`;
      const parts = keys.map((k) => `${JSON.stringify(k)}:${k === tk ? valRaw : JSON.stringify(validObj[k])}`);
      add(`rand_uni_${idx}`, `{${parts.join(",")}}`);
    } else if (mode === 4 && keys.length > 0) {
      const tk = pick(keys);
      const dupK = rng() < 0.5 ? tk : escapeFirstChar(tk);
      const dupV = rng() < 0.5 ? pick(ODD_NUMBERS) : pick(EXTRA_VALS);
      add(`rand_dup_${idx}`, `{"${dupK}":${dupV},${baseStr.slice(1)}`);
    } else if (mode === 5) {
      const parts = keys.map((k) => `${rng() < 0.5 ? `"${escapeFirstChar(k)}"` : JSON.stringify(k)} : ${JSON.stringify(validObj[k])}`);
      add(`rand_ws_esc_${idx}`, `  { ${parts.join(" , ")} }\n`);
    } else if (mode === 6) {
      const sub = randInt(0, 4);
      if (sub === 0) add(`rand_ctrl_${idx}`, Buffer.from(`{"x":"\x01"}`, "latin1"));
      else if (sub === 1) add(`rand_badutf8_${idx}`, Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from('"}')]));
      else if (sub === 2) add(`rand_depth64_${idx}`, `${"[".repeat(64)}0${"]".repeat(64)}`);
      else if (sub === 3) add(`rand_depth65_${idx}`, `{"x":${"[".repeat(64)}0${"]".repeat(64)}}`);
      else add(`rand_comma_${idx}`, baseStr.slice(0, -1) + ",}");
    } else {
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

// ---- Go socket bridge ----
function startGoHarness() {
  const baseTmp = os.tmpdir().length > 60 ? "/tmp" : os.tmpdir();
  const tmpDir = fs.mkdtempSync(path.join(baseTmp, "molty-diff-"));
  const sockPath = path.join(tmpDir, "d.sock");

  let resolveConn, rejectConn;
  const connPromise = new Promise((res, rej) => { resolveConn = res; rejectConn = rej; });
  const server = net.createServer((sock) => resolveConn(sock));

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(sockPath, () => {
      const child = spawn("go", ["test", "-count=1", "-run", "^TestDifferentialHarness$", "./internal/seal"], {
        cwd: path.join(ROOT, "apps/cli"),
        env: { ...process.env, TMPDIR: process.env.TMPDIR || "/tmp", MOLTY_DIFF_SOCK: sockPath },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      const exitPromise = new Promise((res) => child.on("close", (code) => res(code)));
      child.on("close", (code) => {
        if (code !== 0) rejectConn(new Error(`go test exited ${code}\n${stdout}\n${stderr}`));
      });

      connPromise.then((sock) => {
        let buf = "";
        const waiters = [];
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const w = waiters.shift();
            if (w) w.resolve(JSON.parse(line));
          }
        });
        sock.on("error", (err) => { while (waiters.length) waiters.shift().reject(err); });
        sock.on("close", () => { while (waiters.length) waiters.shift().reject(new Error(`Go socket closed early\n${stdout}\n${stderr}`)); });

        const callBatch = (reqs) => {
          if (reqs.length === 0) return Promise.resolve([]);
          const promises = reqs.map(() => new Promise((res, rej) => waiters.push({ resolve: res, reject: rej })));
          sock.write(reqs.map((r) => JSON.stringify(r)).join("\n") + "\n");
          return Promise.all(promises);
        };
        const call = async (req) => (await callBatch([req]))[0];
        const close = async () => {
          sock.end();
          server.close();
          const code = await exitPromise;
          fs.rmSync(tmpDir, { recursive: true, force: true });
          if (code !== 0) throw new Error(`go test failed with code ${code}\n${stdout}\n${stderr}`);
        };
        resolve({ call, callBatch, close });
      }).catch((err) => {
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
        reject(err);
      });
    });
  });
}

// ---- C stdio bridge (board-side firmware module) ----
const C_STATELESS_OPS = new Set([
  "zeroize", "b64url_encode", "b64url_decode", "canonical_encode", "canonical_roundtrip",
  "parse_json_object", "format_invite", "parse_invite", "derive_invite_id", "build_prologue",
  "x25519_pub", "x25519_dh", "derive_root", "derive_session_keys", "derive_message_key",
  "build_blob_header", "build_blob_ad", "sc_query_decode", "sc_answer",
  "is_mutation", "is_private_allowed", "layout_has_atlas", "private_command_validate",
  "sealed_request", "pair_m1", "pair_confirm", "pair_receipt_state", "cue_mark_json",
]);

function prepCaseForC(tc) {
  let out = null;
  for (const [k, v] of Object.entries(tc)) {
    if (typeof v === "string" && v.includes("\x00")) {
      if (!out) out = { ...tc };
      out[`${k}_hex`] = Buffer.from(v, "utf8").toString("hex");
    }
  }
  return out || tc;
}

function startCHarness() {
  const baseTmp = os.tmpdir().length > 60 ? "/tmp" : os.tmpdir();
  const tmpDir = fs.mkdtempSync(path.join(baseTmp, "molty-cdiff-"));
  const binPath = path.join(tmpDir, "link_seal_diff");
  const buildScript = path.join(ROOT, "device/firmware/test/host/seal_build.sh");
  const useSan = process.env.MOLTY_DIFF_SANITIZE === "1" || process.argv.includes("--sanitize");
  const buildArgs = useSan ? [buildScript, "--sanitize", "--diff", binPath] : [buildScript, "--diff", binPath];
  const built = spawnSync("bash", buildArgs, {
    cwd: ROOT,
    env: { ...process.env, TMPDIR: process.env.TMPDIR || "/tmp" },
    encoding: "utf8",
  });
  if (built.status !== 0) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`seal_build.sh --diff exited ${built.status}\n${built.stdout}\n${built.stderr}`);
  }

  const child = spawn(binPath, [path.join(ROOT, "tools/e2e-fixture")], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "", buf = "";
  const waiters = [];
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const w = waiters.shift();
      if (w) w.resolve(JSON.parse(line));
    }
  });
  const exitPromise = new Promise((res) => child.on("close", (code) => res(code)));
  child.on("close", (code) => {
    while (waiters.length) waiters.shift().reject(new Error(`C harness exited ${code}\n${stderr}`));
  });

  const callBatch = (reqs) => {
    if (reqs.length === 0) return Promise.resolve([]);
    const promises = reqs.map(() => new Promise((res, rej) => waiters.push({ resolve: res, reject: rej })));
    child.stdin.write(reqs.map((r) => JSON.stringify(prepCaseForC(r))).join("\n") + "\n");
    return Promise.all(promises);
  };
  const call = async (req) => (await callBatch([req]))[0];
  const close = async () => {
    child.stdin.end();
    const code = await exitPromise;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (code !== 0) throw new Error(`C harness failed with code ${code}\n${stderr}`);
  };
  return { call, callBatch, close };
}

// ---- Comparison & accounting ----
let total = 0, accepted = 0, rejected = 0, mismatches = 0, cTotal = 0;
const byOp = {};
function recordComparison(op, id, inputSummary, nr, gr, peerLabel = "go") {
  total++;
  if (peerLabel === "c") cTotal++;
  byOp[op] = (byOp[op] || 0) + 1;
  if (nr.accept) accepted++; else rejected++;
  const same = nr.accept === gr.accept && (nr.error || "") === (gr.error || "") && (nr.out || "") === (gr.out || "");
  if (!same) {
    mismatches++;
    if (mismatches <= 20) {
      console.error(`MISMATCH [${op}] (${peerLabel}) ${id}`);
      console.error(`  input: ${inputSummary.slice(0, 240)}`);
      console.error(`  node:  ${JSON.stringify(nr)}`);
      console.error(`  ${peerLabel}:    ${JSON.stringify(gr)}`);
    }
  }
}

function recordCheck(op, id, ok, detail = "", isC = false) {
  total++;
  if (isC) cTotal++;
  byOp[op] = (byOp[op] || 0) + 1;
  if (ok) {
    accepted++;
  } else {
    mismatches++;
    if (mismatches <= 20) console.error(`MISMATCH [${op}] ${id}: ${detail}`);
  }
}

function linkFromCase(tc) {
  if (!tc.has_link) return LINK;
  const obj = {
    device_id: tc.link_dev ?? "",
    kid: tc.link_kid ?? "",
    root: tc.link_root ?? "",
    name: tc.link_name ?? "",
    relay: tc.link_relay ?? "",
    paired_at: tc.link_paired_at ?? "",
  };
  if (tc.link_v !== undefined && tc.link_v !== 0) obj.v = tc.link_v;
  return obj;
}

function makeOfferedPairStateNode() {
  const ps = fxApi.pairStart(FX.invite, FX.device_id, "test-agent", E_INIT_PRIV);
  const ra = fxApi.responderAccept(FX.invite, FX.device_id, ps.m1, SC_BYTES, E_RESP_PRIV);
  return fxApi.pairOffer(ps.state, ra.m2, CRID_BYTES).state;
}

function makeOfferedRespStateNode() {
  const ps = fxApi.pairStart(FX.invite, FX.device_id, "test-agent", E_INIT_PRIV);
  return fxApi.responderAccept(FX.invite, FX.device_id, ps.m1, SC_BYTES, E_RESP_PRIV).state;
}

function parseArgsAndOptsNode(argsHex, layoutHex) {
  const val = seal.parseStrictJson(Buffer.from(argsHex, "hex"), "bad_seal");
  const opts = {};
  if (layoutHex) {
    const lv = seal.parseStrictJson(Buffer.from(layoutHex, "hex"), "bad_seal");
    if (lv === null || typeof lv !== "object" || Array.isArray(lv)) {
      throw new seal.SealError("bad_seal", "layout must be object");
    }
    opts.layout = lv;
  }
  return { val, opts };
}

function runNodeStateless(tc) {
  const res = { id: tc.id, accept: false, error: "", out: "" };
  try {
    switch (tc.op) {
      case "zeroize": {
        const buf = Buffer.from(tc.raw_hex, "hex");
        seal.zeroize(buf);
        res.accept = true;
        res.out = buf.toString("hex");
        break;
      }
      case "b64url_encode": {
        res.accept = true;
        res.out = seal.b64urlEncode(Buffer.from(tc.raw_hex, "hex"));
        break;
      }
      case "b64url_decode": {
        const raw = seal.b64urlDecode(tc.text, "bad_seal");
        res.accept = true;
        res.out = raw.toString("hex");
        break;
      }
      case "canonical_encode": {
        let val;
        if (tc.kind === "valid_complex") {
          val = {
            "\u{10000}": 1, "\uE000": 2, z: -0, u: "\u2028", f: 1e-7,
            max: seal.MAX_SAFE_JSON_INT, min: -seal.MAX_SAFE_JSON_INT,
            arr: [true, false, null, 'a"b\\c\n'],
          };
        } else if (tc.kind === "unsafe_pos") val = { x: 9007199254740992 };
        else if (tc.kind === "unsafe_neg") val = { x: -9007199254740992 };
        else if (tc.kind === "nan") val = { x: Number.NaN };
        else if (tc.kind === "inf") val = { x: Number.POSITIVE_INFINITY };
        else if (tc.kind === "neg_inf") val = { x: Number.NEGATIVE_INFINITY };
        else if (tc.kind === "depth65") { val = 0; for (let i = 0; i < seal.MAX_JSON_DEPTH + 1; i++) val = [val]; }
        else if (tc.kind === "bad_str") val = { x: "\uD800" };
        else throw new Error(`unknown kind ${tc.kind}`);
        res.accept = true;
        res.out = Buffer.from(seal.canonicalJson(val), "utf8").toString("hex");
        break;
      }
      case "canonical_roundtrip": {
        const val = seal.parseStrictJson(Buffer.from(tc.raw_hex, "hex"), "bad_seal");
        res.accept = true;
        res.out = Buffer.from(seal.canonicalJson(val), "utf8").toString("hex");
        break;
      }
      case "parse_json_object": {
        const obj = seal.parseJsonObject(Buffer.from(tc.raw_hex, "hex"), "bad_seal");
        res.accept = true;
        res.out = Buffer.from(seal.canonicalJson(obj), "utf8").toString("hex");
        break;
      }
      case "format_invite": {
        res.accept = true;
        res.out = seal.formatInvite(Buffer.from(tc.raw_hex, "hex"));
        break;
      }
      case "parse_invite": {
        res.accept = true;
        res.out = seal.parseInvite(tc.text).toString("hex");
        break;
      }
      case "derive_invite_id": {
        res.accept = true;
        res.out = seal.deriveInviteId(Buffer.from(tc.raw_hex, "hex")).toString("hex");
        break;
      }
      case "build_prologue": {
        res.accept = true;
        res.out = seal.buildPrologue(tc.text, Buffer.from(tc.raw_hex, "hex")).toString("hex");
        break;
      }
      case "x25519_pub": {
        res.accept = true;
        res.out = seal.x25519PublicKey(Buffer.from(tc.raw_hex, "hex")).toString("hex");
        break;
      }
      case "x25519_dh": {
        res.accept = true;
        res.out = seal.x25519DH(Buffer.from(tc.raw_hex, "hex"), Buffer.from(tc.raw_hex2, "hex")).toString("hex");
        break;
      }
      case "derive_root": {
        const d = seal.deriveRootAndSubkeys(Buffer.from(tc.raw_hex, "hex"), Buffer.from(tc.raw_hex2, "hex"), Buffer.from(tc.raw_hex3, "hex"));
        res.accept = true;
        res.out = `${d.root.toString("hex")}:${d.kidHex}:${d.kConf.toString("hex")}:${d.kRcpt.toString("hex")}:${d.kSc.toString("hex")}:${d.kNotes.toString("hex")}`;
        break;
      }
      case "derive_session_keys": {
        const { kA2d: a, kD2a: d } = seal.deriveSessionKeys(Buffer.from(tc.raw_hex, "hex"), Buffer.from(tc.raw_hex2, "hex"));
        res.accept = true;
        res.out = `${a.toString("hex")}:${d.toString("hex")}`;
        break;
      }
      case "derive_message_key": {
        res.accept = true;
        res.out = seal.deriveMessageKey(Buffer.from(tc.raw_hex, "hex"), Buffer.from(tc.raw_hex2, "hex")).toString("hex");
        break;
      }
      case "build_blob_header": {
        res.accept = true;
        res.out = seal.buildBlobHeader(tc.num, Buffer.from(tc.raw_hex, "hex"), Buffer.from(tc.raw_hex2, "hex"), Buffer.from(tc.raw_hex3, "hex")).toString("hex");
        break;
      }
      case "build_blob_ad": {
        res.accept = true;
        res.out = seal.buildBlobAd(tc.num, Buffer.from(tc.raw_hex, "hex"), Buffer.from(tc.raw_hex2, "hex"), Buffer.from(tc.raw_hex3, "hex"), Buffer.from(tc.raw_hex4, "hex")).toString("hex");
        break;
      }
      case "build_notes_ad": {
        res.accept = true;
        res.out = seal.buildNotesAd(Buffer.from(tc.raw_hex, "hex"), Buffer.from(tc.raw_hex2, "hex")).toString("hex");
        break;
      }
      case "link_json": {
        const dec = seal.decodeLink(Buffer.from(tc.raw_hex, "hex"));
        const saved = seal.encodeLink(dec);
        const cjson = seal.canonicalJson(dec);
        if (saved !== cjson) throw new Error("canonicalJson(dec) !== encodeLink(dec)");
        const reopened = seal.decodeLink(Buffer.from(saved, "utf8"));
        if (seal.encodeLink(reopened) !== saved) throw new Error("reopen mismatch");
        res.accept = true;
        res.out = saved;
        break;
      }
      case "link_encode": {
        res.accept = true;
        res.out = seal.encodeLink(linkFromCase(tc));
        break;
      }
      case "sc_query_decode": {
        const q = seal.decodeScQuery(Buffer.from(tc.raw_hex, "hex"));
        res.accept = true;
        res.out = seal.canonicalJson(q);
        break;
      }
      case "sc_query_restored_verify": {
        const q = seal.decodeScQuery(Buffer.from(tc.raw_hex, "hex"));
        const gotSc = seal.scVerify(LINK, q, VALID_SC_REPLY, { now: NOW });
        res.accept = true;
        res.out = gotSc;
        break;
      }
      case "sc_reply_decode": {
        const r = seal.decodeScReply(Buffer.from(tc.raw_hex, "hex"));
        res.accept = true;
        res.out = seal.canonicalJson(r);
        break;
      }
      case "sc_reply": {
        const gotSc = seal.scVerify(LINK, SC_QUERY, Buffer.from(tc.raw_hex, "hex"), { now: NOW });
        res.accept = true;
        res.out = gotSc;
        break;
      }
      case "sc_query_invalid": {
        seal.scQuery(linkFromCase(tc));
        res.accept = true;
        break;
      }
      case "sc_answer": {
        const rep = seal.scAnswer(linkFromCase(tc), tc.text, Buffer.from(tc.raw_hex, "hex"));
        res.accept = true;
        res.out = seal.canonicalJson(rep);
        break;
      }
      case "sc_is_fresh": {
        res.accept = true;
        res.out = String(seal.scIsFresh(tc.t1, tc.t2));
        break;
      }
      case "is_mutation": {
        res.accept = true;
        res.out = String(seal.isMutation(tc.name));
        break;
      }
      case "is_private_allowed": {
        res.accept = true;
        res.out = String(seal.isPrivateAllowed(tc.name));
        break;
      }
      case "layout_has_atlas": {
        let val = null;
        try { val = seal.parseStrictJson(Buffer.from(tc.raw_hex, "hex"), "bad_seal"); } catch { val = null; }
        res.accept = true;
        res.out = String(seal.layoutHasAtlasItem(val));
        break;
      }
      case "is_terminal_reply": {
        let val = null;
        try { val = seal.parseStrictJson(Buffer.from(tc.raw_hex, "hex"), "bad_seal"); } catch { val = null; }
        res.accept = true;
        res.out = String(seal.isTerminalReply(tc.cmd, tc.kind, tc.reply_name, val));
        break;
      }
      case "is_subscription_end": {
        res.accept = true;
        if (tc.omit_data) {
          res.out = String(seal.isSubscriptionEnd(tc.kind, tc.reply_name));
        } else {
          let val = null;
          try { val = seal.parseStrictJson(Buffer.from(tc.raw_hex, "hex"), "bad_seal"); } catch { val = null; }
          res.out = String(seal.isSubscriptionEnd(tc.kind, tc.reply_name, val));
        }
        break;
      }
      case "private_command_validate": {
        const { val, opts } = parseArgsAndOptsNode(tc.args_hex, tc.layout_hex);
        seal.validatePrivateCommand(tc.name, val, opts);
        res.accept = true;
        break;
      }
      case "sealed_request": {
        const opened = seal.openRequest(linkFromCase(tc), tc.name, tc.blob);
        res.accept = true;
        res.out = `${opened.rid}:${opened.sc}:${seal.canonicalJson(opened.args)}`;
        break;
      }
      case "open_reply": {
        const opened = seal.open(linkFromCase(tc), tc.name, tc.blob, tc.rid);
        res.accept = true;
        res.out = `${opened.kind}:${opened.sc}:${seal.canonicalJson(opened.data)}`;
        break;
      }
      case "notes_open": {
        const doc = seal.notesOpen(linkFromCase(tc), tc.record);
        res.accept = true;
        res.out = Buffer.from(seal.canonicalJson(doc), "utf8").toString("hex");
        break;
      }
      case "pair_start_check": {
        const out = seal.pairStart(tc.text, tc.name, tc.cmd);
        res.accept = true;
        res.out = out.inviteId;
        break;
      }
      case "pair_m1": {
        const inv = tc.flag ? tc.text : FX.invite;
        const dev = tc.flag ? tc.name : FX.device_id;
        const sc = tc.flag ? Buffer.from(tc.raw_hex, "hex") : SC_BYTES;
        const out = seal.responderAccept(inv, dev, tc.m1, sc);
        res.accept = true;
        res.out = `${out.name}:${out.m2.length}`;
        break;
      }
      case "pair_m2": {
        const ps = fxApi.pairStart(FX.invite, FX.device_id, "test-agent", E_INIT_PRIV);
        const out = seal.pairOffer(ps.state, tc.m2);
        res.accept = true;
        res.out = `${out.sc}:${out.confirm.length}`;
        break;
      }
      case "pair_confirm": {
        const rs = makeOfferedRespStateNode();
        seal.responderVerifyConfirm(rs, tc.text);
        res.accept = true;
        break;
      }
      case "pair_receipt": {
        const st = makeOfferedPairStateNode();
        const link = seal.pairFinish(st, tc.receipt, { pairedAt: "2026-12-06T00:00:00.000Z" });
        res.accept = true;
        res.out = seal.encodeLink(link);
        break;
      }
      case "pair_receipt_state": {
        let st = null;
        if (tc.kind === "offered") {
          st = makeOfferedRespStateNode();
        } else if (tc.kind === "done") {
          st = makeOfferedRespStateNode();
          const ps = fxApi.pairStart(FX.invite, FX.device_id, "test-agent", E_INIT_PRIV);
          const ra = fxApi.responderAccept(FX.invite, FX.device_id, ps.m1, SC_BYTES, E_RESP_PRIV);
          const po = fxApi.pairOffer(ps.state, ra.m2, CRID_BYTES);
          seal.responderVerifyConfirm(st, po.confirm);
          seal.responderReceipt(st, true);
        }
        seal.responderReceipt(st, tc.flag);
        res.accept = true;
        break;
      }
      case "subscription_event": {
        const sub = seal.createSubscription(LINK, RID_B64);
        const out = sub.acceptEvent(tc.event_name, tc.blob);
        res.accept = true;
        res.out = seal.canonicalJson({ accepted: out.accepted, duplicate: out.duplicate, ended: out.ended, data: out.data });
        break;
      }
      case "cue_mark_json": {
        const val = seal.parseStrictJson(Buffer.from(tc.raw_hex, "hex"), "bad_seal");
        seal.validatePrivateCommand("show", { text: "a", marks: [val] });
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

// ---- Build stateless differential corpus ----
const stateless = [];
const push = (c) => stateless.push(c);

// Primitives, encodings, invites, X25519, derivations, headers, AD.
for (const hex of ["01020304ff", "deadbeef00112233445566778899aabb"]) {
  push({ id: `zeroize:${hex.slice(0, 6)}`, op: "zeroize", raw_hex: hex });
}
for (const hex of ["", "00", "0102", "010203", "fbef", "ff".repeat(32)]) {
  push({ id: `b64enc:${hex.length}`, op: "b64url_encode", raw_hex: hex });
}
for (const s of ["", "AA", "AAA", "AAAA", "AB", "A=", "AA==", "ab+c", "ab/c", "A", "AAAA\x00x", VEC.root_b64, SC_B64]) {
  push({ id: `b64dec:${s.replace(/\x00/g, "NUL").slice(0, 12)}`, op: "b64url_decode", text: s });
}
for (const kind of ["valid_complex", "unsafe_pos", "unsafe_neg", "nan", "inf", "neg_inf", "depth65", "bad_str"]) {
  push({ id: `cenc:${kind}`, op: "canonical_encode", kind });
}

function expandJsonTemplate(tpl, rid) {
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

// Canonical JSON round-trip & parseJsonObject.
for (const tc of CONF.cases) {
  if (tc.role === "canonical_decode") {
    let raw;
    if (tc.input.raw_hex !== undefined) raw = Buffer.from(tc.input.raw_hex, "hex");
    else if (tc.input.raw_template !== undefined) raw = expandJsonTemplate(tc.input.raw_template, RID_B64);
    else if (tc.input.array_depth !== undefined) raw = Buffer.from(`{"ok":true,"result":{"x":${"[".repeat(tc.input.array_depth)}0${"]".repeat(tc.input.array_depth)}}}`, "utf8");
    else if (tc.input.array_len !== undefined) raw = Buffer.from(`{"x":[${new Array(tc.input.array_len).fill("0").join(",")}]}`, "utf8");
    else raw = Buffer.from(tc.input.raw_utf8, "utf8");
    const rawHex = raw.toString("hex");
    push({ id: `cjson:conf:${tc.id}`, op: "canonical_roundtrip", raw_hex: rawHex });
    if (tc.input.raw_template !== undefined) {
      push({ id: `jsonobj:conf:${tc.id}`, op: "parse_json_object", raw_hex: rawHex });
    }
    if (tc.input.target === "request") {
      const blob = sealRawTraffic(seal.DIR_A2D, seal.KIND_REQUEST, "rhythm.play", Buffer.alloc(16), raw);
      if (!blob) throw new Error(`failed to seal ${tc.id}`);
      push({ id: `sealed_req:conf:${tc.id}`, op: "sealed_request", name: "rhythm.play", blob });
    }
  }
}
// Shared JSON value budget boundary rows (at limit, one over, and over-with-trailing-garbage).
{
  const atLimit = Buffer.from(`{"x":[${new Array(seal.MAX_JSON_VALUES - 2).fill("0").join(",")}]}`, "utf8");
  const overLimit = Buffer.from(`{"x":[${new Array(seal.MAX_JSON_VALUES - 1).fill("0").join(",")}]}`, "utf8");
  const overTrunc = Buffer.from(`{"x":[${new Array(seal.MAX_JSON_VALUES - 1).fill("0").join(",")}`, "utf8");
  push({ id: "cjson:values_exact_limit", op: "canonical_roundtrip", raw_hex: atLimit.toString("hex") });
  push({ id: "cjson:values_one_over", op: "canonical_roundtrip", raw_hex: overLimit.toString("hex") });
  push({ id: "cjson:values_one_over_trunc", op: "canonical_roundtrip", raw_hex: overTrunc.toString("hex") });
  push({ id: "jsonobj:values_exact_limit", op: "parse_json_object", raw_hex: atLimit.toString("hex") });
  push({ id: "jsonobj:values_one_over", op: "parse_json_object", raw_hex: overLimit.toString("hex") });
}
for (let i = 0; i < ODD_NUMBERS.length; i++) {
  push({ id: `cjson:num:${i}`, op: "canonical_roundtrip", raw_hex: Buffer.from(`{"n":${ODD_NUMBERS[i]}}`, "utf8").toString("hex") });
}
for (const [tag, buf] of mutateJsonObject({ "\u{10000}": 1, "\uE000": 2, a: 0.5, b: "hi", c: [true, false, null] }, 320, "cjson")) {
  push({ id: tag, op: "canonical_roundtrip", raw_hex: buf.toString("hex") });
}
for (const raw of ["{}", '{"a":1}', "null", "[]", "1", '"s"', "true", "false", '{"a":1,"a":2}', '{"a":1} 2', "\ufeff{}"]) {
  push({ id: `jsonobj:${raw.slice(0, 12)}`, op: "parse_json_object", raw_hex: Buffer.from(raw, "utf8").toString("hex") });
}

// Invites, prologue, X25519, KDFs.
for (const [tag, hex] of [["ok", FX.psk], ["empty", ""], ["len31", "aa".repeat(31)], ["len33", "aa".repeat(33)]]) {
  push({ id: `fmtinv:${tag}`, op: "format_invite", raw_hex: hex });
  push({ id: `invid:${tag}`, op: "derive_invite_id", raw_hex: hex });
  push({ id: `x25519pub:${tag}`, op: "x25519_pub", raw_hex: hex });
}
for (const [tag, inv] of [
  ["ok", FX.invite], ["empty", ""], ["legacy", "ABCDEF12"], ["short", "mi1.short"],
  ["v2", "mi2." + "A".repeat(43)], ["badchar", "mi1." + "!".repeat(43)],
  ["padded", "mi1." + "A".repeat(42) + "="], ["noncanon", "mi1." + "A".repeat(42) + "B"],
  ["nul_suffix", FX.invite + "\x00extra"],
]) {
  push({ id: `parseinv:${tag}`, op: "parse_invite", text: inv });
}
for (const [tag, dev, invHex] of [
  ["ok", FX.device_id, FX.invite_id], ["empty_dev", "", FX.invite_id],
  ["nul_dev", "a\x00b", FX.invite_id], ["nonascii_dev", "molty-\u00e9", FX.invite_id],
  ["long_dev", "a".repeat(256), FX.invite_id], ["short_inv", FX.device_id, "00".repeat(7)],
  ["long_inv", FX.device_id, "00".repeat(9)],
]) {
  push({ id: `prologue:${tag}`, op: "build_prologue", text: dev, raw_hex: invHex });
}
const E_RESP_PUB_HEX = seal.x25519PublicKey(E_RESP_PRIV).toString("hex");
for (const [tag, priv, pub] of [
  ["ok", FX.e_init_priv, E_RESP_PUB_HEX],
  ["zero_pub", FX.e_init_priv, "00".repeat(32)],
  ["low_order_1", FX.e_init_priv, "01" + "00".repeat(31)],
  ["low_order_2", FX.e_init_priv, "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800"],
  ["bad_priv", "aa".repeat(31), E_RESP_PUB_HEX],
  ["bad_pub", FX.e_init_priv, "aa".repeat(33)],
]) {
  push({ id: `dh:${tag}`, op: "x25519_dh", raw_hex: priv, raw_hex2: pub });
}
for (const [tag, h, k1, k2] of [
  ["ok", VEC.h, VEC.k1, VEC.k2], ["bad_h", "00".repeat(31), VEC.k1, VEC.k2],
  ["bad_k1", VEC.h, "00".repeat(31), VEC.k2], ["bad_k2", VEC.h, VEC.k1, "00".repeat(33)],
]) {
  push({ id: `droot:${tag}`, op: "derive_root", raw_hex: h, raw_hex2: k1, raw_hex3: k2 });
}
for (const [tag, r, sc] of [
  ["ok", VEC.root, FX.sc], ["bad_root", "00".repeat(31), FX.sc], ["bad_sc", VEC.root, "00".repeat(15)],
]) {
  push({ id: `dsess:${tag}`, op: "derive_session_keys", raw_hex: r, raw_hex2: sc });
}
for (const [tag, kd, n] of [
  ["ok", VEC.session.k_a2d, FIXED_N.toString("hex")],
  ["bad_kd", "00".repeat(31), FIXED_N.toString("hex")],
  ["bad_n", VEC.session.k_a2d, "00".repeat(15)],
]) {
  push({ id: `dmsg:${tag}`, op: "derive_message_key", raw_hex: kd, raw_hex2: n });
}
for (const kind of [seal.KIND_REQUEST, seal.KIND_ACK, seal.KIND_RESULT, seal.KIND_EVENT, seal.KIND_FINAL]) {
  push({ id: `hdr:${kind}`, op: "build_blob_header", num: kind, raw_hex: KID_BYTES.toString("hex"), raw_hex2: SC_BYTES.toString("hex"), raw_hex3: FIXED_N.toString("hex") });
}
const SAMPLE_HDR = seal.buildBlobHeader(seal.KIND_REQUEST, KID_BYTES, SC_BYTES, FIXED_N).toString("hex");
for (const [tag, dir, name, bind] of [
  ["a2d", seal.DIR_A2D, "show", "00".repeat(16)],
  ["d2a", seal.DIR_D2A, "answer", RID_BYTES.toString("hex")],
]) {
  push({ id: `blobad:${tag}`, op: "build_blob_ad", num: dir, raw_hex: DEV_BYTES.toString("hex"), raw_hex2: Buffer.from(name, "ascii").toString("hex"), raw_hex3: bind, raw_hex4: SAMPLE_HDR });
}
push({ id: "notesad:ok", op: "build_notes_ad", raw_hex: DEV_BYTES.toString("hex"), raw_hex2: KID_BYTES.toString("hex") });

// Link JSON decode + encode (Finding 1 & Finding 2 explicit regression cases + 200 mutations).
const explicitLinks = [
  ["omit_v", { device_id: LINK.device_id, kid: LINK.kid, root: LINK.root }],
  ["empty_name", { v: 1, device_id: LINK.device_id, kid: LINK.kid, root: LINK.root, name: "" }],
  ["html_chars", { v: 1, device_id: LINK.device_id, kid: LINK.kid, root: LINK.root, name: "R&D <a>", relay: "https://example.com/?a=1&b=2" }],
  ["empty_relay", { v: 1, device_id: LINK.device_id, kid: LINK.kid, root: LINK.root, relay: "" }],
  ["empty_paired_at", { v: 1, device_id: LINK.device_id, kid: LINK.kid, root: LINK.root, paired_at: "" }],
  ["omit_v_empty_opts", { device_id: LINK.device_id, kid: LINK.kid, root: LINK.root, name: "", relay: "", paired_at: "" }],
  ["v_zero", { v: 0, device_id: LINK.device_id, kid: LINK.kid, root: LINK.root }],
  ["v_two", { v: 2, device_id: LINK.device_id, kid: LINK.kid, root: LINK.root }],
];
for (const [tag, obj] of explicitLinks) {
  push({ id: `link:exp:${tag}`, op: "link_json", raw_hex: Buffer.from(JSON.stringify(obj), "utf8").toString("hex") });
}
for (const [tag, buf] of mutateJsonObject({ v: 1, device_id: LINK.device_id, kid: LINK.kid, root: LINK.root, name: "agent", relay: "https://relay.example", paired_at: "2026-12-06T00:00:00.000Z" }, 200, "link")) {
  push({ id: tag, op: "link_json", raw_hex: buf.toString("hex") });
}
for (const [tag, l] of [
  ["valid_full", { has_link: true, link_v: 1, link_dev: LINK.device_id, link_kid: LINK.kid, link_root: LINK.root, link_name: "agent", link_relay: "https://relay.example", link_paired_at: "2026-12-06T00:00:00.000Z" }],
  ["valid_omit_v", { has_link: true, link_v: 0, link_dev: LINK.device_id, link_kid: LINK.kid, link_root: LINK.root }],
  ["valid_empty_opts", { has_link: true, link_v: 1, link_dev: LINK.device_id, link_kid: LINK.kid, link_root: LINK.root, link_name: "", link_relay: "", link_paired_at: "" }],
  ["bad_v2", { has_link: true, link_v: 2, link_dev: LINK.device_id, link_kid: LINK.kid, link_root: LINK.root }],
  ["bad_kid", { has_link: true, link_v: 1, link_dev: LINK.device_id, link_kid: "BADKID", link_root: LINK.root }],
  ["bad_root", { has_link: true, link_v: 1, link_dev: LINK.device_id, link_kid: LINK.kid, link_root: "short" }],
  ["bad_dev", { has_link: true, link_v: 1, link_dev: "", link_kid: LINK.kid, link_root: LINK.root }],
]) {
  push({ id: `linkenc:${tag}`, op: "link_encode", ...l });
}

// sc.get query decode (separate from verify!), restored-query verify, reply decode, reply verify, scAnswer, scQuery invalid, freshness.
for (const [tag, buf] of mutateJsonObject({ kid: SC_QUERY.kid, q: SC_QUERY.q }, 120, "scq_dec")) {
  push({ id: tag, op: "sc_query_decode", raw_hex: buf.toString("hex") });
}
// Shared sc message size limit boundary rows (exact 512, 513, 33,793 board-ws band, 70,000 > uint16).
{
  const qPre = `{"kid":${JSON.stringify(SC_QUERY.kid)},`, qSuf = `"q":${JSON.stringify(SC_QUERY.q)}}`;
  const qBase = qPre + qSuf;
  const rPre = `{"sc":${JSON.stringify(VALID_SC_REPLY.sc)},`, rSuf = `"t":${JSON.stringify(VALID_SC_REPLY.t)}}`;
  const rBase = rPre + rSuf;
  for (const sz of [seal.MAX_SC_MSG_BYTES, seal.MAX_SC_MSG_BYTES + 1, seal.MAX_SEALED_PLAINTEXT + 1, 70000]) {
    const qIn = Buffer.from(qPre + " ".repeat(sz - qBase.length) + qSuf, "utf8").toString("hex");
    const qTrail = Buffer.from(qBase + " ".repeat(sz - qBase.length), "utf8").toString("hex");
    push({ id: `scq_dec:size_in_${sz}`, op: "sc_query_decode", raw_hex: qIn });
    push({ id: `scq_dec:size_trail_${sz}`, op: "sc_query_decode", raw_hex: qTrail });
    const rIn = Buffer.from(rPre + " ".repeat(sz - rBase.length) + rSuf, "utf8").toString("hex");
    const rTrail = Buffer.from(rBase + " ".repeat(sz - rBase.length), "utf8").toString("hex");
    push({ id: `scr_dec:size_in_${sz}`, op: "sc_reply_decode", raw_hex: rIn });
    push({ id: `scr_dec:size_trail_${sz}`, op: "sc_reply_decode", raw_hex: rTrail });
    push({ id: `sc_reply:size_in_${sz}`, op: "sc_reply", raw_hex: rIn });
    push({ id: `sc_reply:size_trail_${sz}`, op: "sc_reply", raw_hex: rTrail });
  }
}
for (const [tag, buf] of mutateJsonObject({ kid: SC_QUERY.kid, q: SC_QUERY.q }, 30, "scq_restored")) {
  push({ id: tag, op: "sc_query_restored_verify", raw_hex: buf.toString("hex") });
}
for (const [tag, buf] of mutateJsonObject(VALID_SC_REPLY, 100, "scr_dec")) {
  push({ id: tag, op: "sc_reply_decode", raw_hex: buf.toString("hex") });
}
for (const [tag, buf] of mutateJsonObject(VALID_SC_REPLY, 260, "sc_reply")) {
  push({ id: tag, op: "sc_reply", raw_hex: buf.toString("hex") });
}
for (const [tag, l] of [
  ["bad_dev", { has_link: true, link_v: 1, link_dev: "", link_kid: LINK.kid, link_root: LINK.root }],
  ["bad_kid", { has_link: true, link_v: 1, link_dev: LINK.device_id, link_kid: "0123", link_root: LINK.root }],
  ["bad_root", { has_link: true, link_v: 1, link_dev: LINK.device_id, link_kid: LINK.kid, link_root: "notvalid==" }],
]) {
  push({ id: `scq_inv:${tag}`, op: "sc_query_invalid", ...l });
}
for (const [tag, extra, q, scHex] of [
  ["ok_vec", {}, VEC.sc_get.q, FX.sc],
  ["ok_sc2", {}, VEC.sc_get.q, SC2_BYTES.toString("hex")],
  ["bad_q_empty", {}, "", FX.sc],
  ["bad_q_short", {}, "AAAA", FX.sc],
  ["bad_q_noncanon", {}, "A".repeat(21) + "B", FX.sc],
  ["bad_q_nul_suffix", {}, VEC.sc_get.q + "\x00extra", FX.sc],
  ["bad_dev_nul", { has_link: true, link_v: 1, link_dev: "molty\x00x", link_kid: LINK.kid, link_root: LINK.root }, VEC.sc_get.q, FX.sc],
  ["bad_sc_empty", {}, VEC.sc_get.q, ""],
  ["bad_sc_15", {}, VEC.sc_get.q, "00".repeat(15)],
  ["bad_sc_17", {}, VEC.sc_get.q, "00".repeat(17)],
  ["bad_link", { has_link: true, link_v: 1, link_dev: "", link_kid: LINK.kid, link_root: LINK.root }, VEC.sc_get.q, FX.sc],
]) {
  push({ id: `sc_ans:${tag}`, op: "sc_answer", ...extra, text: q, raw_hex: scHex });
}
for (const [tag, t1, t2] of [
  ["zero_1000", 0, 1000], ["zero_zero", 0, 0], ["neg_zero", -1000, 0], ["neg_pos", -1000, 1000],
  ["one_one", 1, 1], ["one_1000", 1, 1000], ["t0_t0", T0, T0], ["t0_1000", T0, T0 + 1000],
  ["just_fresh", T0, T0 + seal.SC_FRESH_MS - 1], ["exact_exp", T0, T0 + seal.SC_FRESH_MS],
  ["past_exp", T0, T0 + seal.SC_FRESH_MS + 1], ["skew_back", T0, T0 - 1],
  ["now_zero", T0, 0], ["now_neg", T0, -1],
]) {
  push({ id: `fresh:${tag}`, op: "sc_is_fresh", t1, t2 });
}

// Command/reply/layout helpers (direct checks).
for (const name of ["status", "creature.list", "pkg.list", "imu", "show", "ask", "mood", "act", "pkg.install", "scene.play", "scene.queue", "pkg.remove", "unpair", "sc.get", "pair", "notes.set", "", "unknown", "status\x00x", "show\x00x"]) {
  const tag = name ? name.replace(/\x00/g, "_nul_") : "empty";
  push({ id: `ismut:${tag}`, op: "is_mutation", name });
  push({ id: `ispriv:${tag}`, op: "is_private_allowed", name });
}
for (const [tag, raw] of [
  ["atlas", '{"items":[{"k":"atlas","r":1}]}'],
  ["mixed", '{"items":[{"k":"text"},{"k":"atlas"}]}'],
  ["null_then_atlas", '{"items":[null,{"k":"atlas"}]}'],
  ["text_only", '{"items":[{"k":"text"}]}'],
  ["empty_items", '{"items":[]}'],
  ["empty_obj", "{}"],
  ["upper_atlas", '{"items":[{"k":"ATLAS"}]}'],
  ["string_items", '{"items":"atlas"}'],
  ["null_root", "null"],
  ["arr_root", "[]"],
]) {
  push({ id: `atlas:${tag}`, op: "layout_has_atlas", raw_hex: Buffer.from(raw, "utf8").toString("hex") });
}
for (const [tag, cmd, kind, replyName, raw] of [
  ["status_ok", "status", "result", "status", '{"ok":true}'],
  ["status_err", "status", "result", "status", '{"ok":false,"error":"busy"}'],
  ["status_err_empty", "status", "result", "status", '{"ok":false,"error":""}'],
  ["status_no_err", "status", "result", "status", '{"ok":false}'],
  ["status_wrong_name", "status", "result", "show", '{"ok":true}'],
  ["status_wrong_kind", "status", "ack", "status", '{"ok":true}'],
  ["ask_idx0", "ask", "final", "answer", '{"index":0,"label":"yes"}'],
  ["ask_idx_max", "ask", "final", "answer", '{"index":4}'],
  ["ask_idx_oob", "ask", "final", "answer", '{"index":5}'],
  ["ask_idx_neg", "ask", "final", "answer", '{"index":-1}'],
  ["ask_idx_reason", "ask", "final", "answer", '{"index":0,"reason":"timeout"}'],
  ["ask_timeout", "ask", "final", "answer", '{"index":null,"reason":"timeout"}'],
  ["ask_cancelled", "ask", "final", "answer", '{"reason":"cancelled"}'],
  ["ask_bad_reason", "ask", "final", "answer", '{"reason":"other"}'],
  ["ask_label_only", "ask", "final", "answer", '{"label":"yes","reason":"timeout"}'],
  ["ask_err", "ask", "result", "ask", '{"ok":false,"error":"busy"}'],
  ["ask_ok_result", "ask", "result", "ask", '{"ok":true}'],
  ["ask_ack", "ask", "ack", "ask", '{"id":"a1"}'],
  ["pkg_installed", "pkg.install", "final", "end", '{"state":"installed"}'],
  ["pkg_declined", "pkg.install", "final", "end", '{"state":"declined"}'],
  ["pkg_failed", "pkg.install", "final", "end", '{"state":"failed"}'],
  ["pkg_bad_state", "pkg.install", "final", "end", '{"state":"done"}'],
  ["pkg_err", "pkg.install", "result", "pkg.install", '{"ok":false,"error":"e"}'],
  ["null_data", "status", "result", "status", "null"],
]) {
  push({ id: `term:${tag}`, op: "is_terminal_reply", cmd, kind, reply_name: replyName, raw_hex: Buffer.from(raw, "utf8").toString("hex") });
}
for (const [tag, kind, replyName, omitData, raw] of [
  ["omit_valid", "final", "end", true, ""],
  ["omit_wrong_kind", "event", "end", true, ""],
  ["omit_wrong_name", "final", "ring", true, ""],
  ["done", "final", "end", false, '{"state":"done"}'],
  ["replaced", "final", "end", false, '{"state":"replaced"}'],
  ["cleared", "final", "end", false, '{"state":"cleared"}'],
  ["installed", "final", "end", false, '{"state":"installed"}'],
  ["empty", "final", "end", false, "{}"],
  ["null_data", "final", "end", false, "null"],
]) {
  push({ id: `subend:${tag}`, op: "is_subscription_end", kind, reply_name: replyName, omit_data: omitData, raw_hex: raw ? Buffer.from(raw, "utf8").toString("hex") : "" });
}

// Private commands (validatePrivateCommand separately + real public seal/Seal cross-opened below!).
const cmdCases = [];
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
  const c = { id: `conf:${tc.id}`, name: tc.input.name, args_hex: Buffer.from(JSON.stringify(args), "utf8").toString("hex") };
  if (tc.input.layout) c.layout_hex = Buffer.from(JSON.stringify(tc.input.layout), "utf8").toString("hex");
  cmdCases.push(c);
  if (tc.expect.accept && args && typeof args === "object" && !Array.isArray(args) && !tc.input.repeat_field) {
    cmdSeeds.push({ id: tc.id, name: tc.input.name, args, layout: tc.input.layout });
  }
}
for (const seed of cmdSeeds) {
  for (const [tag, buf] of mutateJsonObject(seed.args, 42, seed.id)) {
    const c = { id: tag, name: seed.name, args_hex: buf.toString("hex") };
    if (seed.layout) c.layout_hex = Buffer.from(JSON.stringify(seed.layout), "utf8").toString("hex");
    cmdCases.push(c);
  }
}
for (const [tag, buf] of mutateJsonObject({ items: [{ k: "atlas", r: 1 }] }, 60, "layout_atlas")) {
  cmdCases.push({
    id: tag,
    name: "scene.play",
    args_hex: Buffer.from(JSON.stringify({ pkg: "custom", layout: "sky" }), "utf8").toString("hex"),
    layout_hex: buf.toString("hex"),
  });
}
for (const c of cmdCases) push({ ...c, id: `cmdv:${c.id}`, op: "private_command_validate" });
// Shared JSON value budget boundary rows on schema-valid rhythm.play commands (4094/4095/4096/4097 args values).
for (const argsNodes of [seal.MAX_JSON_VALUES - 2, seal.MAX_JSON_VALUES - 1, seal.MAX_JSON_VALUES, seal.MAX_JSON_VALUES + 1]) {
  const k = argsNodes - 8;
  const rawArgs = Buffer.from(JSON.stringify({ bpm: 120, pick: 0, rhythms: [{}], regions: [{ p: new Array(k).fill(0) }] }), "utf8");
  const c = { id: `rhythm_values_${argsNodes}`, name: "rhythm.play", args_hex: rawArgs.toString("hex") };
  cmdCases.push(c);
  push({ ...c, id: `cmdv:${c.id}`, op: "private_command_validate" });
}
push({ id: "cmdv:nul_show", op: "private_command_validate", name: "show\x00extra", args_hex: Buffer.from('{"text":"hi"}', "utf8").toString("hex") });
push({ id: "cmdv:nul_status", op: "private_command_validate", name: "status\x00extra", args_hex: Buffer.from("{}", "utf8").toString("hex") });

// Mutated sealed_request, open_reply, subscription_event, notes_open.
for (const [tag, buf] of mutateJsonObject({ rid: RID_B64, args: { text: "hello", wpm: 250 } }, 220, "sealed_req")) {
  const blob = sealRawTraffic(seal.DIR_A2D, seal.KIND_REQUEST, "show", Buffer.alloc(16), buf);
  if (blob) push({ id: tag, op: "sealed_request", name: "show", blob });
}
// Shared JSON value budget boundary rows on sealed requests (including simultaneous 33,792B + 4,096 nodes).
{
  const makeReqRaw = (totalValues, padToMaxBytes) => {
    const fixedNodes = padToMaxBytes ? 11 : 10;
    const reg = { p: new Array(totalValues - fixedNodes).fill(0) };
    if (padToMaxBytes) reg.s = "";
    const obj = { args: { bpm: 120, pick: 0, regions: [reg], rhythms: [{}] }, rid: RID_B64 };
    if (padToMaxBytes) {
      const baseLen = Buffer.byteLength(JSON.stringify(obj), "utf8");
      reg.s = "a".repeat(seal.MAX_SEALED_PLAINTEXT - baseLen);
    }
    return Buffer.from(JSON.stringify(obj), "utf8");
  };
  for (const [tag, raw] of [
    ["values_4096_max_bytes", makeReqRaw(seal.MAX_JSON_VALUES, true)],
    ["values_4096_ok", makeReqRaw(seal.MAX_JSON_VALUES, false)],
    ["values_4097_too_large", makeReqRaw(seal.MAX_JSON_VALUES + 1, false)],
  ]) {
    const blob = sealRawTraffic(seal.DIR_A2D, seal.KIND_REQUEST, "rhythm.play", Buffer.alloc(16), raw);
    if (!blob) throw new Error(`failed to seal ${tag}`);
    push({ id: `sealed_req:${tag}`, op: "sealed_request", name: "rhythm.play", blob });
  }
}
const sampleReqBlob = seal.seal(LINK, SC_B64, "show", { text: "hi" }).blob;
const sampleRepBlob = seal.sealReply(LINK, SC_B64, "result", "show", RID_B64, { ok: true }).blob;
push({ id: "sealed_req:wrong_name", op: "sealed_request", name: "status", blob: sampleReqBlob });
push({ id: "sealed_req:nul_name", op: "sealed_request", name: "show\x00extra", blob: sampleReqBlob });
push({ id: "sealed_req:nul_dev", op: "sealed_request", name: "show", blob: sampleReqBlob, has_link: true, link_v: 1, link_dev: "molty\x00x", link_kid: LINK.kid, link_root: LINK.root });
push({ id: "sealed_req:d2a_blob", op: "sealed_request", name: "show", blob: sampleRepBlob });
push({ id: "sealed_req:bad_link", op: "sealed_request", name: "show", blob: sampleReqBlob, has_link: true, link_v: 1, link_dev: "molty-other", link_kid: LINK.kid, link_root: LINK.root });

for (const [tag, buf] of mutateJsonObject({ ok: true, result: { fw: "1.0" } }, 80, "open_rep")) {
  const blob = sealRawTraffic(seal.DIR_D2A, seal.KIND_RESULT, "status", RID_BYTES, buf);
  if (blob) push({ id: tag, op: "open_reply", name: "status", rid: RID_B64, blob });
}
push({ id: "open_rep:wrong_rid", op: "open_reply", name: "show", rid: SC2_B64, blob: sampleRepBlob });
push({ id: "open_rep:wrong_name", op: "open_reply", name: "status", rid: RID_B64, blob: sampleRepBlob });
push({ id: "open_rep:a2d_blob", op: "open_reply", name: "show", rid: RID_B64, blob: sampleReqBlob });
push({ id: "open_rep:bad_rid", op: "open_reply", name: "show", rid: "bad", blob: sampleRepBlob });

for (const [tag, buf] of mutateJsonObject({ delta: 1, seq: 1 }, 120, "sub:ring")) {
  const blob = sealRawTraffic(seal.DIR_D2A, seal.KIND_EVENT, "ring", RID_BYTES, buf);
  if (blob) push({ id: tag, op: "subscription_event", event_name: "ring", blob });
}
for (const [tag, buf] of mutateJsonObject({ state: "done", seq: 2 }, 120, "sub:end")) {
  const blob = sealRawTraffic(seal.DIR_D2A, seal.KIND_FINAL, "end", RID_BYTES, buf);
  if (blob) push({ id: tag, op: "subscription_event", event_name: "end", blob });
}

for (const [tag, buf] of mutateJsonObject({ greeting: "hello", theme: "calm" }, 140, "notes")) {
  const record = sealRawNotes(buf);
  if (record) push({ id: tag, op: "notes_open", record });
}
const sampleNotesRec = seal.notesSeal(LINK, { a: 1 });
push({ id: "notes:wrong_dev", op: "notes_open", record: sampleNotesRec, has_link: true, link_v: 1, link_dev: "molty-other", link_kid: LINK.kid, link_root: LINK.root });
push({ id: "notes:bad_rec", op: "notes_open", record: "AAAA" });

// Pairing mutations: pairStart malformed invites/device/name, pair_m1, pair_m2, pair_confirm, pair_receipt, pair_receipt_state.
for (const [tag, inv, dev, name] of [
  ["ok", FX.invite, FX.device_id, "test-agent"],
  ["empty_inv", "", FX.device_id, "agent"],
  ["legacy_inv", "ABCDEF12", FX.device_id, "agent"],
  ["short_inv", "mi1.short", FX.device_id, "agent"],
  ["v2_inv", "mi2." + "A".repeat(43), FX.device_id, "agent"],
  ["badchar_inv", "mi1." + "!".repeat(43), FX.device_id, "agent"],
  ["empty_dev", FX.invite, "", "agent"],
  ["nul_dev", FX.invite, "a\x00b", "agent"],
  ["nonascii_dev", FX.invite, "molty-\u00e9", "agent"],
  ["empty_name", FX.invite, FX.device_id, ""],
  ["long_name", FX.invite, FX.device_id, "a".repeat(33)],
  ["ctrl_name", FX.invite, FX.device_id, "a\nb"],
  ["del_name", FX.invite, FX.device_id, "a\x7fb"],
]) {
  push({ id: `pstart:${tag}`, op: "pair_start_check", text: inv, name: dev, cmd: name });
}
for (const [tag, buf] of mutateJsonObject({ name: "test-agent" }, 120, "pair_m1")) {
  push({ id: tag, op: "pair_m1", m1: sealRawM1(buf) });
}
const validM1 = seal.pairStart(FX.invite, FX.device_id, "agent").m1;
// Shared pairing m1 size limit boundary rows (exact limit, one over, and review blocker sizes).
{
  const baseM1 = '{"name":"test-agent"}';
  for (const [tag, ptLen] of [
    ["exact_1024", seal.MAX_PAIR_M1_BYTES - 48],
    ["over_1025", seal.MAX_PAIR_M1_BYTES - 47],
    ["review_33792", seal.MAX_SEALED_PLAINTEXT],
    ["review_33793", seal.MAX_SEALED_PLAINTEXT + 1],
    ["review_33803", seal.MAX_SEALED_PLAINTEXT + 11],
  ]) {
    const payload = Buffer.from(baseM1 + " ".repeat(ptLen - baseM1.length), "utf8");
    push({ id: `pair_m1:${tag}`, op: "pair_m1", m1: sealRawM1(payload) });
  }
  push({ id: "pair_m1:bad_b64_over", op: "pair_m1", m1: "!".repeat(seal.MAX_PAIR_M1_B64 + 1) });
}
push({ id: "pair_m1:bad_inv", op: "pair_m1", flag: true, text: "mi1.short", name: FX.device_id, raw_hex: FX.sc, m1: validM1 });
push({ id: "pair_m1:bad_sc", op: "pair_m1", flag: true, text: FX.invite, name: FX.device_id, raw_hex: "00".repeat(15), m1: validM1 });
push({ id: "pair_m1:bad_dev", op: "pair_m1", flag: true, text: FX.invite, name: "", raw_hex: FX.sc, m1: validM1 });

for (const [tag, buf] of mutateJsonObject({ sc: SC_B64 }, 120, "pair_m2")) {
  push({ id: tag, op: "pair_m2", m2: sealRawM2(buf) });
}

const confirmRaw = seal.b64urlDecode(VEC.confirm);
const confirmMutants = [
  ["ok", VEC.confirm],
  ["empty", ""],
  ["short", seal.b64urlEncode(confirmRaw.subarray(0, 47))],
  ["long", seal.b64urlEncode(Buffer.concat([confirmRaw, Buffer.from([0])]))],
  ["padded", VEC.confirm + "="],
  ["bad_char", VEC.confirm.slice(0, -1) + "+"],
];
for (let b = 0; b < confirmRaw.length; b++) {
  const flipped = Buffer.from(confirmRaw);
  flipped[b] ^= 1 << (b % 8);
  confirmMutants.push([`flip_${b}`, seal.b64urlEncode(flipped)]);
}
for (const [tag, text] of confirmMutants) {
  push({ id: `pair_conf:${tag}`, op: "pair_confirm", text });
}

const receiptRaw = seal.b64urlDecode(VEC.receipt_ok);
const receiptMutants = [
  ["ok", VEC.receipt_ok], ["reject", VEC.receipt_reject], ["empty", ""],
  ["short", seal.b64urlEncode(receiptRaw.subarray(0, 32))],
  ["long", seal.b64urlEncode(Buffer.concat([receiptRaw, Buffer.from([0])]))],
  ["padded", VEC.receipt_ok + "="], ["bad_char", VEC.receipt_ok.slice(0, -1) + "+"],
  ["decision_2", seal.b64urlEncode(Buffer.concat([Buffer.from([2]), receiptRaw.subarray(1)]))],
];
for (let b = 0; b < receiptRaw.length; b++) {
  const flipped = Buffer.from(receiptRaw);
  flipped[b] ^= 1 << (b % 8);
  receiptMutants.push([`flip_${b}`, seal.b64urlEncode(flipped)]);
}
for (const [tag, receipt] of receiptMutants) push({ id: `pair_rcpt:${tag}`, op: "pair_receipt", receipt });
for (const [kind, flag] of [["offered", true], ["offered", false], ["done", true], ["nil", true]]) {
  push({ id: `pair_rcpt_st:${kind}_${flag}`, op: "pair_receipt_state", kind, flag });
}

// CueMark tuple JSON (real validatePrivateCommand in Node vs CueMark.UnmarshalJSON in Go).
const cueMarkRawCases = [
  '[0,"nod"]', '[4096,"happy"]', '[0,"nod",1]', '[0]', '[]', 'null', '{}',
  '[null,"nod"]', '[0,null]', '[null,null]', '[-1,"nod"]', '[4097,"nod"]',
  '[1.5,"nod"]', '[9007199254740992,"nod"]', '[9007199254740993,"nod"]',
  '[0,"NOD"]', '[0,"not_a_cue"]', '[0,""]', '["0","nod"]', '[0,"\\ud800"]',
  '[0,"nod"] 1', '\ufeff[0,"nod"]', '[0,"p\\u0130nk"]', '[0,"pee\\u212a"]',
];
for (let i = 0; i < cueMarkRawCases.length; i++) {
  push({ id: `cuemark:${i}`, op: "cue_mark_json", raw_hex: Buffer.from(cueMarkRawCases[i], "utf8").toString("hex") });
}
for (let i = 0; i < 60; i++) {
  const w = rng() < 0.5 ? pick(ODD_NUMBERS) : String(randInt(-5, 4110));
  const cueName = rng() < 0.5 ? pick([...seal.MOODS, ...seal.ACTIONS]) : pick(["NOD", "HAPPY", "unknown", "", "p\u0130nk"]);
  const extra = rng() < 0.25 ? ",1" : "";
  push({ id: `cuemark:rand_${i}`, op: "cue_mark_json", raw_hex: Buffer.from(`[${w},${JSON.stringify(cueName)}${extra}]`, "utf8").toString("hex") });
}

// Inline cues.
const cueBase = CONF.cases.filter((c) => c.role === "cues").map((c) => c.input.text);
const cueMutants = [
  ...cueBase, "[nod] hello", "  [HAPPY]  world ", "[shake-head] a [Glance Left] b",
  "\ufeff[nod] a\u0085 [happy] b \u00a0", "[pee\u212a] [\u0130dle] [w\u0130ggle]",
  "a [nod\\] b \\[nod\\] c", "a [nod\n] b [nod\r] c",
];
for (let i = 0; i < 60; i++) {
  const prefix = pick(["", " ", "\ufeff", "\u0085", "\u00a0", "\u2003"]);
  const tag = pick(["nod", "NOD", "Shake-Head", "pee\u212a", "\u0130dle", "not_real", "\ud83d\ude00".repeat(12), "\ud83d\ude00".repeat(13)]);
  const body = pick(["hello", "a  b", "x\ny", "\\[nod\\]", ""]);
  cueMutants.push(`${prefix}[${tag}] ${body}`);
}
for (let i = 0; i < cueMutants.length; i++) push({ id: `cues:${i}`, op: "cues_text", text: cueMutants[i] });

// ---- Main runner ----
const go = await startGoHarness();
const cMod = startCHarness();
try {
  // 1. Run all stateless cases in one pipelined batch (Node vs Go, and Node vs C on shared board ops).
  const nodeStateless = stateless.map(runNodeStateless);
  const cStatelessIdx = [];
  const cStatelessReqs = [];
  for (let i = 0; i < stateless.length; i++) {
    if (C_STATELESS_OPS.has(stateless[i].op)) {
      cStatelessIdx.push(i);
      cStatelessReqs.push(stateless[i]);
    }
  }
  const [goStateless, cStateless] = await Promise.all([go.callBatch(stateless), cMod.callBatch(cStatelessReqs)]);
  for (let i = 0; i < stateless.length; i++) {
    recordComparison(stateless[i].op, stateless[i].id, JSON.stringify(stateless[i]), nodeStateless[i], goStateless[i], "go");
  }
  for (let j = 0; j < cStatelessIdx.length; j++) {
    const i = cStatelessIdx[j];
    recordComparison(stateless[i].op, stateless[i].id, JSON.stringify(stateless[i]), nodeStateless[i], cStateless[j], "c");
  }

  // 2. Real public seal / Seal on every private command + invalid link/sc, cross-opened in the other language!
  const sealCmdInputs = [
    ...cmdCases.map((c) => ({ ...c, id: `cmds:${c.id}`, op: "private_command_seal" })),
    { id: "cmds:bad_sc", op: "private_command_seal", name: "status", args_hex: Buffer.from("{}", "utf8").toString("hex"), sc: "short", flag: true },
    { id: "cmds:bad_link", op: "private_command_seal", name: "status", args_hex: Buffer.from("{}", "utf8").toString("hex"), has_link: true, link_v: 1, link_dev: "", link_kid: LINK.kid, link_root: LINK.root },
  ];
  const nodeSealCmds = sealCmdInputs.map((tc) => {
    const res = { id: tc.id, accept: false, error: "", out: "" };
    try {
      const { val, opts } = parseArgsAndOptsNode(tc.args_hex, tc.layout_hex);
      const sc = tc.flag ? tc.sc : SC_B64;
      const out = seal.seal(linkFromCase(tc), sc, tc.name, val, opts);
      res.accept = true;
      res.out = `${out.rid}:${out.blob}`;
    } catch (err) {
      res.error = err instanceof seal.SealError ? err.code : "bad_seal";
    }
    return res;
  });
  const goSealCmds = await go.callBatch(sealCmdInputs);
  const goCrossOpenReqs = [];
  const goCrossOpenMeta = [];
  const cCrossOpenReqs = [];
  const cCrossOpenMeta = [];
  for (let i = 0; i < sealCmdInputs.length; i++) {
    const tc = sealCmdInputs[i], nr = nodeSealCmds[i], gr = goSealCmds[i];
    if (!nr.accept || !gr.accept) {
      recordComparison("private_command_seal", tc.id, JSON.stringify(tc), nr, gr);
      continue;
    }
    const wantArgs = seal.canonicalJson(seal.parseStrictJson(Buffer.from(tc.args_hex, "hex"), "bad_seal"));
    const [nRid, nBlob] = nr.out.split(":");
    const [gRid, gBlob] = gr.out.split(":");
    // Node opens Go's real Seal blob.
    let nodeOpenedOk = false, nodeOpenedDetail = "";
    try {
      const op = seal.openRequest(LINK, tc.name, gBlob);
      nodeOpenedOk = op.rid === gRid && op.sc === SC_B64 && seal.canonicalJson(op.args) === wantArgs;
      if (!nodeOpenedOk) nodeOpenedDetail = `got rid=${op.rid} sc=${op.sc}`;
    } catch (e) { nodeOpenedDetail = String(e); }
    recordCheck("private_command_seal", `${tc.id}:node_opens_go`, nodeOpenedOk, nodeOpenedDetail);
    // Queue Go to open Node's real seal blob, and C to open BOTH Node's and Go's real blobs!
    goCrossOpenReqs.push({ id: `${tc.id}:go_opens_node`, op: "sealed_request", name: tc.name, blob: nBlob });
    goCrossOpenMeta.push({ id: `${tc.id}:go_opens_node`, want: `${nRid}:${SC_B64}:${wantArgs}` });
    cCrossOpenReqs.push({ id: `${tc.id}:c_opens_node`, op: "sealed_request", name: tc.name, blob: nBlob });
    cCrossOpenMeta.push({ id: `${tc.id}:c_opens_node`, want: `${nRid}:${SC_B64}:${wantArgs}` });
    cCrossOpenReqs.push({ id: `${tc.id}:c_opens_go`, op: "sealed_request", name: tc.name, blob: gBlob });
    cCrossOpenMeta.push({ id: `${tc.id}:c_opens_go`, want: `${gRid}:${SC_B64}:${wantArgs}` });
  }
  const [goCrossOpened, cCrossOpened] = await Promise.all([go.callBatch(goCrossOpenReqs), cMod.callBatch(cCrossOpenReqs)]);
  for (let i = 0; i < goCrossOpened.length; i++) {
    const g = goCrossOpened[i], m = goCrossOpenMeta[i];
    recordCheck("private_command_seal", m.id, g.accept && g.out === m.want, `go=${JSON.stringify(g)} want=${m.want}`);
  }
  for (let i = 0; i < cCrossOpened.length; i++) {
    const c = cCrossOpened[i], m = cCrossOpenMeta[i];
    recordCheck("private_command_seal", m.id, c.accept && c.out === m.want, `c=${JSON.stringify(c)} want=${m.want}`, true);
  }

  // 3. Real public sealReply / SealReply (all 4 kinds + invalid inputs), cross-opened in the other language!
  const sealReplyInputs = [
    { id: "srep:ack", kind: "ack", name: "ask", rid: RID_B64, raw_hex: Buffer.from('{"id":"a1"}', "utf8").toString("hex") },
    { id: "srep:result", kind: "result", name: "show", rid: RID_B64, raw_hex: Buffer.from('{"ok":true,"n":42}', "utf8").toString("hex") },
    { id: "srep:event", kind: "event", name: "ring", rid: RID_B64, raw_hex: Buffer.from('{"delta":1,"seq":1}', "utf8").toString("hex") },
    { id: "srep:final", kind: "final", name: "answer", rid: RID_B64, raw_hex: Buffer.from('{"index":0,"label":"yes"}', "utf8").toString("hex") },
    { id: "srep:bad_kind_req", kind: "request", name: "show", rid: RID_B64, raw_hex: Buffer.from('{"ok":true}', "utf8").toString("hex") },
    { id: "srep:bad_kind_bogus", kind: "bogus", name: "show", rid: RID_B64, raw_hex: Buffer.from('{"ok":true}', "utf8").toString("hex") },
    { id: "srep:bad_name_empty", kind: "result", name: "", rid: RID_B64, raw_hex: Buffer.from('{"ok":true}', "utf8").toString("hex") },
    { id: "srep:bad_rid", kind: "result", name: "show", rid: "bad", raw_hex: Buffer.from('{"ok":true}', "utf8").toString("hex") },
    { id: "srep:bad_sc", kind: "result", name: "show", rid: RID_B64, sc: "bad", flag: true, raw_hex: Buffer.from('{"ok":true}', "utf8").toString("hex") },
    { id: "srep:null_data", kind: "result", name: "show", rid: RID_B64, raw_hex: Buffer.from("null", "utf8").toString("hex") },
    { id: "srep:arr_data", kind: "result", name: "show", rid: RID_B64, raw_hex: Buffer.from("[]", "utf8").toString("hex") },
    { id: "srep:too_large", kind: "result", name: "show", rid: RID_B64, raw_hex: Buffer.from(JSON.stringify({ x: "a".repeat(seal.MAX_SEALED_PLAINTEXT) }), "utf8").toString("hex") },
    { id: "srep:values_4096_ok", kind: "result", name: "show", rid: RID_B64, raw_hex: Buffer.from(JSON.stringify({ x: new Array(seal.MAX_JSON_VALUES - 2).fill(0) }), "utf8").toString("hex") },
    { id: "srep:values_4097_too_large", kind: "result", name: "show", rid: RID_B64, raw_hex: Buffer.from(JSON.stringify({ x: new Array(seal.MAX_JSON_VALUES - 1).fill(0) }), "utf8").toString("hex") },
    { id: "srep:bad_link", kind: "result", name: "show", rid: RID_B64, raw_hex: Buffer.from('{"ok":true}', "utf8").toString("hex"), has_link: true, link_v: 1, link_dev: "", link_kid: LINK.kid, link_root: LINK.root },
  ].map((c) => ({ ...c, op: "seal_reply" }));
  const nodeSealReps = sealReplyInputs.map((tc) => {
    const res = { id: tc.id, accept: false, error: "", out: "" };
    try {
      const data = seal.parseStrictJson(Buffer.from(tc.raw_hex, "hex"), "bad_seal");
      const sc = tc.flag ? tc.sc : SC_B64;
      res.out = seal.sealReply(linkFromCase(tc), sc, tc.kind, tc.name, tc.rid, data).blob;
      res.accept = true;
    } catch (err) { res.error = err instanceof seal.SealError ? err.code : "bad_seal"; }
    return res;
  });
  const [goSealReps, cSealReps] = await Promise.all([go.callBatch(sealReplyInputs), cMod.callBatch(sealReplyInputs)]);
  for (let i = 0; i < sealReplyInputs.length; i++) {
    const tc = sealReplyInputs[i], nr = nodeSealReps[i], gr = goSealReps[i], cr = cSealReps[i];
    if (!nr.accept || !gr.accept) {
      recordComparison("seal_reply", tc.id, JSON.stringify(tc), nr, gr, "go");
      recordComparison("seal_reply", tc.id, JSON.stringify(tc), nr, cr, "c");
      continue;
    }
    const wantData = seal.canonicalJson(seal.parseStrictJson(Buffer.from(tc.raw_hex, "hex"), "bad_seal"));
    const wantOut = `${tc.kind}:${SC_B64}:${wantData}`;
    let nodeOk = false, detail = "";
    try {
      const op = seal.open(LINK, tc.name, gr.out, tc.rid);
      nodeOk = `${op.kind}:${op.sc}:${seal.canonicalJson(op.data)}` === wantOut;
    } catch (e) { detail = String(e); }
    recordCheck("seal_reply", `${tc.id}:node_opens_go`, nodeOk, detail);
    const goOp = await go.call({ id: `${tc.id}:go_opens_node`, op: "open_reply", name: tc.name, rid: tc.rid, blob: nr.out });
    recordCheck("seal_reply", `${tc.id}:go_opens_node`, goOp.accept && goOp.out === wantOut, JSON.stringify(goOp));

    // C seals reply -> both Node and Go open C's real blob!
    recordCheck("seal_reply", `${tc.id}:c_accept`, cr.accept, JSON.stringify(cr), true);
    let nodeOpensCOk = false, nodeOpensCDetail = "";
    if (cr.accept) {
      try {
        const op = seal.open(LINK, tc.name, cr.out, tc.rid);
        nodeOpensCOk = `${op.kind}:${op.sc}:${seal.canonicalJson(op.data)}` === wantOut;
      } catch (e) { nodeOpensCDetail = String(e); }
    }
    recordCheck("seal_reply", `${tc.id}:node_opens_c`, nodeOpensCOk, nodeOpensCDetail, true);
    const goOpensC = cr.accept
      ? await go.call({ id: `${tc.id}:go_opens_c`, op: "open_reply", name: tc.name, rid: tc.rid, blob: cr.out })
      : { accept: false };
    recordCheck("seal_reply", `${tc.id}:go_opens_c`, goOpensC.accept && goOpensC.out === wantOut, JSON.stringify(goOpensC), true);
  }

  // 4. Real public notesSeal / NotesSeal (valid + boundary + invalid), cross-opened in the other language!
  const notesSealInputs = [
    { id: "nseal:empty", raw_hex: Buffer.from("{}", "utf8").toString("hex") },
    { id: "nseal:nested", raw_hex: Buffer.from(JSON.stringify({ greeting: "hi", u: "\u2028".repeat(10), arr: [1, true, null] }), "utf8").toString("hex") },
    { id: "nseal:max_fit", raw_hex: Buffer.from(JSON.stringify({ x: "a".repeat(seal.MAX_NOTES_PLAINTEXT - 8) }), "utf8").toString("hex") },
    { id: "nseal:too_large", raw_hex: Buffer.from(JSON.stringify({ x: "a".repeat(seal.MAX_NOTES_PLAINTEXT - 7) }), "utf8").toString("hex") },
    { id: "nseal:null_doc", raw_hex: Buffer.from("null", "utf8").toString("hex") },
    { id: "nseal:arr_doc", raw_hex: Buffer.from("[]", "utf8").toString("hex") },
    { id: "nseal:bad_link", raw_hex: Buffer.from("{}", "utf8").toString("hex"), has_link: true, link_v: 1, link_dev: "", link_kid: LINK.kid, link_root: LINK.root },
  ].map((c) => ({ ...c, op: "notes_seal" }));
  const nodeNotes = notesSealInputs.map((tc) => {
    const res = { id: tc.id, accept: false, error: "", out: "" };
    try {
      const doc = seal.parseStrictJson(Buffer.from(tc.raw_hex, "hex"), "bad_seal");
      res.out = seal.notesSeal(linkFromCase(tc), doc);
      res.accept = true;
    } catch (err) { res.error = err instanceof seal.SealError ? err.code : "bad_seal"; }
    return res;
  });
  const goNotes = await go.callBatch(notesSealInputs);
  for (let i = 0; i < notesSealInputs.length; i++) {
    const tc = notesSealInputs[i], nr = nodeNotes[i], gr = goNotes[i];
    if (!nr.accept || !gr.accept) {
      recordComparison("notes_seal", tc.id, JSON.stringify(tc), nr, gr);
      continue;
    }
    const wantHex = Buffer.from(seal.canonicalJson(seal.parseStrictJson(Buffer.from(tc.raw_hex, "hex"), "bad_seal")), "utf8").toString("hex");
    let nodeOk = false, detail = "";
    try {
      const doc = seal.notesOpen(LINK, gr.out);
      nodeOk = Buffer.from(seal.canonicalJson(doc), "utf8").toString("hex") === wantHex;
    } catch (e) { detail = String(e); }
    recordCheck("notes_seal", `${tc.id}:node_opens_go`, nodeOk, detail);
    const goOp = await go.call({ id: `${tc.id}:go_opens_node`, op: "notes_open", record: nr.out });
    recordCheck("notes_seal", `${tc.id}:go_opens_node`, goOp.accept && goOp.out === wantHex, JSON.stringify(goOp));
  }

  // 5. Live cross-language pairing (both directions, approve AND reject, using ONLY public functions!).
  const liveInv = seal.formatInvite(crypto.randomBytes(32));
  const liveDev = "molty-0123456789abcdef0123456789abcdef";
  const livePairedAt = "2026-12-06T00:00:00.000Z";
  for (const approved of [true, false]) {
    // 5a. Node initiator <-> Go responder
    const ps = seal.pairStart(liveInv, liveDev, "node-agent");
    const ra = await go.call({ id: `live_pair_n2g_ra:${approved}`, op: "live_resp_accept", handle: `r_${approved}`, text: liveInv, name: liveDev, m1: ps.m1, raw_hex: SC_BYTES.toString("hex") });
    recordCheck("live_pair", `n2g_ra:${approved}`, ra.accept, JSON.stringify(ra));
    const raData = JSON.parse(ra.out);
    recordCheck("live_pair", `n2g_name:${approved}`, raData.name === "node-agent", raData.name);
    const po = seal.pairOffer(ps.state, raData.m2);
    recordCheck("live_pair", `n2g_sc:${approved}`, po.sc === SC_B64, po.sc);
    const vc = await go.call({ id: `live_pair_n2g_vc:${approved}`, op: "live_resp_confirm", handle: `r_${approved}`, text: po.confirm });
    recordCheck("live_pair", `n2g_vc:${approved}`, vc.accept, JSON.stringify(vc));
    const rc = await go.call({ id: `live_pair_n2g_rc:${approved}`, op: "live_resp_receipt", handle: `r_${approved}`, flag: approved });
    recordCheck("live_pair", `n2g_rc:${approved}`, rc.accept, JSON.stringify(rc));
    if (approved) {
      const link = seal.pairFinish(po.state, rc.out, { pairedAt: livePairedAt });
      const saved = seal.encodeLink(link);
      const goReopen = await go.call({ id: "live_pair_n2g_reopen", op: "link_json", raw_hex: Buffer.from(saved, "utf8").toString("hex") });
      recordCheck("live_pair", "n2g_link_saved", goReopen.accept && goReopen.out === saved, JSON.stringify(goReopen));
      const { blob, rid } = seal.seal(link, po.sc, "status", {});
      const goOpen = await go.call({
        id: "live_pair_n2g_traffic", op: "sealed_request", name: "status", blob,
        has_link: true, link_v: 1, link_dev: link.device_id, link_kid: link.kid, link_root: link.root,
      });
      recordCheck("live_pair", "n2g_traffic", goOpen.accept && goOpen.out === `${rid}:${po.sc}:{}`, JSON.stringify(goOpen));
    } else {
      let code = "";
      try { seal.pairFinish(po.state, rc.out); } catch (e) { code = e instanceof seal.SealError ? e.code : "other"; }
      recordCheck("live_pair", "n2g_reject", code === "not_confirmed", code);
    }

    // 5b. Go initiator <-> Node responder
    const gps = await go.call({ id: `live_pair_g2n_ps:${approved}`, op: "live_pair_start", handle: `p_${approved}`, text: liveInv, name: liveDev, cmd: "go-agent" });
    recordCheck("live_pair", `g2n_ps:${approved}`, gps.accept, JSON.stringify(gps));
    const gpsData = JSON.parse(gps.out);
    const nra = seal.responderAccept(liveInv, liveDev, gpsData.m1, SC_BYTES);
    recordCheck("live_pair", `g2n_name:${approved}`, nra.name === "go-agent", nra.name);
    const gpo = await go.call({ id: `live_pair_g2n_po:${approved}`, op: "live_pair_offer", handle: `p_${approved}`, m2: nra.m2 });
    recordCheck("live_pair", `g2n_po:${approved}`, gpo.accept, JSON.stringify(gpo));
    const gpoData = JSON.parse(gpo.out);
    recordCheck("live_pair", `g2n_sc:${approved}`, gpoData.sc === SC_B64, gpoData.sc);
    recordCheck("live_pair", `g2n_vc:${approved}`, seal.responderVerifyConfirm(nra.state, gpoData.confirm) === true);
    const nrc = seal.responderReceipt(nra.state, approved);
    const gfin = await go.call({ id: `live_pair_g2n_fin:${approved}`, op: "live_pair_finish", handle: `p_${approved}`, receipt: nrc, link_paired_at: livePairedAt });
    if (approved) {
      recordCheck("live_pair", "g2n_fin", gfin.accept, JSON.stringify(gfin));
      const nLink = seal.decodeLink(Buffer.from(gfin.out, "utf8"));
      recordCheck("live_pair", "g2n_link_saved", seal.encodeLink(nLink) === gfin.out, gfin.out);
      const goSeal = await go.call({
        id: "live_pair_g2n_seal", op: "private_command_seal", name: "status", args_hex: Buffer.from("{}", "utf8").toString("hex"),
        has_link: true, link_v: 1, link_dev: nLink.device_id, link_kid: nLink.kid, link_root: nLink.root,
      });
      recordCheck("live_pair", "g2n_seal", goSeal.accept, JSON.stringify(goSeal));
      const [gRid, gBlob] = goSeal.out.split(":");
      const nOpen = seal.openRequest(nLink, "status", gBlob);
      recordCheck("live_pair", "g2n_traffic", nOpen.rid === gRid && nOpen.sc === SC_B64 && seal.canonicalJson(nOpen.args) === "{}", JSON.stringify(nOpen));
    } else {
      recordCheck("live_pair", "g2n_reject", !gfin.accept && gfin.error === "not_confirmed", JSON.stringify(gfin));
    }

    // 5c. Node initiator <-> C responder (approve and reject + post-pairing bidirectional traffic)
    const psC = seal.pairStart(liveInv, liveDev, "node-to-c");
    const cra = await cMod.call({ id: `live_pair_n2c_ra:${approved}`, op: "live_resp_accept", handle: `cn_${approved}`, text: liveInv, name: liveDev, m1: psC.m1, raw_hex: SC_BYTES.toString("hex") });
    recordCheck("live_pair", `n2c_ra:${approved}`, cra.accept, JSON.stringify(cra), true);
    const craData = JSON.parse(cra.out);
    recordCheck("live_pair", `n2c_name:${approved}`, craData.name === "node-to-c", craData.name, true);
    const poC = seal.pairOffer(psC.state, craData.m2);
    recordCheck("live_pair", `n2c_sc:${approved}`, poC.sc === SC_B64, poC.sc, true);
    const cvc = await cMod.call({ id: `live_pair_n2c_vc:${approved}`, op: "live_resp_confirm", handle: `cn_${approved}`, text: poC.confirm });
    recordCheck("live_pair", `n2c_vc:${approved}`, cvc.accept, JSON.stringify(cvc), true);
    const crc = await cMod.call({ id: `live_pair_n2c_rc:${approved}`, op: "live_resp_receipt", handle: `cn_${approved}`, flag: approved });
    recordCheck("live_pair", `n2c_rc:${approved}`, crc.accept, JSON.stringify(crc), true);
    if (approved) {
      const link = seal.pairFinish(poC.state, crc.out, { pairedAt: livePairedAt });
      const { blob, rid } = seal.seal(link, poC.sc, "show", { text: "hello board" });
      const cOpen = await cMod.call({
        id: "live_pair_n2c_req", op: "sealed_request", name: "show", blob,
        has_link: true, link_v: 1, link_dev: link.device_id, link_kid: link.kid, link_root: link.root,
      });
      recordCheck("live_pair", "n2c_req", cOpen.accept && cOpen.out === `${rid}:${poC.sc}:{"text":"hello board"}`, JSON.stringify(cOpen), true);
      const cRep = await cMod.call({
        id: "live_pair_n2c_rep", op: "seal_reply", kind: "result", name: "show", rid,
        raw_hex: Buffer.from('{"ok":true}', "utf8").toString("hex"),
        has_link: true, link_v: 1, link_dev: link.device_id, link_kid: link.kid, link_root: link.root,
      });
      recordCheck("live_pair", "n2c_rep", cRep.accept, JSON.stringify(cRep), true);
      const nOpenRep = seal.open(link, "show", cRep.out, rid);
      recordCheck("live_pair", "n2c_rep_open", nOpenRep.kind === "result" && nOpenRep.data.ok === true, JSON.stringify(nOpenRep), true);
    } else {
      let code = "";
      try { seal.pairFinish(poC.state, crc.out); } catch (e) { code = e instanceof seal.SealError ? e.code : "other"; }
      recordCheck("live_pair", "n2c_reject", code === "not_confirmed", code, true);
    }

    // 5d. Go initiator <-> C responder (approve and reject + post-pairing bidirectional traffic)
    const gpsC = await go.call({ id: `live_pair_g2c_ps:${approved}`, op: "live_pair_start", handle: `pc_${approved}`, text: liveInv, name: liveDev, cmd: "go-to-c" });
    recordCheck("live_pair", `g2c_ps:${approved}`, gpsC.accept, JSON.stringify(gpsC), true);
    const gpsCData = JSON.parse(gpsC.out);
    const cgRa = await cMod.call({ id: `live_pair_g2c_ra:${approved}`, op: "live_resp_accept", handle: `cg_${approved}`, text: liveInv, name: liveDev, m1: gpsCData.m1, raw_hex: SC_BYTES.toString("hex") });
    recordCheck("live_pair", `g2c_ra:${approved}`, cgRa.accept, JSON.stringify(cgRa), true);
    const cgRaData = JSON.parse(cgRa.out);
    recordCheck("live_pair", `g2c_name:${approved}`, cgRaData.name === "go-to-c", cgRaData.name, true);
    const gpoC = await go.call({ id: `live_pair_g2c_po:${approved}`, op: "live_pair_offer", handle: `pc_${approved}`, m2: cgRaData.m2 });
    recordCheck("live_pair", `g2c_po:${approved}`, gpoC.accept, JSON.stringify(gpoC), true);
    const gpoCData = JSON.parse(gpoC.out);
    const cgVc = await cMod.call({ id: `live_pair_g2c_vc:${approved}`, op: "live_resp_confirm", handle: `cg_${approved}`, text: gpoCData.confirm });
    recordCheck("live_pair", `g2c_vc:${approved}`, cgVc.accept, JSON.stringify(cgVc), true);
    const cgRc = await cMod.call({ id: `live_pair_g2c_rc:${approved}`, op: "live_resp_receipt", handle: `cg_${approved}`, flag: approved });
    recordCheck("live_pair", `g2c_rc:${approved}`, cgRc.accept, JSON.stringify(cgRc), true);
    const gfinC = await go.call({ id: `live_pair_g2c_fin:${approved}`, op: "live_pair_finish", handle: `pc_${approved}`, receipt: cgRc.out, link_paired_at: livePairedAt });
    if (approved) {
      recordCheck("live_pair", "g2c_fin", gfinC.accept, JSON.stringify(gfinC), true);
      const link = seal.decodeLink(Buffer.from(gfinC.out, "utf8"));
      const goSeal = await go.call({
        id: "live_pair_g2c_seal", op: "private_command_seal", name: "status", args_hex: Buffer.from("{}", "utf8").toString("hex"),
        has_link: true, link_v: 1, link_dev: link.device_id, link_kid: link.kid, link_root: link.root,
      });
      const [gRid, gBlob] = goSeal.out.split(":");
      const cOpen = await cMod.call({
        id: "live_pair_g2c_req", op: "sealed_request", name: "status", blob: gBlob,
        has_link: true, link_v: 1, link_dev: link.device_id, link_kid: link.kid, link_root: link.root,
      });
      recordCheck("live_pair", "g2c_req", cOpen.accept && cOpen.out === `${gRid}:${SC_B64}:{}`, JSON.stringify(cOpen), true);
      const cRep = await cMod.call({
        id: "live_pair_g2c_rep", op: "seal_reply", kind: "result", name: "status", rid: gRid,
        raw_hex: Buffer.from('{"ok":true}', "utf8").toString("hex"),
        has_link: true, link_v: 1, link_dev: link.device_id, link_kid: link.kid, link_root: link.root,
      });
      const goOpenRep = await go.call({
        id: "live_pair_g2c_rep_open", op: "open_reply", name: "status", rid: gRid, blob: cRep.out,
        has_link: true, link_v: 1, link_dev: link.device_id, link_kid: link.kid, link_root: link.root,
      });
      recordCheck("live_pair", "g2c_rep_open", goOpenRep.accept && goOpenRep.out === `result:${SC_B64}:{"ok":true}`, JSON.stringify(goOpenRep), true);
    } else {
      recordCheck("live_pair", "g2c_reject", !gfinC.accept && gfinC.error === "not_confirmed", JSON.stringify(gfinC), true);
    }
  }

  // 6. Live cross-language sc.get (both directions + timeout/skew/zero-ts boundaries!).
  {
    // 6a. Node scQuery -> Go DecodeSCQuery + SCAnswer -> Node scVerify
    const tQuery = Date.now();
    const nq = seal.scQuery(LINK, { now: tQuery });
    const wire = seal.canonicalJson(nq);
    const gDec = await go.call({ id: "live_sc_n2g_dec", op: "sc_query_decode", raw_hex: Buffer.from(wire, "utf8").toString("hex") });
    recordCheck("live_sc", "n2g_dec", gDec.accept && gDec.out === wire, JSON.stringify(gDec));
    const gAns = await go.call({ id: "live_sc_n2g_ans", op: "sc_answer", text: nq.q, raw_hex: SC_BYTES.toString("hex") });
    recordCheck("live_sc", "n2g_ans", gAns.accept, JSON.stringify(gAns));
    const repBytes = Buffer.from(gAns.out, "utf8");
    recordCheck("live_sc", "n2g_verify_now", seal.scVerify(LINK, nq, repBytes, { now: tQuery }) === SC_B64);
    recordCheck("live_sc", "n2g_verify_10s", seal.scVerify(LINK, nq, repBytes, { now: tQuery + 10_000 }) === SC_B64);
    for (const [tag, badNow] of [["exp", tQuery + 10_001], ["skew", tQuery - 1], ["zero", 0], ["neg", -1]]) {
      let code = "";
      try { seal.scVerify(LINK, nq, repBytes, { now: badNow }); } catch (e) { code = e instanceof seal.SealError ? e.code : "other"; }
      recordCheck("live_sc", `n2g_bad_${tag}`, code === "bad_seal", code);
    }

    // 6b. Go SCQuery -> Node decodeScQuery + scAnswer -> Go SCVerify
    const gq = await go.call({ id: "live_sc_g2n_q", op: "live_sc_query", handle: "q1" });
    recordCheck("live_sc", "g2n_q", gq.accept, JSON.stringify(gq));
    const { wire: gWire, at_ms: gAt } = JSON.parse(gq.out);
    const nDec = seal.decodeScQuery(Buffer.from(gWire, "utf8"));
    const nAns = seal.scAnswer(LINK, nDec.q, SC_BYTES);
    const nAnsHex = Buffer.from(seal.canonicalJson(nAns), "utf8").toString("hex");
    const gvNow = await go.call({ id: "live_sc_g2n_v_live", op: "live_sc_verify", handle: "q1", raw_hex: nAnsHex });
    recordCheck("live_sc", "g2n_verify_live", gvNow.accept && gvNow.out === SC_B64, JSON.stringify(gvNow));
    const gv10 = await go.call({ id: "live_sc_g2n_v_10s", op: "live_sc_verify", handle: "q1", raw_hex: nAnsHex, flag: true, t1: gAt + 10_000 });
    recordCheck("live_sc", "g2n_verify_10s", gv10.accept && gv10.out === SC_B64, JSON.stringify(gv10));
    for (const [tag, badNow] of [["exp", gAt + 10_001], ["skew", gAt - 1], ["zero", 0], ["neg", -1]]) {
      const gvBad = await go.call({ id: `live_sc_g2n_bad_${tag}`, op: "live_sc_verify", handle: "q1", raw_hex: nAnsHex, flag: true, t1: badNow });
      recordCheck("live_sc", `g2n_bad_${tag}`, !gvBad.accept && gvBad.error === "bad_seal", JSON.stringify(gvBad));
    }

    // 6c. Node scQuery -> C sc_query_decode + sc_answer -> Node scVerify
    const cDecN = await cMod.call({ id: "live_sc_n2c_dec", op: "sc_query_decode", raw_hex: Buffer.from(wire, "utf8").toString("hex") });
    recordCheck("live_sc", "n2c_dec", cDecN.accept && cDecN.out === wire, JSON.stringify(cDecN), true);
    const cAnsN = await cMod.call({ id: "live_sc_n2c_ans", op: "sc_answer", text: nq.q, raw_hex: SC_BYTES.toString("hex") });
    recordCheck("live_sc", "n2c_ans", cAnsN.accept, JSON.stringify(cAnsN), true);
    recordCheck("live_sc", "n2c_verify", seal.scVerify(LINK, nq, Buffer.from(cAnsN.out, "utf8"), { now: tQuery }) === SC_B64, cAnsN.out, true);

    // 6d. Go SCQuery -> C sc_query_decode + sc_answer -> Go SCVerify
    const cDecG = await cMod.call({ id: "live_sc_g2c_dec", op: "sc_query_decode", raw_hex: Buffer.from(gWire, "utf8").toString("hex") });
    recordCheck("live_sc", "g2c_dec", cDecG.accept && cDecG.out === gWire, JSON.stringify(cDecG), true);
    const cAnsG = await cMod.call({ id: "live_sc_g2c_ans", op: "sc_answer", text: nDec.q, raw_hex: SC_BYTES.toString("hex") });
    recordCheck("live_sc", "g2c_ans", cAnsG.accept, JSON.stringify(cAnsG), true);
    const gvC = await go.call({ id: "live_sc_g2c_v", op: "live_sc_verify", handle: "q1", raw_hex: Buffer.from(cAnsG.out, "utf8").toString("hex") });
    recordCheck("live_sc", "g2c_verify", gvC.accept && gvC.out === SC_B64, JSON.stringify(gvC), true);
  }

  // 7. Stateful ReplayWindow sequence (Node vs Go step by step).
  {
    const ridFor = (n) => {
      const b = Buffer.alloc(16);
      b.writeUInt32BE(n, 12);
      return seal.b64urlEncode(b);
    };
    const steps = [
      { id: "rw:bad_init", op: "replay_new", handle: "bad", sc: "short" },
      { id: "rw:init", op: "replay_new", handle: "w1", sc: SC_B64 },
      { id: "rw:r1_ok", op: "replay_check", handle: "w1", sc: SC_B64, rid: ridFor(1) },
      { id: "rw:r1_dup", op: "replay_check", handle: "w1", sc: SC_B64, rid: ridFor(1) },
      { id: "rw:unknown_sc", op: "replay_check", handle: "w1", sc: SC2_B64, rid: ridFor(2) },
      { id: "rw:bad_sc", op: "replay_check", handle: "w1", sc: "bad", rid: ridFor(2) },
      { id: "rw:bad_rid", op: "replay_check", handle: "w1", sc: SC_B64, rid: "bad" },
      { id: "rw:roll_bad", op: "replay_roll", handle: "w1", sc: "bad" },
      { id: "rw:roll_same", op: "replay_roll", handle: "w1", sc: SC_B64 },
      { id: "rw:r1_still_dup", op: "replay_check", handle: "w1", sc: SC_B64, rid: ridFor(1) },
      { id: "rw:roll_sc2", op: "replay_roll", handle: "w1", sc: SC2_B64 },
      { id: "rw:sc2_r2_ok", op: "replay_check", handle: "w1", sc: SC2_B64, rid: ridFor(2) },
      { id: "rw:sc2_r1_cross_dup", op: "replay_check", handle: "w1", sc: SC2_B64, rid: ridFor(1) },
      { id: "rw:prev_sc1_r3_ok", op: "replay_check", handle: "w1", sc: SC_B64, rid: ridFor(3) },
      { id: "rw:rollback_sc1", op: "replay_roll", handle: "w1", sc: SC_B64 },
      { id: "rw:roll_sc3", op: "replay_roll", handle: "w1", sc: SC3_B64 },
      { id: "rw:sc1_evicted", op: "replay_check", handle: "w1", sc: SC_B64, rid: ridFor(4) },
      { id: "rw:sc2_prev_r5_ok", op: "replay_check", handle: "w1", sc: SC2_B64, rid: ridFor(5) },
      { id: "rw:sc3_r1_evicted_ok", op: "replay_check", handle: "w1", sc: SC3_B64, rid: ridFor(1) },
    ];
    for (let i = 2; i <= seal.REPLAY_SET_MAX + 1; i++) {
      steps.push({ id: `rw:fill_${i}`, op: "replay_check", handle: "w1", sc: SC3_B64, rid: ridFor(100 + i) });
    }
    const wins = new Map();
    const nodeRes = steps.map((s) => {
      const r = { id: s.id, accept: false, error: "", out: "" };
      try {
        if (s.op === "replay_new") { wins.set(s.handle, seal.createReplayWindow(s.sc)); r.accept = true; }
        else if (s.op === "replay_roll") { wins.get(s.handle).roll(s.sc); r.accept = true; }
        else if (s.op === "replay_check") { wins.get(s.handle).checkAndReserve(s.sc, s.rid); r.accept = true; }
      } catch (e) { r.error = e instanceof seal.SealError ? e.code : "bad_seal"; }
      return r;
    });
    const [goRes, cRes] = await Promise.all([go.callBatch(steps), cMod.callBatch(steps)]);
    for (let i = 0; i < steps.length; i++) {
      recordComparison("replay_window", steps[i].id, JSON.stringify(steps[i]), nodeRes[i], goRes[i], "go");
      recordComparison("replay_window", steps[i].id, JSON.stringify(steps[i]), nodeRes[i], cRes[i], "c");
    }
  }

  // 8. Stateful SeqTracker sequence (Node vs Go step by step).
  {
    const steps = [
      { id: "seq:new", op: "seq_new", handle: "s1" },
      { id: "seq:hi_init", op: "seq_highest", handle: "s1", sc: SC_B64 },
      { id: "seq:zero", op: "seq_accept", handle: "s1", sc: SC_B64, num: 0 },
      { id: "seq:neg", op: "seq_accept", handle: "s1", sc: SC_B64, num: -1 },
      { id: "seq:bad_sc", op: "seq_accept", handle: "s1", sc: "bad", num: 1 },
      { id: "seq:acc_1", op: "seq_accept", handle: "s1", sc: SC_B64, num: 1 },
      { id: "seq:hi_1", op: "seq_highest", handle: "s1", sc: SC_B64 },
      { id: "seq:dup_1", op: "seq_accept", handle: "s1", sc: SC_B64, num: 1 },
      { id: "seq:acc_5", op: "seq_accept", handle: "s1", sc: SC_B64, num: 5 },
      { id: "seq:back_4", op: "seq_accept", handle: "s1", sc: SC_B64, num: 4 },
      { id: "seq:sc2_1", op: "seq_accept", handle: "s1", sc: SC2_B64, num: 1 },
      { id: "seq:hi_sc2", op: "seq_highest", handle: "s1", sc: SC2_B64 },
      { id: "seq:hi_sc1", op: "seq_highest", handle: "s1", sc: SC_B64 },
      { id: "seq:hi_short", op: "seq_highest", handle: "s1", sc: "short" },
      { id: "seq:max_safe", op: "seq_accept", handle: "s1", sc: SC_B64, num: seal.MAX_SAFE_JSON_INT },
      { id: "seq:over_safe", op: "seq_accept", handle: "s1", sc: SC2_B64, num: seal.MAX_SAFE_JSON_INT + 1 },
    ];
    for (let i = 3; i <= 20; i++) {
      const b = Buffer.alloc(16, i);
      const scI = seal.b64urlEncode(b);
      steps.push({ id: `seq:sess_${i}`, op: "seq_accept", handle: "s1", sc: scI, num: 1 });
    }
    const trackers = new Map();
    const nodeRes = steps.map((s) => {
      const r = { id: s.id, accept: false, error: "", out: "" };
      try {
        if (s.op === "seq_new") { trackers.set(s.handle, seal.createSeqTracker()); r.accept = true; }
        else if (s.op === "seq_accept") { trackers.get(s.handle).accept(s.sc, s.num); r.accept = true; }
        else if (s.op === "seq_highest") { r.out = String(trackers.get(s.handle).highest(s.sc)); r.accept = true; }
      } catch (e) { r.error = e instanceof seal.SealError ? e.code : "bad_seal"; }
      return r;
    });
    const goRes = await go.callBatch(steps);
    for (let i = 0; i < steps.length; i++) {
      recordComparison("seq_tracker", steps[i].id, JSON.stringify(steps[i]), nodeRes[i], goRes[i], "go");
    }
  }

  // 9. Stateful Subscription sequence (repeated events, out-of-order, invalid kinds, end, events after end, tampered after end).
  {
    const ev1 = seal.sealReply(LINK, SC_B64, "event", "ring", RID_B64, { delta: 1, seq: 1 }).blob;
    const ev3 = seal.sealReply(LINK, SC_B64, "event", "ring", RID_B64, { delta: 2, seq: 3 }).blob;
    const ev2 = seal.sealReply(LINK, SC_B64, "event", "ring", RID_B64, { delta: 1, seq: 2 }).blob;
    const badKind = seal.sealReply(LINK, SC_B64, "result", "ring", RID_B64, { ok: true }).blob;
    const badEnd = seal.sealReply(LINK, SC_B64, "final", "end", RID_B64, { state: "installed", seq: 4 }).blob;
    const goodEnd = seal.sealReply(LINK, SC_B64, "final", "end", RID_B64, { state: "done", seq: 4 }).blob;
    const ev5 = seal.sealReply(LINK, SC_B64, "event", "ring", RID_B64, { delta: 1, seq: 5 }).blob;
    const tampered = goodEnd.slice(0, -2) + (goodEnd.endsWith("AA") ? "BB" : "AA");

    const steps = [
      { id: "subseq:bad_rid", op: "sub_new", handle: "bad", rid: "short" },
      { id: "subseq:new", op: "sub_new", handle: "sub1", rid: RID_B64 },
      { id: "subseq:ended_0", op: "sub_ended", handle: "sub1" },
      { id: "subseq:ev1", op: "sub_accept", handle: "sub1", event_name: "ring", blob: ev1 },
      { id: "subseq:ev1_dup", op: "sub_accept", handle: "sub1", event_name: "ring", blob: ev1 },
      { id: "subseq:ev3", op: "sub_accept", handle: "sub1", event_name: "ring", blob: ev3 },
      { id: "subseq:ev2_ooo", op: "sub_accept", handle: "sub1", event_name: "ring", blob: ev2 },
      { id: "subseq:bad_kind", op: "sub_accept", handle: "sub1", event_name: "ring", blob: badKind },
      { id: "subseq:bad_end", op: "sub_accept", handle: "sub1", event_name: "end", blob: badEnd },
      { id: "subseq:good_end", op: "sub_accept", handle: "sub1", event_name: "end", blob: goodEnd },
      { id: "subseq:ended_1", op: "sub_ended", handle: "sub1" },
      { id: "subseq:ev5_after_end", op: "sub_accept", handle: "sub1", event_name: "ring", blob: ev5 },
      { id: "subseq:end_after_end", op: "sub_accept", handle: "sub1", event_name: "end", blob: goodEnd },
      { id: "subseq:tampered_after_end", op: "sub_accept", handle: "sub1", event_name: "end", blob: tampered },
    ];
    const subMap = new Map();
    const nodeRes = steps.map((s) => {
      const r = { id: s.id, accept: false, error: "", out: "" };
      try {
        if (s.op === "sub_new") { subMap.set(s.handle, seal.createSubscription(LINK, s.rid)); r.accept = true; }
        else if (s.op === "sub_ended") { r.accept = true; r.out = String(subMap.get(s.handle).ended); }
        else if (s.op === "sub_accept") {
          const sub = subMap.get(s.handle);
          const out = sub.acceptEvent(s.event_name, s.blob);
          r.accept = true;
          r.out = seal.canonicalJson({ accepted: out.accepted, duplicate: out.duplicate, ended: out.ended, sub_ended: sub.ended, data: out.data });
        }
      } catch (e) { r.error = e instanceof seal.SealError ? e.code : "bad_seal"; }
      return r;
    });
    const goRes = await go.callBatch(steps);
    for (let i = 0; i < steps.length; i++) recordComparison("subscription_seq", steps[i].id, JSON.stringify(steps[i]), nodeRes[i], goRes[i]);
  }

  // 10. Stateful PendingRequest sequences (send, stale, zero-ts, reseal, repeated replies, tampered after done, ask options).
  {
    const runPendingStep = async (label, nodeFn, goReq, verifyBlobCmd = null) => {
      const nr = { id: label, accept: false, error: "", out: "" };
      try {
        const val = nodeFn();
        nr.accept = true;
        nr.out = val ?? "";
      } catch (e) { nr.error = e instanceof seal.SealError ? e.code : "bad_seal"; }
      const gr = await go.call({ ...goReq, id: label });
      if (verifyBlobCmd && nr.accept && gr.accept) {
        // Cross-open blobs when both accepted!
        const nOpen = seal.openRequest(LINK, verifyBlobCmd, gr.out);
        const gOpen = await go.call({ id: `${label}:go_open`, op: "sealed_request", name: verifyBlobCmd, blob: nr.out });
        recordCheck("pending_seq", label, gOpen.accept && !!nOpen.rid, JSON.stringify({ gOpen, nOpen }));
      } else {
        recordComparison("pending_seq", label, JSON.stringify(goReq), nr, gr);
      }
      return { nr, gr };
    };

    // Invalid init
    await runPendingStep("pseq:bad_cmd",
      () => { seal.createPendingRequest(LINK, SC_B64, T0, "sc.get", {}); },
      { op: "pending_new", handle: "bad1", name: "sc.get", args_hex: Buffer.from("{}", "utf8").toString("hex"), sc: SC_B64, t1: T0 });
    await runPendingStep("pseq:bad_sc",
      () => { seal.createPendingRequest(LINK, "short", T0, "status", {}); },
      { op: "pending_new", handle: "bad2", name: "status", args_hex: Buffer.from("{}", "utf8").toString("hex"), sc: "short", t1: T0 });

    // Read command: fresh send, stale send, reseal after send, reply, repeated reply, tampered after done, send/reseal after done.
    const rdNode = seal.createPendingRequest(LINK, SC_B64, T0, "status", {});
    const rdGoInit = await go.call({ id: "pseq:rd_new", op: "pending_new", handle: "rd", name: "status", args_hex: Buffer.from("{}", "utf8").toString("hex"), sc: SC_B64, t1: T0 });
    recordCheck("pending_seq", "rd_new", rdGoInit.accept, JSON.stringify(rdGoInit));
    await runPendingStep("pseq:rd_send_fresh", () => rdNode.blobForSend(T0 + 1000), { op: "pending_send", handle: "rd", t1: T0 + 1000 }, "status");
    await runPendingStep("pseq:rd_send_stale", () => rdNode.blobForSend(T0 + seal.SC_FRESH_MS), { op: "pending_send", handle: "rd", t1: T0 + seal.SC_FRESH_MS });
    await runPendingStep("pseq:rd_reseal_bad_sc", () => { rdNode.resealRead("bad", T0 + 2000); }, { op: "pending_reseal", handle: "rd", sc: "bad", t1: T0 + 2000 });
    const rdResealN = rdNode.resealRead(SC2_B64, T0 + 2000);
    const rdResealG = await go.call({ id: "pseq:rd_reseal_ok", op: "pending_reseal", handle: "rd", sc: SC2_B64, t1: T0 + 2000 });
    recordCheck("pending_seq", "rd_reseal_ok", rdResealG.accept && rdResealN.rid.length === 22, JSON.stringify(rdResealG));
    const [rdGoRid] = rdResealG.out.split(":");
    await runPendingStep("pseq:rd_send_after_reseal", () => rdNode.blobForSend(T0 + 3000), { op: "pending_send", handle: "rd", t1: T0 + 3000 }, "status");
    const rdRepNode = seal.sealReply(LINK, SC2_B64, "result", "status", rdNode.rid, { ok: true }).blob;
    const rdRepGo = seal.sealReply(LINK, SC2_B64, "result", "status", rdGoRid, { ok: true }).blob;
    const fmtRep = (req, out) => seal.canonicalJson({ accepted: out.accepted, duplicate: out.duplicate, terminal: out.terminal, done: req.done, data: out.data });
    await runPendingStep("pseq:rd_reply_ok", () => fmtRep(rdNode, rdNode.acceptReply("status", rdRepNode)), { op: "pending_reply", handle: "rd", reply_name: "status", blob: rdRepGo });
    await runPendingStep("pseq:rd_reply_dup", () => fmtRep(rdNode, rdNode.acceptReply("status", rdRepNode)), { op: "pending_reply", handle: "rd", reply_name: "status", blob: rdRepGo });
    const rdBadNode = rdRepNode.slice(0, -2) + (rdRepNode.endsWith("AA") ? "BB" : "AA");
    const rdBadGo = rdRepGo.slice(0, -2) + (rdRepGo.endsWith("AA") ? "BB" : "AA");
    await runPendingStep("pseq:rd_reply_tampered_done", () => fmtRep(rdNode, rdNode.acceptReply("status", rdBadNode)), { op: "pending_reply", handle: "rd", reply_name: "status", blob: rdBadGo });
    await runPendingStep("pseq:rd_send_done", () => rdNode.blobForSend(T0 + 3000), { op: "pending_send", handle: "rd", t1: T0 + 3000 });
    await runPendingStep("pseq:rd_reseal_done", () => { rdNode.resealRead(SC3_B64, T0 + 4000); }, { op: "pending_reseal", handle: "rd", sc: SC3_B64, t1: T0 + 4000 });

    // Zero-timestamp PendingRequest (Finding 3 regression on PendingRequest).
    const zNode = seal.createPendingRequest(LINK, SC_B64, 0, "status", {});
    await go.call({ id: "pseq:z_new", op: "pending_new", handle: "z", name: "status", args_hex: Buffer.from("{}", "utf8").toString("hex"), sc: SC_B64, t1: 0 });
    await runPendingStep("pseq:z_send", () => zNode.blobForSend(1000), { op: "pending_send", handle: "z", t1: 1000 });

    // Mutation command: stale before send -> stale_session; reseal before send -> ok; send -> ok; stale/reseal after send -> outcome_unknown.
    const mutNode = seal.createPendingRequest(LINK, SC_B64, T0, "show", { text: "hi" });
    await go.call({ id: "pseq:mut_new", op: "pending_new", handle: "mut", name: "show", args_hex: Buffer.from('{"text":"hi"}', "utf8").toString("hex"), sc: SC_B64, t1: T0 });
    await runPendingStep("pseq:mut_stale_unsent", () => mutNode.blobForSend(T0 + seal.SC_FRESH_MS), { op: "pending_send", handle: "mut", t1: T0 + seal.SC_FRESH_MS });
    mutNode.resealRead(SC2_B64, T0 + 1000);
    const mutResealG = await go.call({ id: "pseq:mut_reseal_unsent", op: "pending_reseal", handle: "mut", sc: SC2_B64, t1: T0 + 1000 });
    recordCheck("pending_seq", "mut_reseal_unsent", mutResealG.accept, JSON.stringify(mutResealG));
    await runPendingStep("pseq:mut_send_ok", () => mutNode.blobForSend(T0 + 2000), { op: "pending_send", handle: "mut", t1: T0 + 2000 }, "show");
    await runPendingStep("pseq:mut_stale_sent", () => mutNode.blobForSend(T0 + 1000 + seal.SC_FRESH_MS), { op: "pending_send", handle: "mut", t1: T0 + 1000 + seal.SC_FRESH_MS });
    await runPendingStep("pseq:mut_reseal_sent", () => { mutNode.resealRead(SC3_B64, T0 + 3000); }, { op: "pending_reseal", handle: "mut", sc: SC3_B64, t1: T0 + 3000 });

    // Multi-step ask command: ack, wrong label, oob index, valid answer, repeated ack/answer.
    const askNode = seal.createPendingRequest(LINK, SC_B64, T0, "ask", { options: ["yes", "no"] });
    const askGoInit = await go.call({ id: "pseq:ask_new", op: "pending_new", handle: "ask", name: "ask", args_hex: Buffer.from('{"options":["yes","no"]}', "utf8").toString("hex"), sc: SC_B64, t1: T0 });
    const [askGoRid] = askGoInit.out.split(":");
    for (const [tag, kind, rname, data] of [
      ["ack", "ack", "ask", { id: "a1" }],
      ["wrong_label", "final", "answer", { index: 0, label: "no" }],
      ["oob_idx", "final", "answer", { index: 2 }],
      ["good_ans", "final", "answer", { index: 0, label: "yes" }],
      ["dup_ans", "final", "answer", { index: 0, label: "yes" }],
      ["dup_ack", "ack", "ask", { id: "a1" }],
    ]) {
      const nb = seal.sealReply(LINK, SC_B64, kind, rname, askNode.rid, data).blob;
      const gb = seal.sealReply(LINK, SC_B64, kind, rname, askGoRid, data).blob;
      await runPendingStep(`pseq:ask_${tag}`, () => fmtRep(askNode, askNode.acceptReply(rname, nb)), { op: "pending_reply", handle: "ask", reply_name: rname, blob: gb });
    }
  }

  // 11. Mutated board_reply fuzz suite (680 cases against REAL untouched PendingRequests in both Node and Go!).
  {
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
    const replySeeds = [
      { cmd: "status", kind: seal.KIND_RESULT, replyName: "status", data: { ok: true, result: { fw: "1.0" } }, n: 120 },
      { cmd: "status", kind: seal.KIND_RESULT, replyName: "status", data: { ok: false, error: "busy" }, n: 80 },
      { cmd: "ask", kind: seal.KIND_FINAL, replyName: "answer", data: { index: 0, label: "yes" }, n: 140 },
      { cmd: "ask", kind: seal.KIND_FINAL, replyName: "answer", data: { index: null, reason: "timeout" }, n: 100 },
      { cmd: "ask", kind: seal.KIND_ACK, replyName: "ask", data: { id: "a1" }, n: 60 },
      { cmd: "pkg.install", kind: seal.KIND_FINAL, replyName: "end", data: { state: "installed", version: "1.0.0" }, n: 100 },
      { cmd: "show", kind: seal.KIND_RESULT, replyName: "show", data: { ok: true }, n: 80 },
    ];
    const items = [];
    for (const rs of replySeeds) {
      for (const [tag, buf] of mutateJsonObject(rs.data, rs.n, `reply:${rs.cmd}:${rs.replyName}`)) {
        items.push({ id: tag, cmd: rs.cmd, kind: rs.kind, replyName: rs.replyName, buf });
      }
    }
    // Create real untouched PendingRequests in Node and Go in one batch.
    const nodeReqs = items.map((it) => seal.createPendingRequest(LINK, SC_B64, T0, it.cmd, argsByCmd[it.cmd]));
    const goCreateReqs = items.map((it, idx) => ({
      id: `br_new:${idx}`, op: "pending_new", handle: `br_${idx}`,
      name: it.cmd, args_hex: Buffer.from(JSON.stringify(argsByCmd[it.cmd]), "utf8").toString("hex"),
      sc: SC_B64, t1: T0,
    }));
    const goCreated = await go.callBatch(goCreateReqs);
    const goReplyReqs = [];
    const nodeReplyRes = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const nReq = nodeReqs[i];
      const [gRid] = goCreated[i].out.split(":");
      const nBlob = sealRawTraffic(seal.DIR_D2A, it.kind, it.replyName, seal.b64urlDecode(nReq.rid), it.buf);
      const gBlob = sealRawTraffic(seal.DIR_D2A, it.kind, it.replyName, seal.b64urlDecode(gRid), it.buf);
      const nr = { id: it.id, accept: false, error: "", out: "" };
      try {
        const out = nReq.acceptReply(it.replyName, nBlob);
        nr.accept = true;
        nr.out = seal.canonicalJson({ accepted: out.accepted, duplicate: out.duplicate, terminal: out.terminal, done: nReq.done, data: out.data });
      } catch (e) { nr.error = e instanceof seal.SealError ? e.code : "bad_seal"; }
      nodeReplyRes.push(nr);
      goReplyReqs.push({ id: it.id, op: "pending_reply", handle: `br_${i}`, reply_name: it.replyName, blob: gBlob });
    }
    const goReplyRes = await go.callBatch(goReplyReqs);
    for (let i = 0; i < items.length; i++) {
      recordComparison("board_reply", items[i].id, `${items[i].cmd}/${items[i].replyName}`, nodeReplyRes[i], goReplyRes[i]);
    }
  }
} finally {
  await Promise.all([go.close(), cMod.close()]);
}

if (mismatches > 0) {
  console.error(`e2e-diff-test: FAILED (${mismatches} mismatches out of ${total} comparisons)`);
  process.exit(1);
}
const summary = Object.entries(byOp).map(([k, v]) => `${k}=${v}`).join(" ");
console.log(`e2e-diff-test: ok (${total} comparisons [${cTotal} involving C], ${accepted} accepted, ${rejected} rejected, 0 mismatches; seed=0x${SEED.toString(16)}; ${summary})`);
