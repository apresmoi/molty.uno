// Private Molty agent client built on ./seal.mjs.
// Implements Phase 2: private pairing (NNpsk0 + confirm + receipt), sc.get, sealed show, sealed ask.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  SealError,
  createPendingRequest,
  decodeLink,
  encodeLink,
  pairFinish,
  pairOffer,
  pairStart,
  parseCues,
  scIsFresh,
  scQuery,
  scVerify,
} from "./seal.mjs";

export const DEFAULT_RELAY = "https://relay.molty.uno";
const DEFAULT_PAIR_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_WAIT_S = 8;

export class ClientError extends Error {
  constructor(code, message, opts = {}) {
    super(message || code);
    this.name = "ClientError";
    this.code = code;
    if (opts && opts.relayError !== undefined) this.relayError = opts.relayError;
    if (opts && opts.status !== undefined) this.status = opts.status;
  }
}

const LEGACY_CODE_RE = /^[A-Z2-9]{8}$/;

export function isValidLegacyCode(code) {
  return typeof code === "string" && LEGACY_CODE_RE.test(code);
}

export function configDir(env = process.env) {
  return env.MOLTY_CONFIG_DIR || join(homedir(), ".config", "molty");
}

export function linksDir(env = process.env) {
  return join(configDir(env), "links");
}

function atomicWrite0600(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }
  const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Ignore on non-POSIX.
  }
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

export function linkFilePath(deviceId, kid, env = process.env) {
  return join(linksDir(env), `${deviceId}-${kid}.json`);
}

export function tokenFilePath(deviceId, kid, env = process.env) {
  return join(linksDir(env), `${deviceId}-${kid}.token`);
}

export function stateFilePath(deviceId, kid, env = process.env) {
  return join(linksDir(env), `${deviceId}-${kid}.state.json`);
}

export function savePrivateLink(link, agentToken, initialSc = null, opts = {}) {
  const env = opts.env || process.env;
  const canonical = encodeLink(link);
  const parsed = decodeLink(Buffer.from(canonical, "utf8"));
  if (typeof agentToken !== "string" || !agentToken.trim()) {
    throw new ClientError("invalid_args", "missing agent_token");
  }
  atomicWrite0600(linkFilePath(parsed.device_id, parsed.kid, env), canonical + "\n");
  atomicWrite0600(tokenFilePath(parsed.device_id, parsed.kid, env), agentToken.trim() + "\n");
  if (initialSc && typeof initialSc.sc === "string") {
    saveLinkState(parsed.device_id, parsed.kid, {
      sc: initialSc.sc,
      sc_verified_at_ms: initialSc.verifiedAt ?? Date.now(),
    }, { env });
  }
  return parsed;
}

export function saveLinkState(deviceId, kid, state, opts = {}) {
  const env = opts.env || process.env;
  const payload = JSON.stringify({
    sc: typeof state.sc === "string" ? state.sc : null,
    sc_verified_at_ms: typeof state.sc_verified_at_ms === "number" ? state.sc_verified_at_ms : 0,
  });
  atomicWrite0600(stateFilePath(deviceId, kid, env), payload + "\n");
}

export function loadLinkState(deviceId, kid, opts = {}) {
  const env = opts.env || process.env;
  const p = stateFilePath(deviceId, kid, env);
  if (!existsSync(p)) return { sc: null, sc_verified_at_ms: 0 };
  try {
    const raw = JSON.parse(readFileSync(p, "utf8"));
    return {
      sc: typeof raw.sc === "string" ? raw.sc : null,
      sc_verified_at_ms: typeof raw.sc_verified_at_ms === "number" ? raw.sc_verified_at_ms : 0,
    };
  } catch {
    return { sc: null, sc_verified_at_ms: 0 };
  }
}

export function listPrivateLinks(opts = {}) {
  const env = opts.env || process.env;
  const dir = linksDir(env);
  if (!existsSync(dir)) return [];
  const entries = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json") || name.endsWith(".state.json") || name.startsWith(".")) continue;
    const p = join(dir, name);
    try {
      const link = decodeLink(readFileSync(p));
      const tokPath = tokenFilePath(link.device_id, link.kid, env);
      const token = existsSync(tokPath) ? readFileSync(tokPath, "utf8").trim() : "";
      if (token) entries.push({ link, token, path: p });
    } catch {
      // Skip malformed files.
    }
  }
  entries.sort((a, b) => String(b.link.paired_at).localeCompare(String(a.link.paired_at)));
  return entries;
}

function splitLinkStem(stem) {
  const i = stem.lastIndexOf("-");
  if (i <= 0 || i + 1 >= stem.length) return { deviceId: "", kid: "" };
  return { deviceId: stem.slice(0, i), kid: stem.slice(i + 1) };
}

function trimRelaySlash(relay) {
  return typeof relay === "string" ? relay.trim().replace(/\/+$/, "") : "";
}

function readLegacyLink(env = process.env) {
  const p = join(configDir(env), "link.json");
  if (!existsSync(p)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(p, "utf8"));
  } catch (err) {
    throw new ClientError("invalid_link", `read relay link: ${err?.message || err}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ClientError("invalid_link", "read relay link: expected JSON object");
  }
  return {
    relay: typeof parsed.relay === "string" ? parsed.relay : "",
    device: typeof parsed.device_id === "string" ? parsed.device_id : "",
    token: typeof parsed.agent_token === "string" ? parsed.agent_token : "",
  };
}

function scanPrivateMaterial(dir) {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  const byStem = new Map();
  const getRec = (stem) => {
    let rec = byStem.get(stem);
    if (!rec) {
      const { deviceId, kid } = splitLinkStem(stem);
      rec = {
        stem,
        stemDevice: deviceId,
        stemKid: kid,
        hasKeyFile: false,
        keyFile: "",
        keyPath: "",
        link: null,
        keyErr: null,
        hasTokenFile: false,
        tokenFile: "",
        token: "",
        tokenErr: null,
        hasStateFile: false,
        stateFile: "",
      };
      byStem.set(stem, rec);
    }
    return rec;
  };
  for (const ent of entries) {
    const name = ent.name;
    if (ent.isDirectory() || name.startsWith(".")) continue;
    if (name.endsWith(".state.json")) {
      const rec = getRec(name.slice(0, -".state.json".length));
      rec.hasStateFile = true;
      rec.stateFile = name;
    } else if (name.endsWith(".json")) {
      const rec = getRec(name.slice(0, -".json".length));
      rec.hasKeyFile = true;
      rec.keyFile = name;
      rec.keyPath = join(dir, name);
    } else if (name.endsWith(".token")) {
      const rec = getRec(name.slice(0, -".token".length));
      rec.hasTokenFile = true;
      rec.tokenFile = name;
    }
  }
  const stems = Array.from(byStem.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const records = [];
  for (const stem of stems) {
    const rec = byStem.get(stem);
    if (rec.hasKeyFile) {
      try {
        const link = decodeLink(readFileSync(rec.keyPath));
        rec.link = link;
        if (`${link.device_id}-${link.kid}` !== stem) {
          rec.keyErr = new Error(`private link ${link.device_id}-${link.kid} does not match filename stem ${stem}`);
        }
      } catch (err) {
        rec.keyErr = err;
      }
    }
    if (rec.hasTokenFile) {
      try {
        rec.token = readFileSync(join(dir, rec.tokenFile), "utf8").trim();
      } catch (err) {
        rec.tokenErr = err;
      }
    }
    records.push(rec);
  }
  return records;
}

function isRecordComplete(rec) {
  return Boolean(
    rec.hasKeyFile &&
      !rec.keyErr &&
      rec.link &&
      rec.hasTokenFile &&
      !rec.tokenErr &&
      rec.token,
  );
}

function recordMatchesDevice(rec, device) {
  if (!device) return false;
  if (rec.link && rec.link.device_id === device) return true;
  return Boolean(rec.stemDevice && rec.stemDevice === device);
}

function recordMatchesKid(rec, kid) {
  if (!kid) return false;
  if (rec.link && rec.link.kid === kid) return true;
  return Boolean(rec.stemKid && rec.stemKid === kid);
}

function recordMatchesToken(rec, token) {
  if (!token || !rec.hasTokenFile) return false;
  if (rec.tokenErr) return true;
  return Boolean(rec.token && rec.token === token);
}

function isRecordRelated(rec, device, token, kid) {
  return (
    recordMatchesDevice(rec, device) ||
    recordMatchesToken(rec, token) ||
    recordMatchesKid(rec, kid)
  );
}

function recordIncompleteError(rec) {
  if (rec.keyErr) {
    return new ClientError("invalid_link", `corrupt private link ${rec.keyFile}: ${rec.keyErr?.message || rec.keyErr}`);
  }
  if (!rec.hasKeyFile) {
    const sidecar = rec.tokenFile || rec.stateFile;
    return new ClientError(
      "incomplete_link",
      `incomplete private link ${sidecar}: missing sibling key file ${rec.stem}.json; refusing unsealed fallback`,
    );
  }
  if (rec.tokenErr) {
    return new ClientError(
      "auth_missing",
      `read private link token ${rec.tokenFile}: ${rec.tokenErr?.message || rec.tokenErr}; refusing unsealed fallback`,
    );
  }
  return new ClientError(
    "auth_missing",
    `private link ${rec.stem} is missing its agent token; refusing unsealed fallback`,
  );
}

function sortCompleteRecords(recs) {
  return recs.sort((a, b) => {
    const pa = String(a.link.paired_at);
    const pb = String(b.link.paired_at);
    if (pa !== pb) return pb < pa ? -1 : 1;
    return a.stem < b.stem ? -1 : a.stem > b.stem ? 1 : 0;
  });
}

export function resolveTarget(opts = {}) {
  const env = opts.env || process.env;
  const legacyLink = readLegacyLink(env);
  const records = scanPrivateMaterial(linksDir(env));
  const complete = sortCompleteRecords(records.filter(isRecordComplete));

  // Step 1: Compute effective target (relay, device, token, explicit kid) ONCE.
  const explicitRelay = opts.relay || env.MOLTY_RELAY || "";
  const explicitDevice = opts.deviceId || opts.device || env.MOLTY_DEVICE || "";
  const explicitToken = opts.token || env.MOLTY_TOKEN || "";
  const explicitKid = opts.kid || env.MOLTY_KID || "";

  let relay = explicitRelay;
  let device = explicitDevice;
  let token = explicitToken;
  const kid = explicitKid;

  const defaultPrivate = complete.find((r) => {
    if (explicitDevice && r.link.device_id !== explicitDevice) return false;
    if (explicitToken && r.token !== explicitToken) return false;
    if (explicitKid && r.link.kid !== explicitKid) return false;
    return true;
  });

  if (defaultPrivate) {
    if (!relay) relay = defaultPrivate.link.relay;
    if (!device) device = defaultPrivate.link.device_id;
    if (!token) token = defaultPrivate.token;
  } else if (!explicitKid) {
    if (legacyLink) {
      if (!relay) relay = legacyLink.relay;
      if (!device) device = legacyLink.device;
      if (!token) token = legacyLink.token;
    } else if (!device && complete.length > 0) {
      if (!relay) relay = complete[0].link.relay;
      device = complete[0].link.device_id;
    }
  }

  // Step 2: Check whether any private material relates to the effective target.
  if (!device && !token && !kid) {
    if (records.length > 0) {
      throw recordIncompleteError(records[0]);
    }
    return { relay, device: "", token: "", kid: "", privateLink: null, privateLinkPath: "" };
  }

  const related = records.filter((r) => isRecordRelated(r, device, token, kid));
  if (related.length === 0) {
    if (kid) {
      throw new ClientError("not_paired", `no private link found for kid ${kid}`);
    }
    return { relay, device, token, kid: "", privateLink: null, privateLinkPath: "" };
  }

  for (const r of related) {
    if (!isRecordComplete(r) && (!kid || recordMatchesKid(r, kid) || recordMatchesToken(r, token))) {
      throw recordIncompleteError(r);
    }
  }

  for (const r of related) {
    if (!isRecordComplete(r) || !token || r.token !== token) continue;
    if (device && r.link.device_id !== device) {
      throw new ClientError(
        "device_mismatch",
        `token belongs to private link ${r.link.device_id}-${r.link.kid}, not device ${device}; refusing unsealed fallback`,
      );
    }
    if (kid && r.link.kid !== kid) {
      throw new ClientError(
        "kid_mismatch",
        `token belongs to private link ${r.link.device_id}-${r.link.kid}, not kid ${kid}; refusing unsealed fallback`,
      );
    }
  }

  for (const r of related) {
    if (!isRecordComplete(r) || !kid || r.link.kid !== kid) continue;
    if (device && r.link.device_id !== device) {
      throw new ClientError(
        "device_mismatch",
        `kid ${kid} belongs to private link for device ${r.link.device_id}, not ${device}; refusing unsealed fallback`,
      );
    }
    if (token && r.token !== token) {
      throw new ClientError(
        "auth_mismatch",
        `token does not match saved private link ${r.link.device_id}-${r.link.kid}; refusing unsealed fallback`,
      );
    }
  }

  const matches = sortCompleteRecords(
    related.filter((r) => {
      if (!isRecordComplete(r)) return false;
      if (device && r.link.device_id !== device) return false;
      if (kid && r.link.kid !== kid) return false;
      if (token && r.token !== token) return false;
      return true;
    }),
  );

  if (matches.length === 0) {
    if (kid) {
      throw new ClientError("not_paired", `no private link found for kid ${kid}`);
    }
    throw new ClientError(
      "auth_mismatch",
      `token does not match saved private link for device ${device}; refusing unsealed fallback`,
    );
  }

  const chosen = matches[0];
  if (relay && trimRelaySlash(relay) !== trimRelaySlash(chosen.link.relay)) {
    throw new ClientError(
      "relay_mismatch",
      `relay ${relay} does not match saved private link relay ${chosen.link.relay}; refusing unsealed fallback`,
    );
  }

  return {
    relay: chosen.link.relay,
    device: chosen.link.device_id,
    token: chosen.token,
    kid: chosen.link.kid,
    privateLink: chosen.link,
    privateLinkPath: chosen.keyPath,
  };
}

export function resolvePrivateLink(opts = {}) {
  const target = resolveTarget(opts);
  if (!target.privateLink) return null;
  return { link: target.privateLink, token: target.token, path: target.privateLinkPath };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeRelay(relay) {
  const raw = (relay || DEFAULT_RELAY).trim().replace(/\/+$/, "");
  const u = new URL(raw);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ClientError("invalid_args", "relay must be http or https URL");
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new ClientError("invalid_args", "relay URL must not include credentials, query, or fragment");
  }
  return raw;
}

const UNSEALED_METADATA_CMD_KEYS = Object.freeze({
  "sc.get": new Set(["kid", "q"]),
  status: new Set([]),
  imu: new Set([]),
  mood: new Set(["mood", "name"]),
  act: new Set(["name"]),
  volume: new Set(["volume"]),
  "scene.clear": new Set([]),
});

const SEALED_ALLOWED_KEYS = new Set(["sealed", "timeout_s"]);

function onlyAllowedKeys(obj, allowed) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) return false;
  }
  return true;
}

function deviceFromRelayPath(cleanPath) {
  if (!cleanPath.startsWith("/v1/devices/")) return "";
  const rest = cleanPath.slice("/v1/devices/".length);
  const slash = rest.indexOf("/");
  const seg = slash >= 0 ? rest.slice(0, slash) : rest;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function isPlaintextExempt(method, cleanPath, body) {
  const m = String(method || "GET").toUpperCase();
  if (m === "GET" || m === "HEAD") return true;
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (m === "POST" && cleanPath === "/v1/pair") {
    if (Object.prototype.hasOwnProperty.call(body, "link_code")) {
      if (!isValidLegacyCode(body.link_code)) {
        throw new ClientError("invalid_args", "link code must be 8 characters A-Z or 2-9");
      }
      return false;
    }
    if (Object.prototype.hasOwnProperty.call(body, "agent_name")) {
      return false;
    }
    if (
      (typeof body.m1 === "string" && body.m1.length > 0) ||
      (typeof body.confirm === "string" && body.confirm.length > 0) ||
      (typeof body.pair_id === "string" && body.pair_id.length > 0)
    ) {
      return true;
    }
    return false;
  }
  if (m === "POST" && cleanPath.startsWith("/v1/devices/") && cleanPath.endsWith("/cmd")) {
    const args = body.args;
    if (
      args &&
      typeof args === "object" &&
      !Array.isArray(args) &&
      typeof args.sealed === "string" &&
      args.sealed.length > 0 &&
      onlyAllowedKeys(args, SEALED_ALLOWED_KEYS)
    ) {
      return true;
    }
    const allowed = typeof body.name === "string" ? UNSEALED_METADATA_CMD_KEYS[body.name] : undefined;
    if (allowed && (args === undefined || args === null || onlyAllowedKeys(args, allowed))) {
      return true;
    }
    return false;
  }
  if (m === "POST" && cleanPath.startsWith("/v1/devices/") && cleanPath.endsWith("/ask")) {
    return (
      typeof body.sealed === "string" &&
      body.sealed.length > 0 &&
      onlyAllowedKeys(body, SEALED_ALLOWED_KEYS)
    );
  }
  return false;
}

// Single outbound choke point before any fetch goes out.
// Refuses any request that can carry plaintext content or legacy pair codes when
// the target device or token relates to any saved private material (intact or orphaned).
function guardPlaintextRequest({ method = "GET", path = "", body = undefined, deviceId = "", token = "", env = process.env }) {
  const cleanPath = String(path).split("?", 1)[0];
  if (isPlaintextExempt(method, cleanPath, body)) return;
  let records;
  try {
    records = scanPrivateMaterial(linksDir(env));
  } catch (err) {
    throw new ClientError("private_guard", `refusing unsealed ${method} ${cleanPath}: cannot scan private links: ${err?.message || err}`);
  }
  const devices = new Set();
  if (deviceId) devices.add(deviceId);
  const pathDev = deviceFromRelayPath(cleanPath);
  if (pathDev) devices.add(pathDev);
  if (body && typeof body === "object" && typeof body.device_id === "string" && body.device_id) {
    devices.add(body.device_id);
  }
  for (const rec of records) {
    if (devices.size === 0) {
      if (isRecordRelated(rec, "", token, "")) {
        throw new ClientError("private_guard", `refusing unsealed ${method} ${cleanPath}: token matches private material ${rec.stem}`);
      }
      continue;
    }
    for (const dev of devices) {
      if (isRecordRelated(rec, dev, token, "")) {
        throw new ClientError("private_guard", `refusing unsealed ${method} ${cleanPath}: target matches private material ${rec.stem}`);
      }
    }
  }
}

export async function relayJson(
  fetchImpl,
  relay,
  path,
  { method = "GET", token = "", body = undefined, timeoutMs = 15_000, deviceId = "", env = process.env } = {},
) {
  guardPlaintextRequest({ method, path, body, deviceId, token, env });
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${relay}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: "manual",
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { ok: false, error: "bad_response", raw: text };
    }
    return { status: res.status, ok: res.ok, json };
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new ClientError("timeout", "relay request timed out");
    }
    throw new ClientError("network_error", err?.message || "network error");
  } finally {
    clearTimeout(timer);
  }
}

export async function privatePair({
  invite,
  deviceId,
  name,
  relay = DEFAULT_RELAY,
  save = true,
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  pollDelayMs = 100,
  timeoutMs = DEFAULT_PAIR_TIMEOUT_MS,
}) {
  const base = normalizeRelay(relay);
  if (typeof invite !== "string" || !invite.startsWith("mi1.")) {
    throw new ClientError("bad_invite", "invite must start with mi1.");
  }
  const { state: startState, m1, inviteId } = pairStart(invite, deviceId, name);
  const deadline = now() + timeoutMs;

  // Step 1: submit m1 + invite_id (never the invite secret S)
  let res = await relayJson(fetchImpl, base, "/v1/pair", {
    method: "POST",
    body: { device_id: deviceId, invite_id: inviteId, m1, wait_s: DEFAULT_POLL_WAIT_S },
    timeoutMs: 15_000,
  });
  let body = res.json || {};
  let pairId = body.pair_id;
  while (res.ok && body.status === "pending") {
    if (now() >= deadline) throw new ClientError("timeout", "pairing timed out waiting for offer");
    if (!pairId) throw new ClientError("bad_response", "relay returned pending without pair_id");
    if (pollDelayMs > 0) await sleep(pollDelayMs);
    res = await relayJson(fetchImpl, base, "/v1/pair", {
      method: "POST",
      body: { device_id: deviceId, pair_id: pairId, wait_s: DEFAULT_POLL_WAIT_S },
      timeoutMs: 15_000,
    });
    body = res.json || {};
    if (body.pair_id) pairId = body.pair_id;
  }
  if (!res.ok || body.status !== "offered" || typeof body.m2 !== "string") {
    throw new ClientError(body.error || `http_${res.status}`, body.message || body.error || "pairing offer failed");
  }
  if (!pairId) pairId = body.pair_id;

  // Step 2: verify m2 and compute confirm tag
  const { state: offerState, confirm, sc } = pairOffer(startState, body.m2);
  const scVerifiedAt = now();

  // Step 3: send confirm and wait for board owner tap + signed receipt
  res = await relayJson(fetchImpl, base, "/v1/pair", {
    method: "POST",
    body: { device_id: deviceId, pair_id: pairId, confirm, wait_s: DEFAULT_POLL_WAIT_S },
    timeoutMs: 15_000,
  });
  body = res.json || {};
  while (res.ok && body.status === "pending") {
    if (now() >= deadline) throw new ClientError("timeout", "pairing timed out waiting for approval");
    if (pollDelayMs > 0) await sleep(pollDelayMs);
    res = await relayJson(fetchImpl, base, "/v1/pair", {
      method: "POST",
      body: { device_id: deviceId, pair_id: pairId, wait_s: DEFAULT_POLL_WAIT_S },
      timeoutMs: 15_000,
    });
    body = res.json || {};
  }
  if (!res.ok || (body.status && body.status !== "approved") || typeof body.agent_token !== "string" || !body.agent_token) {
    throw new ClientError(body.error || body.status || `http_${res.status}`, body.message || body.error || "pairing not approved");
  }
  if (typeof body.receipt !== "string" || !body.receipt) {
    throw new ClientError("not_confirmed", "relay omitted signed board receipt");
  }

  // Step 4: verify board's signed receipt (0x01 || HMAC(K_rcpt, ...))
  const link = pairFinish(offerState, body.receipt, { relay: base });
  if (typeof body.kid === "string" && body.kid && body.kid !== link.kid) {
    throw new ClientError("not_confirmed", "relay kid does not match verified link kid");
  }

  if (save) {
    savePrivateLink(link, body.agent_token, { sc, verifiedAt: scVerifiedAt }, { env });
  }
  return {
    ok: true,
    private: true,
    device_id: link.device_id,
    kid: link.kid,
    name: link.name,
    relay: base,
    saved: save,
    link,
    token: body.agent_token,
    sc,
    scVerifiedAt,
  };
}

export async function legacyPair({
  code,
  deviceId,
  name,
  relay = DEFAULT_RELAY,
  env = process.env,
  fetchImpl = globalThis.fetch,
  warn = (msg) => process.stderr.write(`${msg}\n`),
  now = () => Date.now(),
  pollDelayMs = 100,
  timeoutMs = DEFAULT_PAIR_TIMEOUT_MS,
}) {
  if (!isValidLegacyCode(code)) {
    throw new ClientError("invalid_args", "link code must be 8 characters A-Z or 2-9");
  }
  if (typeof name !== "string" || !name.trim()) {
    throw new ClientError("invalid_args", "agent name is required");
  }
  const base = normalizeRelay(relay);
  warn("this Molty is not private");
  const deadline = now() + timeoutMs;
  let res = await relayJson(fetchImpl, base, "/v1/pair", {
    method: "POST",
    body: { device_id: deviceId, link_code: code, agent_name: name, wait_s: DEFAULT_POLL_WAIT_S },
    timeoutMs: 15_000,
    deviceId,
    env,
  });
  let body = res.json || {};
  let pairId = body.pair_id;
  while (res.ok && body.status === "pending") {
    if (now() >= deadline) throw new ClientError("timeout", "legacy pairing timed out");
    if (pollDelayMs > 0) await sleep(pollDelayMs);
    res = await relayJson(fetchImpl, base, "/v1/pair", {
      method: "POST",
      body: { device_id: deviceId, pair_id: pairId, wait_s: DEFAULT_POLL_WAIT_S },
      timeoutMs: 15_000,
      deviceId,
      env,
    });
    body = res.json || {};
  }
  if (!res.ok || (body.status && body.status !== "approved") || typeof body.agent_token !== "string") {
    throw new ClientError(body.error || body.status || `http_${res.status}`, body.message || body.error || "legacy pairing failed");
  }
  return {
    ok: true,
    private: false,
    device_id: body.device_id || deviceId,
    agent_token: body.agent_token,
    relay: base,
  };
}

export function createPrivateClient({
  link,
  token,
  env = process.env,
  persistState = true,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  pollDelayMs = 50,
  eventsWaitS = 8,
}) {
  const decoded = decodeLink(link);
  const relay = normalizeRelay(decoded.relay);
  if (typeof token !== "string" || !token) {
    throw new ClientError("auth_missing", "missing agent_token for private link");
  }
  let cachedSc = null;
  let cachedScAt = 0;
  if (persistState) {
    const st = loadLinkState(decoded.device_id, decoded.kid, { env });
    cachedSc = st.sc;
    cachedScAt = st.sc_verified_at_ms;
  }

  async function fetchSc() {
    const q = scQuery(decoded, { now: now() });
    const res = await relayJson(
      fetchImpl,
      relay,
      `/v1/devices/${encodeURIComponent(decoded.device_id)}/cmd`,
      {
        method: "POST",
        token,
        body: { name: "sc.get", args: { kid: q.kid, q: q.q } },
        timeoutMs: 10_000,
        deviceId: decoded.device_id,
        env,
      },
    );
    const body = res.json || {};
    if (!res.ok || body.ok === false) {
      throw new ClientError(body.error || `http_${res.status}`, body.message || body.error || "sc.get failed");
    }
    const reply = body.result && typeof body.result === "object" ? body.result : body;
    const verifiedAt = now();
    const sc = scVerify(decoded, q, reply, { now: verifiedAt });
    cachedSc = sc;
    cachedScAt = verifiedAt;
    if (persistState) {
      saveLinkState(decoded.device_id, decoded.kid, { sc, sc_verified_at_ms: verifiedAt }, { env });
    }
    return { sc, verifiedAt };
  }

  async function ensureSc(forceRefresh = false) {
    if (!forceRefresh && cachedSc && scIsFresh(cachedScAt, now())) {
      return { sc: cachedSc, verifiedAt: cachedScAt };
    }
    return fetchSc();
  }

  function invalidateSc() {
    cachedSc = null;
    cachedScAt = 0;
  }

  async function sendSealedMutation(name, args, { extraArgs = {}, timeoutMs = 12_000 } = {}) {
    const { sc, verifiedAt } = await ensureSc(false);
    const req = createPendingRequest(decoded, sc, verifiedAt, name, args);
    // Seal ONCE. Never reseal a mutation after blobForSend() has returned.
    const blob = req.blobForSend(now());
    const wireArgs = { ...extraArgs, sealed: blob };
    let res;
    try {
      res = await relayJson(
        fetchImpl,
        relay,
        `/v1/devices/${encodeURIComponent(decoded.device_id)}/cmd`,
        {
          method: "POST",
          token,
          body: { name, args: wireArgs },
          timeoutMs,
          deviceId: decoded.device_id,
          env,
        },
      );
    } catch (err) {
      if (err instanceof ClientError && err.code === "private_guard") throw err;
      const relayErr = err instanceof ClientError ? err.code : undefined;
      throw new ClientError("outcome_unknown", `request may have reached Molty: ${err.message}`, { relayError: relayErr });
    }
    const body = res.json || {};
    if (!res.ok || body.ok === false) {
      const code = body.error || `http_${res.status}`;
      // Never reseal a mutation after submission. Any unsealed relay error (offline,
      // device_offline, busy, stale_session, unauthorized, 401/403, 5xx) leaves the
      // outcome unknown until a sealed terminal reply verifies.
      if (code === "stale_session") {
        invalidateSc();
      }
      const detail = body.message && body.message !== code ? `${code}: ${body.message}` : code;
      throw new ClientError("outcome_unknown", `outcome_unknown (relay: ${detail})`, {
        relayError: code,
        status: res.status,
      });
    }
    const result = body.result && typeof body.result === "object" ? body.result : body;
    return { req, body, result };
  }

  async function show(text, opts = {}) {
    const cmdArgs = {};
    if (opts.parseCues !== false && typeof text === "string" && text.includes("[")) {
      const parsed = parseCues(text);
      cmdArgs.text = parsed.text;
      if (parsed.marks.length > 0) cmdArgs.marks = parsed.marks;
    } else {
      cmdArgs.text = text;
    }
    if (opts.wpm !== undefined) cmdArgs.wpm = opts.wpm;
    if (opts.marks !== undefined) cmdArgs.marks = opts.marks;

    const { req, result } = await sendSealedMutation("show", cmdArgs);
    const sealedReply = result?.sealed;
    if (typeof sealedReply !== "string") {
      throw new ClientError("outcome_unknown", "relay returned no sealed reply for show");
    }
    let opened;
    try {
      opened = req.acceptReply("show", sealedReply);
    } catch (err) {
      throw new ClientError("outcome_unknown", `unverified show reply: ${err?.message || err}`, {
        relayError: err instanceof SealError ? err.code : undefined,
      });
    }
    if (!opened.terminal) {
      throw new ClientError("outcome_unknown", "expected terminal result for show", { relayError: "bad_seal" });
    }
    if (!opened.data.ok) {
      const errCode = opened.data.error || "device_error";
      if (errCode === "replay") {
        throw new ClientError("replay", "Molty took it before; its result was lost");
      }
      throw new ClientError(errCode, errCode);
    }
    return { ok: true, private: true, rid: req.rid, ...opened.data };
  }

  async function say(text, opts = {}) {
    return show(text, opts);
  }

  function tryAcceptAskBlob(req, nameHint, blob) {
    if (typeof blob !== "string" || !blob) return null;
    const names = nameHint ? [nameHint] : ["answer", "ask"];
    for (const nm of names) {
      try {
        const out = req.acceptReply(nm, blob);
        if (out.accepted && out.terminal) {
          if (out.kind === "result") {
            const errCode = out.data.error || "device_error";
            if (errCode === "replay") {
              throw new ClientError("replay", "Molty took it before; its result was lost");
            }
            throw new ClientError(errCode, errCode);
          }
          return {
            ok: true,
            private: true,
            rid: req.rid,
            index: out.data.index ?? null,
            label: out.data.label ?? null,
            reason: out.data.reason ?? null,
          };
        }
        if (out.accepted) return { acked: true };
      } catch (err) {
        if (err instanceof SealError) continue;
        throw err;
      }
    }
    return null;
  }

  function scanAskEvents(req, events) {
    if (!Array.isArray(events)) return null;
    for (const ev of events) {
      const blob = ev?.data?.sealed;
      const evName = ev?.type;
      if (typeof blob !== "string" || typeof evName !== "string") continue;
      const res = tryAcceptAskBlob(req, evName, blob);
      if (res && res.ok) return res;
    }
    return null;
  }

  async function ask({ options, title = undefined, timeoutMs = 60_000, wait = true, deadlineMs = undefined }) {
    const cmdArgs = { options, timeout_ms: timeoutMs };
    if (title !== undefined && title !== "") cmdArgs.title = title;
    const timeoutS = Math.min(120, Math.max(5, Math.ceil(timeoutMs / 1000)));
    const { sc, verifiedAt } = await ensureSc(false);
    const req = createPendingRequest(decoded, sc, verifiedAt, "ask", cmdArgs);
    // Seal ONCE. Never reseal a mutation after blobForSend() has returned.
    const blob = req.blobForSend(now());

    let res;
    try {
      res = await relayJson(
        fetchImpl,
        relay,
        `/v1/devices/${encodeURIComponent(decoded.device_id)}/ask`,
        {
          method: "POST",
          token,
          body: { sealed: blob, timeout_s: timeoutS },
          timeoutMs: 35_000,
          deviceId: decoded.device_id,
          env,
        },
      );
    } catch (err) {
      if (err instanceof ClientError && err.code === "private_guard") throw err;
      const relayErr = err instanceof ClientError ? err.code : undefined;
      throw new ClientError("outcome_unknown", `request may have reached Molty: ${err.message}`, { relayError: relayErr });
    }
    const body = res.json || {};
    if (!res.ok || body.ok === false) {
      const code = body.error || `http_${res.status}`;
      if (code === "stale_session") {
        invalidateSc();
      }
      const detail = body.message && body.message !== code ? `${code}: ${body.message}` : code;
      throw new ClientError("outcome_unknown", `outcome_unknown (relay: ${detail})`, {
        relayError: code,
        status: res.status,
      });
    }
    const result = body.result && typeof body.result === "object" ? body.result : body;
    let acked = false;
    const extraEvents = [];

    // Verify optional non-terminal ack if present; never complete on ack.
    const ackBlob = result?.ack || body?.ack_sealed;
    if (typeof ackBlob === "string") {
      const a = tryAcceptAskBlob(req, "ask", ackBlob);
      if (a && a.acked) acked = true;
    }

    // Check immediate terminal sealed blob (fast answer or device refusal like replay/busy).
    const immediateSealed = result?.sealed || body?.sealed;
    if (typeof immediateSealed === "string") {
      const r = tryAcceptAskBlob(req, "", immediateSealed);
      if (r && r.ok) return { ...r, events: extraEvents };
      if (r && r.acked) acked = true;
    }

    // Check ride-along events on the POST response.
    const rideAns = scanAskEvents(req, body.events);
    if (rideAns) return { ...rideAns, events: extraEvents };

    const job = result?.job || body?.job || "";
    const eventsSince = result?.events_since || body?.events_since || "";
    const initStatus = result?.status || body?.status || "";
    let jobDone =
      !job ||
      initStatus === "done" ||
      initStatus === "completed" ||
      initStatus === "failed" ||
      initStatus === "cancelled";

    if (!wait) {
      if (jobDone) {
        throw new ClientError(
          "outcome_unknown",
          "relay reported ask finished or omitted job without an authenticated terminal sealed reply",
        );
      }
      return { ok: true, private: true, pending: true, acked, rid: req.rid, job, events_since: eventsSince };
    }

    const totalDeadline = now() + (deadlineMs ?? (timeoutMs + 15_000));
    let since = eventsSince;
    while (now() < totalDeadline) {
      const remS = Math.max(1, Math.min(eventsWaitS, Math.ceil((totalDeadline - now()) / 1000)));
      if (!jobDone) {
        let jRes;
        try {
          jRes = await relayJson(
            fetchImpl,
            relay,
            `/v1/jobs/${encodeURIComponent(job)}?wait_s=${remS}`,
            { method: "GET", token, timeoutMs: (remS + 5) * 1000 },
          );
        } catch {
          if (now() >= totalDeadline) break;
          if (pollDelayMs > 0) await sleep(pollDelayMs);
          continue;
        }
        if (jRes.status === 401 || jRes.status === 403) {
          const code = jRes.json?.error || `http_${jRes.status}`;
          throw new ClientError("outcome_unknown", `outcome_unknown (relay: ${code})`, {
            relayError: code,
            status: jRes.status,
          });
        }
        if (jRes.status === 404) {
          jobDone = true;
          continue;
        }
        if (!jRes.ok) {
          if (pollDelayMs > 0) await sleep(pollDelayMs);
          continue;
        }
        const jBody = jRes.json || {};
        const jResult = jBody.result && typeof jBody.result === "object" ? jBody.result : null;
        if (jResult) {
          if (typeof jResult.ack === "string") {
            const a = tryAcceptAskBlob(req, "ask", jResult.ack);
            if (a && a.acked) acked = true;
          }
          if (typeof jResult.sealed === "string") {
            const r = tryAcceptAskBlob(req, "", jResult.sealed);
            if (r && r.ok) return { ...r, events: extraEvents };
          }
        }
        const jRide = scanAskEvents(req, jBody.events);
        if (jRide) return { ...jRide, events: extraEvents };
        if (jBody.status === "done" || jBody.status === "completed" || jBody.status === "failed" || jBody.status === "cancelled") {
          jobDone = true;
          continue;
        }
        if (pollDelayMs > 0) await sleep(pollDelayMs);
        continue;
      }

      const q = since ? `?since=${encodeURIComponent(since)}&wait_s=${remS}` : `?wait_s=${remS}`;
      let evRes;
      try {
        evRes = await relayJson(
          fetchImpl,
          relay,
          `/v1/devices/${encodeURIComponent(decoded.device_id)}/events${q}`,
          { method: "GET", token, timeoutMs: (remS + 5) * 1000 },
        );
      } catch {
        if (now() >= totalDeadline) break;
        if (pollDelayMs > 0) await sleep(pollDelayMs);
        continue;
      }
      if (evRes.status === 401 || evRes.status === 403) {
        const code = evRes.json?.error || `http_${evRes.status}`;
        throw new ClientError("outcome_unknown", `outcome_unknown (relay: ${code})`, {
          relayError: code,
          status: evRes.status,
        });
      }
      if (!evRes.ok) {
        if (pollDelayMs > 0) await sleep(pollDelayMs);
        continue;
      }
      const evBody = evRes.json || {};
      if (typeof evBody.next === "string" && evBody.next) since = evBody.next;
      const events = Array.isArray(evBody.events) ? evBody.events : [];
      const evAns = scanAskEvents(req, events);
      if (evAns) return { ...evAns, events: extraEvents };
      if (events.length === 0 && pollDelayMs > 0) await sleep(pollDelayMs);
    }
    throw new ClientError("outcome_unknown", "timed out waiting for authenticated sealed answer");
  }

  return Object.freeze({
    link: decoded,
    relay,
    fetchSc,
    ensureSc,
    invalidateSc,
    show,
    say,
    ask,
  });
}
