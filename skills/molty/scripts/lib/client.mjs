// Private Molty agent client built on ./seal.mjs.
// Implements Phase 2: private pairing (NNpsk0 + confirm + receipt), sc.get, sealed show, sealed ask.
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  PRIVATE_SEALED_COMMANDS,
  PRIVATE_UNSEALED_COMMANDS,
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
  validatePrivateCommand,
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

const DEVICE_ID_PATTERN = "molty-(?:[a-z2-9]{10}|[0-9a-f]{32})";
const DEVICE_ID_RE = new RegExp(`^${DEVICE_ID_PATTERN}$`);
const TOKEN_RE = new RegExp(`^${DEVICE_ID_PATTERN}\\.[A-Za-z0-9_-]{43}$`);
const KID_RE = /^[0-9a-f]{16}$/;
const INVITE_ID_RE = /^[0-9a-f]{16}$/;
const LEGACY_CODE_RE = /^[A-Z2-9]{8}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const SC_Q_RE = /^[A-Za-z0-9_-]{22}$/;
const PAIR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ALL_DIGITS_RE = /^[0-9]+$/;
const PORT_DIGITS_RE = /^[1-9][0-9]{0,4}$/;
const MAX_SEALED_B64 = 45134;
const JOB_ID_RE = new RegExp(`^${DEVICE_ID_PATTERN}\\.j_[A-Za-z0-9_-]{1,32}$`);
const JOB_PATH_RE = new RegExp(`^/v1/jobs/${DEVICE_ID_PATTERN}\\.j_[A-Za-z0-9_-]{1,32}$`);
const DEV_EVENTS_RE = new RegExp(`^/v1/devices/${DEVICE_ID_PATTERN}/events$`);
const DEV_UPDATES_RE = new RegExp(`^/v1/devices/${DEVICE_ID_PATTERN}/updates$`);
const DEV_CMD_RE = new RegExp(`^/v1/devices/${DEVICE_ID_PATTERN}/cmd$`);
const DEV_ASK_RE = new RegExp(`^/v1/devices/${DEVICE_ID_PATTERN}/ask$`);
const QUERY_KEY_RE = /^[a-z_]{1,16}$/;
const UINT_RE = /^(?:0|[1-9][0-9]*)$/;
const EVENT_SINCE_RE = /^e?[0-9]{1,15}$/;
const ACTIVITY_SINCE_RE = /^(?:a[0-9]{1,12}|[0-9]{1,15})$/;
const ACTIVITY_KINDS = new Set(["call", "job", "device", "device_log", "pair", "voice_box", "settings", "trace"]);

export function isValidLegacyCode(code) {
  return typeof code === "string" && LEGACY_CODE_RE.test(code);
}

export function isValidDeviceId(id) {
  return typeof id === "string" && DEVICE_ID_RE.test(id);
}

export function isValidToken(token) {
  return typeof token === "string" && TOKEN_RE.test(token);
}

export function isValidKid(kid) {
  return typeof kid === "string" && KID_RE.test(kid);
}

function validateDeviceId(id) {
  if (!isValidDeviceId(id)) {
    throw new ClientError("invalid_args", `invalid device ID ${JSON.stringify(id)}`);
  }
}

function validateToken(token) {
  if (!isValidToken(token)) {
    throw new ClientError("invalid_args", "invalid agent token format");
  }
}

function validateKid(kid) {
  if (!isValidKid(kid)) {
    throw new ClientError("invalid_args", `invalid kid ${JSON.stringify(kid)}`);
  }
}

function trimSingleLineEnding(s) {
  let out = s;
  if (out.endsWith("\n")) out = out.slice(0, -1);
  if (out.endsWith("\r")) out = out.slice(0, -1);
  return out;
}

function isPlainObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function canonicalizeRelayUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new ClientError("invalid_args", "invalid relay URL");
  }
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c < 0x21 || c >= 0x7f || c === 0x3f || c === 0x23 || c === 0x40 || c === 0x5c) {
      throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
    }
  }
  const schemeIdx = raw.indexOf("://");
  if (schemeIdx <= 0) {
    throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
  }
  const scheme = raw.slice(0, schemeIdx).toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
  }
  let rest = raw.slice(schemeIdx + 3);
  const slashIdx = rest.indexOf("/");
  if (slashIdx >= 0) {
    if (slashIdx !== rest.length - 1) {
      throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
    }
    rest = rest.slice(0, slashIdx);
  }
  if (!rest) {
    throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
  }

  let canonicalHost = "";
  let portStr = "";
  let hasPort = false;
  if (rest[0] === "[") {
    const closeIdx = rest.indexOf("]");
    if (closeIdx <= 1) {
      throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
    }
    const inner = rest.slice(1, closeIdx);
    if (inner.includes("%")) {
      throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
    }
    let parsedV6;
    try {
      parsedV6 = new URL("http://example.org");
      parsedV6.hostname = `[${inner}]`;
      if (parsedV6.hostname === "example.org") throw new Error("bad ipv6");
    } catch {
      throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
    }
    if (!parsedV6.hostname.startsWith("[") || !parsedV6.hostname.endsWith("]")) {
      throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
    }
    canonicalHost = parsedV6.hostname;
    const after = rest.slice(closeIdx + 1);
    if (after !== "") {
      if (after[0] !== ":" || after.length === 1) {
        throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
      }
      hasPort = true;
      portStr = after.slice(1);
    }
  } else {
    if (rest.includes("[") || rest.includes("]")) {
      throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
    }
    let hostPart = rest;
    const colonIdx = rest.indexOf(":");
    if (colonIdx >= 0) {
      if (rest.indexOf(":", colonIdx + 1) >= 0 || colonIdx === rest.length - 1) {
        throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
      }
      hostPart = rest.slice(0, colonIdx);
      portStr = rest.slice(colonIdx + 1);
      hasPort = true;
    }
    hostPart = hostPart.toLowerCase();
    const hadDot = hostPart.endsWith(".");
    if (hadDot) hostPart = hostPart.slice(0, -1);
    if (
      !hostPart ||
      hostPart.length > 253 ||
      hostPart.startsWith(".") ||
      hostPart.endsWith(".") ||
      hostPart.includes("..")
    ) {
      throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
    }
    const labels = hostPart.split(".");
    for (const lbl of labels) {
      if (!DNS_LABEL_RE.test(lbl)) {
        throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
      }
    }
    if (ALL_DIGITS_RE.test(labels[labels.length - 1])) {
      if (hadDot || labels.length !== 4) {
        throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
      }
      for (const lbl of labels) {
        if (lbl.length > 1 && lbl[0] === "0") {
          throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
        }
        const v = Number(lbl);
        if (!Number.isInteger(v) || v < 0 || v > 255) {
          throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
        }
      }
    }
    canonicalHost = hostPart;
  }

  let portSuffix = "";
  if (hasPort) {
    if (!PORT_DIGITS_RE.test(portStr)) {
      throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
    }
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ClientError("invalid_args", `invalid relay URL ${JSON.stringify(raw)}`);
    }
    if (!((scheme === "http" && port === 80) || (scheme === "https" && port === 443))) {
      portSuffix = `:${port}`;
    }
  }
  return `${scheme}://${canonicalHost}${portSuffix}`;
}

export function configDir(env = process.env) {
  if (env.MOLTY_CONFIG_DIR) return env.MOLTY_CONFIG_DIR;
  return join(env.HOME || homedir(), ".config", "molty");
}

function statOptional(p) {
  try {
    return statSync(p);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

export function maybeMigrateLegacyClaudeConfig(env = process.env, warn = (msg) => process.stderr.write(`${msg}\n`)) {
  if (env.MOLTY_CONFIG_DIR) return false;
  const home = env.HOME || homedir();
  const cur = join(home, ".config", "molty");
  const old = join(home, ".config", "molty-claude");
  if (statOptional(join(cur, "env")) || statOptional(join(cur, "token")) || statOptional(join(cur, "link.json"))) {
    return false;
  }
  const oldStat = statOptional(old);
  if (!oldStat || !oldStat.isDirectory()) return false;
  let copied = false;
  for (const name of ["env", "token"]) {
    const src = join(old, name);
    const st = statOptional(src);
    if (st && st.isFile()) {
      atomicWrite0600(join(cur, name), readFileSync(src));
      copied = true;
    }
  }
  if (copied) {
    warn(`molty: config copied from ${old} to ${cur} (the old dir can go)`);
  }
  return copied;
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

export function selectedTargetPath(env = process.env) {
  return join(configDir(env), "target.json");
}

export function saveSelectedDevice(deviceId, opts = {}) {
  const env = opts.env || process.env;
  validateDeviceId(deviceId);
  atomicWrite0600(selectedTargetPath(env), JSON.stringify({ device_id: deviceId }) + "\n");
}

function readSelectedDevice(env = process.env) {
  const raw = readOptionalFileUtf8(selectedTargetPath(env));
  if (raw === null) return "";
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ClientError("invalid_link", `read selected target: ${err?.message || err}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.device_id !== "string") {
    throw new ClientError("invalid_link", "read selected target: expected JSON object with device_id");
  }
  validateDeviceId(parsed.device_id);
  return parsed.device_id;
}

export function savePrivateLink(link, agentToken, initialSc = null, opts = {}) {
  const env = opts.env || process.env;
  const toSave = { ...link };
  if (typeof toSave.relay === "string" && toSave.relay) {
    toSave.relay = canonicalizeRelayUrl(toSave.relay);
  }
  const canonical = encodeLink(toSave);
  const parsed = decodeLink(Buffer.from(canonical, "utf8"));
  validateDeviceId(parsed.device_id);
  validateKid(parsed.kid);
  validateToken(agentToken);
  atomicWrite0600(linkFilePath(parsed.device_id, parsed.kid, env), canonical + "\n");
  atomicWrite0600(tokenFilePath(parsed.device_id, parsed.kid, env), agentToken + "\n");
  saveSelectedDevice(parsed.device_id, { env });
  if (initialSc && typeof initialSc.sc === "string") {
    saveLinkState(parsed.device_id, parsed.kid, {
      sc: initialSc.sc,
      sc_verified_at_ms: initialSc.verifiedAt ?? Date.now(),
    }, { env });
  }
  return parsed;
}

export function saveLegacyShellLink(relay, deviceId, agentToken, opts = {}) {
  const env = opts.env || process.env;
  const canonRelay = canonicalizeRelayUrl(relay || DEFAULT_RELAY);
  validateDeviceId(deviceId);
  validateToken(agentToken);
  const dir = configDir(env);
  atomicWrite0600(join(dir, "token"), agentToken);
  const lines = [`MOLTY_DEVICE=${deviceId}`];
  if (canonRelay !== DEFAULT_RELAY) lines.push(`MOLTY_RELAY=${canonRelay}`);
  atomicWrite0600(join(dir, "env"), lines.join("\n") + "\n");
  saveSelectedDevice(deviceId, { env });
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
  let text;
  try {
    text = readFileSync(p, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { sc: null, sc_verified_at_ms: 0 };
    return { sc: null, sc_verified_at_ms: 0 };
  }
  try {
    const raw = JSON.parse(text);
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
  let names;
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }
  const entries = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.endsWith(".state.json") || name.startsWith(".")) continue;
    const p = join(dir, name);
    try {
      const link = decodeLink(readFileSync(p));
      const tokPath = tokenFilePath(link.device_id, link.kid, env);
      let token = "";
      try {
        token = trimSingleLineEnding(readFileSync(tokPath, "utf8"));
      } catch (err) {
        if (!err || err.code !== "ENOENT") throw err;
      }
      if (isValidToken(token)) entries.push({ link, token, path: p });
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

function readOptionalFileUtf8(filePath) {
  try {
    return readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

function parseShellEnvFile(raw) {
  let relay = "";
  let device = "";
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = /^(?:export\s+)?(MOLTY_DEVICE|MOLTY_RELAY)=(.*)$/.exec(trimmed);
    if (!m) continue;
    let val = m[2];
    if ((val.startsWith("'") && val.endsWith("'") && val.length >= 2) ||
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2)) {
      val = val.slice(1, -1);
    }
    if (m[1] === "MOLTY_DEVICE") device = val;
    else if (m[1] === "MOLTY_RELAY") relay = val;
  }
  return { relay, device };
}

export function resolveSavedRelay(env = process.env) {
  try {
    maybeMigrateLegacyClaudeConfig(env);
    const dir = configDir(env);
    const envRaw = readOptionalFileUtf8(join(dir, "env"));
    if (envRaw !== null) {
      return parseShellEnvFile(envRaw).relay;
    }
    const linkRaw = readOptionalFileUtf8(join(dir, "link.json"));
    if (linkRaw !== null) {
      let parsed;
      try {
        parsed = JSON.parse(linkRaw);
      } catch {
        return "";
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.relay === "string") {
        return parsed.relay;
      }
    }
    return "";
  } catch (err) {
    if (err instanceof ClientError) throw err;
    throw new ClientError("private_guard", `cannot read saved relay config: ${err?.message || err}`);
  }
}

function readLegacyLink(env = process.env) {
  maybeMigrateLegacyClaudeConfig(env);
  const dir = configDir(env);
  const envRaw = readOptionalFileUtf8(join(dir, "env"));
  const tokRaw = readOptionalFileUtf8(join(dir, "token"));
  if (envRaw !== null || tokRaw !== null) {
    const parsedEnv = envRaw !== null ? parseShellEnvFile(envRaw) : { relay: "", device: "" };
    const token = tokRaw !== null ? trimSingleLineEnding(tokRaw) : "";
    return {
      relay: parsedEnv.relay,
      device: parsedEnv.device,
      token,
    };
  }
  const linkRaw = readOptionalFileUtf8(join(dir, "link.json"));
  if (linkRaw !== null) {
    let parsed;
    try {
      parsed = JSON.parse(linkRaw);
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
  return null;
}

function scanPrivateMaterial(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }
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
        const tok = trimSingleLineEnding(readFileSync(join(dir, rec.tokenFile), "utf8"));
        if (!isValidToken(tok)) {
          rec.tokenErr = new Error(`invalid agent token format in ${rec.tokenFile}`);
        } else {
          rec.token = tok;
        }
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

  // Step 0: Validate explicit selectors strictly against relay grammar before resolution.
  let explicitRelay = opts.relay || env.MOLTY_RELAY || "";
  const explicitDevice = opts.deviceId || opts.device || env.MOLTY_DEVICE || "";
  const explicitToken = opts.token || env.MOLTY_TOKEN || "";
  const explicitKid = opts.kid || env.MOLTY_KID || "";

  if (explicitRelay) explicitRelay = canonicalizeRelayUrl(explicitRelay);
  if (explicitDevice) validateDeviceId(explicitDevice);
  if (explicitToken) validateToken(explicitToken);
  if (explicitKid) validateKid(explicitKid);

  const legacyLink = readLegacyLink(env);
  const selectedDevice = readSelectedDevice(env);
  const records = scanPrivateMaterial(linksDir(env));
  const complete = sortCompleteRecords(records.filter(isRecordComplete));

  // Step 1: Compute effective target (relay, device, token, explicit kid) ONCE.
  let relay = explicitRelay;
  let device = explicitDevice;
  let token = explicitToken;
  const kid = explicitKid;

  let selectedApplied = false;
  if (!explicitDevice && !explicitToken && !explicitKid && selectedDevice) {
    // Honor the persisted selected shell device before falling back to an unrelated private link,
    // while preserving private precedence whenever private material exists for that SAME device.
    const selectedPrivate = complete.find((r) => r.link.device_id === selectedDevice);
    if (selectedPrivate) {
      if (!relay) relay = selectedPrivate.link.relay;
      device = selectedPrivate.link.device_id;
      token = selectedPrivate.token;
      selectedApplied = true;
    } else if (records.some((r) => recordMatchesDevice(r, selectedDevice))) {
      device = selectedDevice;
      selectedApplied = true;
    } else if (legacyLink && legacyLink.device === selectedDevice) {
      if (!relay) relay = legacyLink.relay;
      device = legacyLink.device;
      token = legacyLink.token;
      selectedApplied = true;
    }
  }

  if (!selectedApplied) {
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
  }

  if (relay) relay = canonicalizeRelayUrl(relay);
  if (device) validateDeviceId(device);
  if (token) validateToken(token);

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
  let chosenRelay;
  try {
    chosenRelay = canonicalizeRelayUrl(chosen.link.relay);
  } catch (err) {
    throw new ClientError("invalid_link", `private link ${chosen.link.device_id}-${chosen.link.kid} has invalid relay URL: ${err?.message || err}`);
  }
  if (relay && relay !== chosenRelay) {
    throw new ClientError(
      "relay_mismatch",
      `relay ${relay} does not match saved private link relay ${chosenRelay}; refusing unsealed fallback`,
    );
  }

  return {
    relay: chosenRelay,
    device: chosen.link.device_id,
    token: chosen.token,
    kid: chosen.link.kid,
    privateLink: { ...chosen.link, relay: chosenRelay },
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
  return canonicalizeRelayUrl(relay === undefined || relay === "" ? DEFAULT_RELAY : relay);
}

const SEALED_ASK_KEYS = new Set(["sealed", "timeout_s"]);
const SEALED_ONLY_KEYS = new Set(["sealed"]);
const CMD_ENVELOPE_KEYS = new Set(["name", "args"]);
const SC_GET_KEYS = new Set(["kid", "q"]);
const PAIR_M1_KEYS = new Set(["device_id", "invite_id", "m1", "wait_s"]);
const PAIR_CONFIRM_KEYS = new Set(["device_id", "pair_id", "confirm", "wait_s"]);
const PAIR_POLL_KEYS = new Set(["device_id", "pair_id", "wait_s"]);

function onlyAllowedKeys(obj, allowed) {
  if (!isPlainObject(obj)) return false;
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) return false;
  }
  return true;
}

function isValidSealedBlob(v) {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_SEALED_B64 && B64URL_RE.test(v);
}

function isIntInRange(v, minVal, maxVal) {
  return typeof v === "number" && Number.isInteger(v) && v >= minVal && v <= maxVal;
}

function isValidOptionalWaitS(obj) {
  if (!Object.prototype.hasOwnProperty.call(obj, "wait_s")) return true;
  return isIntInRange(obj.wait_s, 0, 120);
}

function isValidPrivatePairBody(body) {
  if (!isValidDeviceId(body.device_id) || !isValidOptionalWaitS(body)) return false;
  if (Object.prototype.hasOwnProperty.call(body, "m1")) {
    return (
      onlyAllowedKeys(body, PAIR_M1_KEYS) &&
      typeof body.invite_id === "string" &&
      INVITE_ID_RE.test(body.invite_id) &&
      typeof body.m1 === "string" &&
      body.m1.length > 0 &&
      body.m1.length <= 1366 &&
      B64URL_RE.test(body.m1)
    );
  }
  if (Object.prototype.hasOwnProperty.call(body, "confirm")) {
    return (
      onlyAllowedKeys(body, PAIR_CONFIRM_KEYS) &&
      typeof body.pair_id === "string" &&
      PAIR_ID_RE.test(body.pair_id) &&
      typeof body.confirm === "string" &&
      body.confirm.length > 0 &&
      body.confirm.length <= 128 &&
      B64URL_RE.test(body.confirm)
    );
  }
  if (Object.prototype.hasOwnProperty.call(body, "pair_id")) {
    return (
      onlyAllowedKeys(body, PAIR_POLL_KEYS) &&
      typeof body.pair_id === "string" &&
      PAIR_ID_RE.test(body.pair_id)
    );
  }
  return false;
}

function isValidUnsealedMetadataCmd(name, args) {
  if (!PRIVATE_UNSEALED_COMMANDS.has(name)) return false;
  if (name === "sc.get") {
    return (
      isPlainObject(args) &&
      Object.keys(args).length === 2 &&
      onlyAllowedKeys(args, SC_GET_KEYS) &&
      isValidKid(args.kid) &&
      typeof args.q === "string" &&
      SC_Q_RE.test(args.q)
    );
  }
  const obj = args === undefined ? {} : args;
  if (!isPlainObject(obj)) return false;
  if (name === "progress" && Object.prototype.hasOwnProperty.call(obj, "step")) {
    return false;
  }
  try {
    validatePrivateCommand(name, obj);
    return true;
  } catch {
    return false;
  }
}

function parseStrictPathAndQuery(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.startsWith("/")) return null;
  for (let i = 0; i < rawPath.length; i++) {
    const c = rawPath.charCodeAt(i);
    if (c < 0x21 || c >= 0x7f || c === 0x23 || c === 0x5c) return null;
  }
  const qIdx = rawPath.indexOf("?");
  if (qIdx < 0) return { cleanPath: rawPath, params: null };
  const cleanPath = rawPath.slice(0, qIdx);
  const queryStr = rawPath.slice(qIdx + 1);
  if (!queryStr || queryStr.includes("?")) return null;
  const params = new Map();
  for (const seg of queryStr.split("&")) {
    const eq = seg.indexOf("=");
    if (eq <= 0) return null;
    const rawKey = seg.slice(0, eq);
    const rawVal = seg.slice(eq + 1);
    if (!QUERY_KEY_RE.test(rawKey) || params.has(rawKey) || !rawVal) return null;
    let decodedVal;
    try {
      decodedVal = decodeURIComponent(rawVal);
    } catch {
      return null;
    }
    if (!decodedVal) return null;
    for (let i = 0; i < decodedVal.length; i++) {
      const c = decodedVal.charCodeAt(i);
      if (c < 0x20 || c >= 0x7f) return null;
    }
    params.set(rawKey, decodedVal);
  }
  return { cleanPath, params };
}

function isMetadataReadRequest(rawPath) {
  const parsed = parseStrictPathAndQuery(rawPath);
  if (!parsed) return false;
  const { cleanPath, params } = parsed;
  if (DEV_UPDATES_RE.test(cleanPath)) {
    return params === null;
  }
  if (DEV_EVENTS_RE.test(cleanPath)) {
    if (params === null) return true;
    for (const [k, v] of params) {
      if (k === "wait_s") {
        if (!UINT_RE.test(v)) return false;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 25) return false;
      } else if (k === "since") {
        if (!EVENT_SINCE_RE.test(v)) return false;
      } else {
        return false;
      }
    }
    return true;
  }
  if (JOB_PATH_RE.test(cleanPath)) {
    if (params === null) return true;
    for (const [k, v] of params) {
      if (k === "wait_s") {
        if (!UINT_RE.test(v)) return false;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 8) return false;
      } else {
        return false;
      }
    }
    return true;
  }
  if (cleanPath === "/v1/activity") {
    if (params === null) return true;
    for (const [k, v] of params) {
      if (k === "since") {
        if (!ACTIVITY_SINCE_RE.test(v)) return false;
      } else if (k === "limit") {
        if (!UINT_RE.test(v)) return false;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 500) return false;
      } else if (k === "kind") {
        const parts = v.split(",");
        if (parts.length === 0 || parts.length > ACTIVITY_KINDS.size) return false;
        if (!parts.every((p) => ACTIVITY_KINDS.has(p))) return false;
      } else if (k === "job") {
        if (!JOB_ID_RE.test(v)) return false;
      } else if (k === "errors") {
        if (v !== "true" && v !== "false" && v !== "1" && v !== "0") return false;
      } else {
        return false;
      }
    }
    return true;
  }
  return false;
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

function isPlaintextExempt(method, rawPath, body, hasBody = body !== undefined) {
  const m = String(method || "GET").toUpperCase();
  if (m === "GET" || m === "HEAD") {
    // Reject nonempty serialized bodies on reads (including non-object JSON) before granting exemption.
    if (hasBody || body !== undefined) return false;
    return isMetadataReadRequest(rawPath);
  }
  const parsed = parseStrictPathAndQuery(rawPath);
  if (!parsed || !isPlainObject(body)) return false;
  const { cleanPath, params } = parsed;
  if (m === "POST" && cleanPath === "/v1/pair") {
    if (Object.prototype.hasOwnProperty.call(body, "link_code")) {
      if (!isValidLegacyCode(body.link_code)) {
        throw new ClientError("invalid_args", "link code must be 8 characters A-Z or 2-9");
      }
      return false;
    }
    if (params !== null) return false;
    if (Object.prototype.hasOwnProperty.call(body, "agent_name")) {
      return false;
    }
    return isValidPrivatePairBody(body);
  }
  if (params !== null) return false;
  if (m === "POST" && DEV_CMD_RE.test(cleanPath)) {
    if (!onlyAllowedKeys(body, CMD_ENVELOPE_KEYS)) return false;
    if (typeof body.name !== "string" || !body.name) return false;
    const hasArgs = Object.prototype.hasOwnProperty.call(body, "args");
    if (hasArgs && !isPlainObject(body.args)) return false;
    const args = hasArgs ? body.args : undefined;
    if (args && Object.prototype.hasOwnProperty.call(args, "sealed")) {
      if (!PRIVATE_SEALED_COMMANDS.has(body.name) || !isValidSealedBlob(args.sealed)) return false;
      if (body.name === "ask") {
        if (!onlyAllowedKeys(args, SEALED_ASK_KEYS)) return false;
        if (Object.prototype.hasOwnProperty.call(args, "timeout_s") && !isIntInRange(args.timeout_s, 1, 120)) {
          return false;
        }
        return true;
      }
      return onlyAllowedKeys(args, SEALED_ONLY_KEYS);
    }
    return isValidUnsealedMetadataCmd(body.name, args);
  }
  if (m === "POST" && DEV_ASK_RE.test(cleanPath)) {
    if (!onlyAllowedKeys(body, SEALED_ASK_KEYS)) return false;
    if (!isValidSealedBlob(body.sealed)) return false;
    if (Object.prototype.hasOwnProperty.call(body, "timeout_s") && !isIntInRange(body.timeout_s, 1, 120)) {
      return false;
    }
    return true;
  }
  return false;
}

// Single outbound choke point before any fetch goes out.
// Refuses any request that can carry plaintext content or legacy pair codes when
// the target device, token, or kid relates to any saved private material (intact or orphaned).
function guardPlaintextRequest({
  method = "GET",
  path = "",
  body = undefined,
  hasBody = body !== undefined,
  deviceId = "",
  token = "",
  guardDevice = "",
  guardToken = "",
  guardKid = "",
  env = process.env,
}) {
  const rawPath = String(path);
  const cleanPath = rawPath.split(/[?#]/, 1)[0];
  if (isPlaintextExempt(method, rawPath, body, hasBody)) return;
  let records;
  try {
    records = scanPrivateMaterial(linksDir(env));
  } catch (err) {
    throw new ClientError("private_guard", `refusing unsealed ${method} ${cleanPath}: cannot scan private links: ${err?.message || err}`);
  }
  const devices = new Set();
  if (deviceId) devices.add(deviceId);
  if (guardDevice) devices.add(guardDevice);
  const pathDev = deviceFromRelayPath(cleanPath);
  if (pathDev) devices.add(pathDev);
  if (body && typeof body === "object" && typeof body.device_id === "string" && body.device_id) {
    devices.add(body.device_id);
  }
  const tokens = new Set();
  if (token) tokens.add(token);
  if (guardToken) tokens.add(guardToken);
  const kids = new Set();
  if (guardKid) kids.add(guardKid);

  for (const rec of records) {
    for (const tok of tokens) {
      if (recordMatchesToken(rec, tok)) {
        throw new ClientError("private_guard", `refusing unsealed ${method} ${cleanPath}: token matches private material ${rec.stem}`);
      }
    }
    for (const k of kids) {
      if (recordMatchesKid(rec, k)) {
        throw new ClientError("private_guard", `refusing unsealed ${method} ${cleanPath}: kid matches private material ${rec.stem}`);
      }
    }
    for (const dev of devices) {
      if (recordMatchesDevice(rec, dev)) {
        throw new ClientError("private_guard", `refusing unsealed ${method} ${cleanPath}: target matches private material ${rec.stem}`);
      }
    }
  }
}

export async function relayJson(
  fetchImpl,
  relay,
  path,
  {
    method = "GET",
    token = "",
    body = undefined,
    timeoutMs = 15_000,
    deviceId = "",
    guardDevice = "",
    guardToken = "",
    guardKid = "",
    userAgent = "",
    signal = undefined,
    env = process.env,
  } = {},
) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  const base = canonicalizeRelayUrl(relay);
  if (deviceId) validateDeviceId(deviceId);
  if (guardDevice) validateDeviceId(guardDevice);
  if (token) validateToken(token);
  if (guardToken) validateToken(guardToken);
  if (guardKid) validateKid(guardKid);
  // Serialize once BEFORE guarding so guard and fetch inspect identical bytes (no TOCTOU, covers non-object JSON).
  const serializedBody = body !== undefined ? JSON.stringify(body) : undefined;
  const hasBody = body !== undefined || (serializedBody !== undefined && serializedBody.length > 0);
  let inspectedBody = undefined;
  if (serializedBody !== undefined) {
    try {
      inspectedBody = JSON.parse(serializedBody);
    } catch {
      inspectedBody = undefined;
    }
  }
  guardPlaintextRequest({ method, path, body: inspectedBody, hasBody, deviceId, token, guardDevice, guardToken, guardKid, env });
  const upperMethod = String(method || "GET").toUpperCase();
  if ((upperMethod === "GET" || upperMethod === "HEAD") && hasBody) {
    throw new ClientError("invalid_args", `${upperMethod} ${path} must not carry a request body`);
  }
  const headers = {};
  if (serializedBody !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  if (userAgent) headers["user-agent"] = userAgent;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const res = await doFetch(`${base}${path}`, {
      method,
      headers,
      body: serializedBody,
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
      if (!timedOut && signal && signal.aborted) {
        throw new ClientError("aborted", "relay request aborted");
      }
      throw new ClientError("timeout", "relay request timed out");
    }
    throw new ClientError("network_error", err?.message || "network error");
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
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
  validateDeviceId(deviceId);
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
  token = "",
  kid = "",
  env = process.env,
  fetchImpl = globalThis.fetch,
  warn = (msg) => process.stderr.write(`${msg}\n`),
  onCode = null,
  initialWaitS = 0,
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
  const effectiveDevice = deviceId || env.MOLTY_DEVICE || "";
  const effectiveToken = token || env.MOLTY_TOKEN || "";
  const effectiveKid = kid || env.MOLTY_KID || "";
  validateDeviceId(effectiveDevice);
  if (effectiveToken) validateToken(effectiveToken);
  if (effectiveKid) validateKid(effectiveKid);
  const base = normalizeRelay(relay);
  const reqBody = { device_id: effectiveDevice, link_code: code, agent_name: name, wait_s: initialWaitS };
  guardPlaintextRequest({
    method: "POST",
    path: "/v1/pair",
    body: reqBody,
    deviceId: effectiveDevice,
    guardDevice: effectiveDevice,
    guardToken: effectiveToken,
    guardKid: effectiveKid,
    env,
  });
  warn("this Molty is not private");
  const deadline = now() + timeoutMs;
  let res = await relayJson(fetchImpl, base, "/v1/pair", {
    method: "POST",
    body: reqBody,
    timeoutMs: 15_000,
    deviceId: effectiveDevice,
    guardDevice: effectiveDevice,
    guardToken: effectiveToken,
    guardKid: effectiveKid,
    env,
  });
  let body = res.json || {};
  let pairId = body.pair_id;
  let shownCode = "";
  const emitCode = (b) => {
    if (!shownCode && typeof b.code === "string" && b.code) {
      shownCode = b.code;
      if (typeof onCode === "function") onCode(b.code);
    }
  };
  if (res.ok && body.status === "pending") emitCode(body);
  while (res.ok && body.status === "pending") {
    if (now() >= deadline) throw new ClientError("timeout", "legacy pairing timed out");
    if (!pairId) throw new ClientError("bad_response", "relay returned pending without pair_id");
    if (pollDelayMs > 0) await sleep(pollDelayMs);
    res = await relayJson(fetchImpl, base, "/v1/pair", {
      method: "POST",
      body: { device_id: effectiveDevice, pair_id: pairId, wait_s: DEFAULT_POLL_WAIT_S },
      timeoutMs: 15_000,
      deviceId: effectiveDevice,
      guardDevice: effectiveDevice,
      guardToken: effectiveToken,
      guardKid: effectiveKid,
      env,
    });
    body = res.json || {};
    if (body.pair_id) pairId = body.pair_id;
    if (res.ok && body.status === "pending") emitCode(body);
  }
  if (!res.ok || (body.status && body.status !== "approved") || typeof body.agent_token !== "string") {
    throw new ClientError(body.error || body.status || `http_${res.status}`, body.message || body.error || "legacy pairing failed");
  }
  return {
    ok: true,
    private: false,
    device_id: body.device_id || effectiveDevice,
    agent_token: body.agent_token,
    api_version: body.api_version,
    ...(shownCode ? { code: shownCode } : {}),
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
  validateDeviceId(decoded.device_id);
  validateToken(token);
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

const DEFAULT_PKG_RAW = "https://raw.githubusercontent.com/apresmoi/molty.uno/main/";

/** Public package catalog lookup (no credentials, never touches relay). */
export async function readPackageEntry(
  pkgId,
  { indexUrl = process.env.MOLTY_PKG_INDEX ?? `${DEFAULT_PKG_RAW}packages/index.json`, rawBase = DEFAULT_PKG_RAW, fetchImpl = globalThis.fetch } = {},
) {
  let index;
  if (/^https?:\/\//.test(indexUrl)) {
    const res = await fetchImpl(indexUrl, { redirect: "manual" });
    if (!res.ok) throw new ClientError(`http_${res.status}`, `package index fetch failed (${res.status})`);
    index = await res.json();
  } else {
    index = JSON.parse(readFileSync(indexUrl, "utf8"));
  }
  const e = index && typeof index === "object" ? index[pkgId] : null;
  if (!e) throw new ClientError("not_found", `no ${pkgId} in ${indexUrl}`);
  const root = /^https?:\/\//.test(indexUrl) ? new URL("..", indexUrl).href : rawBase;
  return { id: pkgId, url: root + e.path, sha256: e.sha256, size: e.size, name: e.name, version: e.version };
}

/**
 * Shared guarded relay transport for companion skills (astro, atlas, rhythm, waves, skill-maker).
 * Resolves credentials via resolveTarget() and refuses unsupported private-mode operations locally
 * with zero outbound HTTP calls.
 */
export function createSkillSession({
  userAgent = "molty-skill",
  env = process.env,
  fetchImpl = globalThis.fetch,
  bufferInbox = true,
} = {}) {
  let cachedTarget = null;
  let privateClient = null;
  const inbox = [];

  function target() {
    if (!cachedTarget) {
      const t = resolveTarget({ env });
      if (!t.device || !t.token) {
        throw new ClientError("not_paired", "pair with the molty skill first (scripts/pair.sh <DEVICE> <CODE|INVITE>)");
      }
      cachedTarget = { ...t, relay: normalizeRelay(t.relay) };
    }
    return cachedTarget;
  }

  function assertCommandSupported(name, args = {}) {
    const t = target();
    if (!t.privateLink) return t;
    if (name === "say" || name === "show") return t;
    if (isValidUnsealedMetadataCmd(name, args)) return t;
    throw new ClientError("private_mode", `${name} is not supported on private links`);
  }

  async function send(name, args = {}, { wait = false, signal = undefined } = {}) {
    const t = assertCommandSupported(name, args);
    if (t.privateLink && (name === "say" || name === "show")) {
      privateClient ??= createPrivateClient({ link: t.privateLink, token: t.token, env, fetchImpl });
      const text = args && typeof args.text === "string" ? args.text : "";
      return name === "say" ? privateClient.say(text, args) : privateClient.show(text, args);
    }
    const callBody = t.privateLink ? { name, args } : { name, args, ...(wait ? { wait } : {}) };
    let res = await relayJson(fetchImpl, t.relay, `/v1/devices/${encodeURIComponent(t.device)}/cmd`, {
      method: "POST",
      token: t.token,
      deviceId: t.device,
      body: callBody,
      timeoutMs: 40_000,
      userAgent,
      signal,
      env,
    });
    let out = res.json || {};
    if (bufferInbox && Array.isArray(out.events)) inbox.push(...out.events);
    for (let i = 0; i < 40 && out.ok && ["pending", "queued", "running"].includes(out.result?.status); i++) {
      const jobRes = await relayJson(fetchImpl, t.relay, `/v1/jobs/${encodeURIComponent(out.result.job)}?wait_s=8`, {
        method: "GET",
        token: t.token,
        deviceId: t.device,
        timeoutMs: 40_000,
        userAgent,
        signal,
        env,
      });
      const job = jobRes.json || {};
      if (bufferInbox && Array.isArray(job.events)) inbox.push(...job.events);
      out = job.status === "done"
        ? { ok: true, result: job.result ?? {} }
        : job.status === "failed"
          ? { ok: false, error: job.error, message: job.detail }
          : { ok: true, result: job };
    }
    if (!out.ok) {
      throw new ClientError(out.error || `http_${res.status}`, `${name}: ${out.error}${out.message ? ` (${out.message})` : ""}`);
    }
    return out.result;
  }

  async function pollEvents({ waitS = 25, since = "", signal = undefined } = {}) {
    const t = target();
    const clampedWait = Math.max(0, Math.min(25, Math.floor(Number(waitS) || 0)));
    const q = since ? `?wait_s=${clampedWait}&since=${encodeURIComponent(since)}` : `?wait_s=${clampedWait}`;
    const res = await relayJson(fetchImpl, t.relay, `/v1/devices/${encodeURIComponent(t.device)}/events${q}`, {
      method: "GET",
      token: t.token,
      deviceId: t.device,
      timeoutMs: (clampedWait + 15) * 1000,
      userAgent,
      signal,
      env,
    });
    const out = res.json || {};
    if (bufferInbox && Array.isArray(out.events)) inbox.push(...out.events);
    return out;
  }

  return Object.freeze({
    inbox,
    target,
    assertCommandSupported,
    send,
    pollEvents,
  });
}
