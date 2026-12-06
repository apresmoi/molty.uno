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
  constructor(code, message) {
    super(message || code);
    this.name = "ClientError";
    this.code = code;
  }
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

export function resolvePrivateLink(opts = {}) {
  const env = opts.env || process.env;
  const deviceId = opts.deviceId || env.MOLTY_DEVICE || "";
  const kid = opts.kid || env.MOLTY_KID || "";
  const all = listPrivateLinks({ env });
  const filtered = all.filter((e) => {
    if (deviceId && e.link.device_id !== deviceId) return false;
    if (kid && e.link.kid !== kid) return false;
    return true;
  });
  if (filtered.length === 0) return null;
  return filtered[0];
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

async function relayJson(fetchImpl, relay, path, { method = "GET", token = "", body = undefined, timeoutMs = 15_000 } = {}) {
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
  fetchImpl = globalThis.fetch,
  warn = (msg) => process.stderr.write(`${msg}\n`),
  now = () => Date.now(),
  pollDelayMs = 100,
  timeoutMs = DEFAULT_PAIR_TIMEOUT_MS,
}) {
  const base = normalizeRelay(relay);
  warn("this Molty is not private");
  const deadline = now() + timeoutMs;
  let res = await relayJson(fetchImpl, base, "/v1/pair", {
    method: "POST",
    body: { device_id: deviceId, link_code: code, agent_name: name, wait_s: DEFAULT_POLL_WAIT_S },
    timeoutMs: 15_000,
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
        },
      );
    } catch (err) {
      throw new ClientError("outcome_unknown", `request may have reached Molty: ${err.message}`);
    }
    const body = res.json || {};
    if (!res.ok || body.ok === false) {
      const code = body.error || `http_${res.status}`;
      // Relay or board returned an unsealed error after the mutation was sent.
      // Never reseal on stale_session or transport ambiguity!
      if (code === "stale_session") {
        invalidateSc();
        throw new ClientError("outcome_unknown", "session rolled or relay claimed stale_session; refusing to reseal mutation");
      }
      if (code === "unknown_key" || code === "unauthorized" || res.status === 401 || res.status === 403) {
        throw new ClientError("unknown_key", "slot revoked or unauthorized");
      }
      if (code === "busy" || code === "offline") {
        throw new ClientError(code, body.message || code);
      }
      throw new ClientError("outcome_unknown", body.message || code);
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
    const opened = req.acceptReply("show", sealedReply);
    if (!opened.terminal) {
      throw new ClientError("bad_seal", "expected terminal result for show");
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

  async function ask({ options, title = undefined, timeoutMs = 60_000, wait = true, deadlineMs = undefined }) {
    const cmdArgs = { options, timeout_ms: timeoutMs };
    if (title !== undefined && title !== "") cmdArgs.title = title;
    const timeoutS = Math.min(120, Math.max(5, Math.ceil(timeoutMs / 1000)));
    const { req, body, result } = await sendSealedMutation("ask", cmdArgs, {
      extraArgs: { timeout_s: timeoutS },
    });

    // Check immediate sealed reply on the command response (either ack or terminal error like replay/busy).
    const immediateSealed = result?.sealed || body?.ack_sealed || body?.sealed;
    let acked = false;
    if (typeof immediateSealed === "string") {
      const opened = req.acceptReply("ask", immediateSealed);
      if (opened.terminal) {
        const errCode = opened.data.error || "device_error";
        if (errCode === "replay") {
          throw new ClientError("replay", "Molty took it before; its result was lost");
        }
        throw new ClientError(errCode, errCode);
      }
      if (opened.accepted) acked = true;
    }

    if (!wait) {
      return { ok: true, private: true, pending: true, acked, rid: req.rid, job: body.job || result?.job };
    }

    const totalDeadline = now() + (deadlineMs ?? (timeoutMs + 15_000));
    let since = "";
    const extraEvents = [];
    while (now() < totalDeadline) {
      const remS = Math.max(1, Math.min(eventsWaitS, Math.ceil((totalDeadline - now()) / 1000)));
      const q = since ? `?since=${encodeURIComponent(since)}&wait_s=${remS}` : `?wait_s=${remS}`;
      let evRes;
      try {
        evRes = await relayJson(
          fetchImpl,
          relay,
          `/v1/devices/${encodeURIComponent(decoded.device_id)}/events${q}`,
          { method: "GET", token, timeoutMs: (remS + 5) * 1000 },
        );
      } catch (err) {
        if (now() >= totalDeadline) break;
        if (pollDelayMs > 0) await sleep(pollDelayMs);
        continue;
      }
      if (evRes.status === 401 || evRes.status === 403) {
        throw new ClientError("unknown_key", "slot revoked or unauthorized");
      }
      if (!evRes.ok) {
        if (pollDelayMs > 0) await sleep(pollDelayMs);
        continue;
      }
      const evBody = evRes.json || {};
      if (typeof evBody.next === "string" && evBody.next) since = evBody.next;
      const events = Array.isArray(evBody.events) ? evBody.events : [];
      for (const ev of events) {
        const blob = ev?.data?.sealed;
        const evName = ev?.type;
        if (typeof blob !== "string" || typeof evName !== "string") continue;
        // Try opening against our rid. Blobs for other asks or other slots fail AEAD and are skipped.
        try {
          const out = req.acceptReply(evName, blob);
          if (out.accepted && out.terminal) {
            return {
              ok: true,
              private: true,
              rid: req.rid,
              index: out.data.index ?? null,
              label: out.data.label ?? null,
              reason: out.data.reason ?? null,
              events: extraEvents,
            };
          }
          // Duplicate or non-terminal acks are ignored cleanly; never complete on ack!
        } catch (err) {
          if (err instanceof SealError) {
            // Either belongs to a different rid, tampered, or non-terminal event type: ignore and keep waiting.
            continue;
          }
          throw err;
        }
      }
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
    ask,
  });
}
