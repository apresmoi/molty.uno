import { BodyTooLarge, readBody } from "./body.js";
// REST surface (docs/AGENT-LINK.md "REST envelopes"). Fetch-API only.
// Every route is declared in REST_ROUTES and dispatched through the single central
// dispatchRest loop, which enforces REST_ROUTE_POLICY automatically
// before invoking any handler.

import { type ActivityOwnerRequest, type Inbox, type JobView, type Outcome, type RelayBackend, type VoiceOwnerRequest, bearer, jobDevice, tokenDevice } from "../core/api.js";
import { TALK_BUDGET_MS } from "../core/commands.js";
import { INBOX_LIMITS, seqOf } from "../core/events.js";
import { DEVICE_ID_RE, findMisplacedInvite, isRecord } from "../core/protocol.js";
import { inviteIdFromSecret } from "../core/crypto.js";
import { enforceCentralPrivatePolicy, requireRestRoutePolicy, type SurfaceClass } from "../core/private-policy.js";

const STATUS: Record<string, number> = {
  unauthorized: 401,
  forbidden: 403,
  voice_box_offline: 503,
  voice_off: 409,
  invalid_args: 400,
  unknown_command: 400,
  bad_request: 400,
  not_found: 404,
  bad_link_code: 403,
  rejected: 403,
  timeout: 408,
  device_offline: 409,
  audio_busy: 409,
  turn_claimed: 409,
  human_speaking: 409,
  turn_closed: 409,
  rate_limited: 429,
  too_large: 413,
  unsupported: 409,
  no_motor: 409,
  listening: 409,
  firmware_too_old: 409,
  no_build: 409,
  no_checksum: 409,
  unknown_version: 409,
  release_unavailable: 503,
  catalog_unavailable: 503,
  pair_busy: 409,
  device_timeout: 504,
  playback_timeout: 504,
  too_many_polls: 429,
  conflict: 409,
  cancelled: 499,
  private_mode: 409,
  e2e_required: 409,
  bad_seal: 400,
  replay: 409,
  stale_session: 409,
  not_owner: 403,
  unknown_key: 403,
  bad_invite: 403,
  invite_used: 409,
  invite_expired: 409,
  slots_full: 409,
  downgrade: 409,
  internal: 500,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const inboxExtra = (inbox?: Inbox) => (inbox && inbox.events.length ? { events: inbox.events, ...(inbox.more ? { more_events: true } : {}) } : {});

function failure(out: { error: string; message?: string; details?: Record<string, unknown>; inbox?: Inbox }, rideAlong: Record<string, unknown> = {}) {
  // Unknown codes are device-reported errors (e.g. mic_busy): 502.
  return json({ ok: false, error: out.error, ...(out.message ? { message: out.message } : {}), ...(out.details ?? {}), ...inboxExtra(out.inbox), ...rideAlong }, STATUS[out.error] ?? 502);
}

function decodeSegment(encoded: string): string {
  try { return decodeURIComponent(encoded); }
  catch { return ""; }
}

type RideAlong = Pick<Outcome, "inbox" | "fw_notice">;

async function body(request: Request): Promise<Record<string, unknown> | undefined> {
  const text = await readBody(request, 64 * 1024);
  try {
    const v: unknown = text ? JSON.parse(text) : {};
    return isRecord(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Two outcomes' ride-alongs as one (events concatenated, the later notices). */
function merged(a: RideAlong, b: RideAlong): RideAlong {
  const events = [...(a.inbox?.events ?? []), ...(b.inbox?.events ?? [])];
  const inbox: Inbox | undefined = events.length ? { events, more: !!(a.inbox?.more || b.inbox?.more), now: Math.max(a.inbox?.now ?? 0, b.inbox?.now ?? 0) } : undefined;
  return { inbox, fw_notice: b.fw_notice ?? a.fw_notice };
}

/**
 * A waited job as a REST reply: done -> 200 result, failed -> error, still running -> 202 pending.
 * `ride` is what the starting call already consumed (events marked read, firmware notice marked
 * seen): it reaches the caller on EVERY outcome, failures included, or it is lost for good.
 */
function jobResponse(
  out: Outcome<JobView>,
  ride: RideAlong,
  extra: (o: RideAlong) => Record<string, unknown>,
): Response {
  const all = extra(merged(ride, out));
  if (!out.ok) return failure({ error: out.error, message: out.message }, all);
  const j = out.result;
  if (j.status === "failed") return failure({ error: j.error ?? "failed", message: typeof j.detail === "string" ? j.detail : `job ${j.job} failed` }, all);
  if (j.status === "done") return json({ ok: true, result: { ...(j.result ?? {}), job: j.job, status: "done" }, ...all });
  return json({ ok: true, result: { job: j.job, status: "pending", state: j.status, ...(j.phase ? { phase: j.phase } : {}) }, ...all }, 202);
}

// The setup console runs on the device's own origin (http://<molty>), so owner routes answer CORS.
const OWNER_CORS = {
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, x-molty-owner-key",
  "access-control-max-age": "86400",
};

function ownerCors(response: Response): Response {
  for (const [k, v] of Object.entries(OWNER_CORS)) response.headers.set(k, v);
  return response;
}

/** The activity query params, raw (core/activity.ts parses and checks them). */
function queryParams(url: URL): Record<string, unknown> {
  const q: Record<string, unknown> = {};
  for (const k of ["since", "limit", "agent", "kind", "job", "errors"]) {
    const v = url.searchParams.get(k);
    if (v !== null) q[k] = v;
  }
  return q;
}

async function rejectMisplacedInvite(value: unknown, devId: string | undefined, backend: RelayBackend): Promise<Response | undefined> {
  const leaked = findMisplacedInvite(value);
  if (!leaked) return undefined;
  if (devId && DEVICE_ID_RE.test(devId)) {
    const invId = await inviteIdFromSecret(leaked);
    if (invId) await backend.device(devId).burnInvite?.(invId);
  }
  return failure({ error: "bad_invite", message: "never send an Invite secret to the relay" });
}

interface RouteCtx {
  request: Request;
  url: URL;
  match: RegExpExecArray | null;
  token: string | undefined;
  backend: RelayBackend;
  invite?: (id: string) => Promise<boolean>;
  extra: (out: RideAlong) => Record<string, unknown>;
  failed: (out: { error: string; message?: string; details?: Record<string, unknown> } & RideAlong) => Response;
  surfaceClass: SurfaceClass;
}

interface RestRouteDef {
  /** All canonical policy keys served by this route definition (for exhaustiveness checks). */
  policyKeys: readonly string[];
  methods: readonly string[];
  ownerCors?: boolean;
  match: (path: string) => RegExpExecArray | null;
  routeKey: (method: string, match: RegExpExecArray) => string;
  handle: (ctx: RouteCtx) => Promise<Response>;
}

const exactMatch = (literal: string) => {
  const re = new RegExp(`^${literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  return (path: string) => re.exec(path);
};

const REST_ROUTES: readonly RestRouteDef[] = [
  {
    policyKeys: ["POST /v1/pair"],
    methods: ["POST"],
    match: exactMatch("/v1/pair"),
    routeKey: () => "POST /v1/pair",
    async handle({ request, backend, invite, failed }) {
      const b = await body(request);
      if (!b) return failure({ error: "bad_request", message: "body must be a JSON object" });
      const devId = typeof b.device_id === "string" && DEVICE_ID_RE.test(b.device_id) ? b.device_id : undefined;
      const invReject = await rejectMisplacedInvite(b, devId, backend);
      if (invReject) return invReject;
      if (typeof b.device_id !== "string" || !DEVICE_ID_RE.test(b.device_id)) return failure({ error: "invalid_args", message: "invalid Molty device_id" });
      let waitMs: number | undefined;
      if (b.wait_s !== undefined) {
        if (!Number.isInteger(b.wait_s) || (b.wait_s as number) < 0 || (b.wait_s as number) > 120) return failure({ error: "invalid_args", message: "wait_s must be 0..120" });
        waitMs = (b.wait_s as number) * 1000;
      }
      if (b.pair_id === undefined && invite && !(await invite(b.device_id))) return failure({ error: "rate_limited" });
      const out = await backend.device(b.device_id).pair({
        device_id: b.device_id,
        link_code: b.link_code as string | undefined,
        invite_id: b.invite_id as string | undefined,
        m1: b.m1 as string | undefined,
        confirm: b.confirm as string | undefined,
        agent_name: b.agent_name as string | undefined,
        pair_id: b.pair_id as string | undefined,
        wait_ms: waitMs,
        ...(b.role !== undefined ? { role: b.role as "agent" | "voice" } : {}),
      });
      if (!out.ok) return failed(out);
      if (out.result.status === "approved") {
        const { agent_token, device_id, agent_name, code, kid, receipt, api_version, role } = out.result;
        return json({
          ok: true,
          agent_token,
          device_id,
          agent_name,
          ...(code !== undefined ? { code } : {}),
          ...(kid !== undefined ? { kid } : {}),
          ...(receipt !== undefined ? { receipt } : {}),
          api_version,
          ...(role ? { role } : {}),
        });
      }
      return json({ ok: true, ...out.result }, 202);
    },
  },
  {
    policyKeys: ["POST /v1/devices/:id/cmd"],
    methods: ["POST"],
    match: (p) => /^\/v1\/devices\/([^/]+)\/cmd$/.exec(p),
    routeKey: () => "POST /v1/devices/:id/cmd",
    async handle({ request, match, token, backend, extra, failed }) {
      const id = decodeSegment(match![1]);
      if (!DEVICE_ID_RE.test(id)) return failure({ error: "not_found" });
      if (tokenDevice(token) !== id) return failure({ error: "unauthorized" });
      const b = await body(request);
      if (!b) return failure({ error: "bad_request", message: "body must be a JSON object" });
      const invReject = await rejectMisplacedInvite(b, id, backend);
      if (invReject) return invReject;
      if (b.wait !== undefined && typeof b.wait !== "boolean") return failure({ error: "invalid_args", message: "wait must be a boolean" });
      if (b.sealed !== undefined && b.args !== undefined) return failure({ error: "invalid_args", message: "provide either sealed or args, not both" });
      const api = backend.device(id);
      const t0 = Date.now();
      const cmdArgs = b.sealed !== undefined ? { sealed: b.sealed } : b.args;
      const out: Outcome = await api.command(token!, b.name as string, cmdArgs);
      if (!out.ok) return failed(out);
      if (b.sealed !== undefined || b.wait !== true || (b.name !== "say" && b.name !== "listen" && b.name !== "pkg.install")) return json({ ok: true, result: out.result, ...extra(out) });
      const waited = await api.job(token!, out.result.job as string, Math.max(0, TALK_BUDGET_MS - (Date.now() - t0)));
      if (!waited.ok && (waited.error === "too_many_polls" || waited.error === "rate_limited")) {
        return json({ ok: true, result: { job: out.result.job, status: "pending" }, ...extra(out) }, 202);
      }
      return jobResponse(waited, out, extra);
    },
  },
  {
    policyKeys: [
      "POST /v1/devices/:id/talk",
      "POST /v1/devices/:id/ask",
      "POST /v1/devices/:id/draft",
      "POST /v1/devices/:id/react",
    ],
    methods: ["POST"],
    match: (p) => /^\/v1\/devices\/([^/]+)\/(talk|ask|draft|react)$/.exec(p),
    routeKey: (_m, match) => `POST /v1/devices/:id/${match[2]}`,
    async handle({ request, match, token, backend, extra, failed }) {
      const id = decodeSegment(match![1]);
      if (!DEVICE_ID_RE.test(id)) return failure({ error: "not_found" });
      if (tokenDevice(token) !== id) return failure({ error: "unauthorized" });
      const b = await body(request);
      if (!b) return failure({ error: "bad_request", message: "body must be a JSON object" });
      const invReject = await rejectMisplacedInvite(b, id, backend);
      if (invReject) return invReject;
      const api = backend.device(id);
      const verb = match![2];
      const out = await (verb === "ask" ? api.ask(token!, b) : verb === "draft" ? api.draft(token!, b) : verb === "react" ? api.react(token!, b) : api.talk(token!, b));
      if (!out.ok) return failed(out);
      return json({ ok: true, result: out.result, ...extra(out) }, out.result.status === "pending" ? 202 : 200);
    },
  },
  {
    policyKeys: ["GET /v1/devices/:id/updates"],
    methods: ["GET"],
    match: (p) => /^\/v1\/devices\/([^/]+)\/updates$/.exec(p),
    routeKey: () => "GET /v1/devices/:id/updates",
    async handle({ match, token, backend, extra, failed }) {
      const id = decodeSegment(match![1]);
      if (!DEVICE_ID_RE.test(id)) return failure({ error: "not_found" });
      if (tokenDevice(token) !== id) return failure({ error: "unauthorized" });
      const out = await backend.device(id).updates(token!);
      if (!out.ok) return failed(out);
      return json({ ok: true, result: out.result, ...extra(out) }, out.result.status === "pending" ? 202 : 200);
    },
  },
  {
    policyKeys: ["POST /v1/devices/:id/update"],
    methods: ["POST"],
    match: (p) => /^\/v1\/devices\/([^/]+)\/update$/.exec(p),
    routeKey: () => "POST /v1/devices/:id/update",
    async handle({ request, match, token, backend, extra, failed }) {
      const id = decodeSegment(match![1]);
      if (!DEVICE_ID_RE.test(id)) return failure({ error: "not_found" });
      if (tokenDevice(token) !== id) return failure({ error: "unauthorized" });
      const b = await body(request);
      if (!b) return failure({ error: "bad_request", message: "body must be a JSON object (empty: {})" });
      const invReject = await rejectMisplacedInvite(b, id, backend);
      if (invReject) return invReject;
      const out = await backend.device(id).update(token!, b);
      if (!out.ok) return failed(out);
      return json({ ok: true, result: out.result, ...extra(out) }, out.result.status === "pending" ? 202 : 200);
    },
  },
  {
    policyKeys: [
      "GET /v1/devices/:id/phrases",
      "POST /v1/devices/:id/phrases",
      "PUT /v1/devices/:id/phrases",
      "DELETE /v1/devices/:id/phrases",
    ],
    methods: ["GET", "POST", "PUT", "DELETE"],
    match: (p) => /^\/v1\/devices\/([^/]+)\/phrases$/.exec(p),
    routeKey: (method) => `${method} /v1/devices/:id/phrases`,
    async handle({ request, url, match, token, backend, extra, failed }) {
      const id = decodeSegment(match![1]);
      if (!DEVICE_ID_RE.test(id)) return failure({ error: "not_found" });
      if (tokenDevice(token) !== id) return failure({ error: "unauthorized" });
      let req: Record<string, unknown>;
      if (request.method === "GET") req = { action: "list" };
      else if (request.method === "POST" || request.method === "PUT") {
        const b = await body(request);
        if (!b) return failure({ error: "bad_request", message: "body must be a JSON object: {phrases:[{id, text}]}" });
        const invReject = await rejectMisplacedInvite(b, id, backend);
        if (invReject) return invReject;
        req = { action: "set", ...b };
      } else {
        const ids = (url.searchParams.get("id") ?? "").split(",").filter(Boolean);
        const invReject = await rejectMisplacedInvite(ids, id, backend);
        if (invReject) return invReject;
        req = { action: "delete", ids };
      }
      const out = await backend.device(id).phrases(token!, req);
      return out.ok ? json({ ok: true, result: out.result, ...extra(out) }) : failed(out);
    },
  },
  {
    policyKeys: ["GET /v1/devices/:id/events"],
    methods: ["GET"],
    match: (p) => /^\/v1\/devices\/([^/]+)\/events$/.exec(p),
    routeKey: () => "GET /v1/devices/:id/events",
    async handle({ request, url, match, token, backend, extra, failed }) {
      const id = decodeSegment(match![1]);
      if (!DEVICE_ID_RE.test(id)) return failure({ error: "not_found" });
      if (tokenDevice(token) !== id) return failure({ error: "unauthorized" });
      const w = url.searchParams.get("wait_s");
      const waitS = w === null ? 0 : Number(w);
      if (!Number.isInteger(waitS) || waitS < 0 || waitS > INBOX_LIMITS.restWaitS) return failure({ error: "invalid_args", message: `wait_s must be 0..${INBOX_LIMITS.restWaitS}` });
      const sinceRaw = url.searchParams.get("since");
      const invReject = await rejectMisplacedInvite(sinceRaw, id, backend);
      if (invReject) return invReject;
      const since = sinceRaw === null || sinceRaw === "" ? undefined : seqOf(sinceRaw);
      if (sinceRaw && since === undefined) return failure({ error: "invalid_args", message: "since must be an event id like e41" });
      const out = await backend.device(id).events(token!, { since, wait_ms: waitS * 1000, signal: request.signal });
      return out.ok ? json({ ok: true, ...out.result, ...extra(out) }) : failed(out);
    },
  },
  {
    policyKeys: ["GET /v1/webhook", "PUT /v1/webhook", "DELETE /v1/webhook"],
    methods: ["GET", "PUT", "DELETE"],
    match: exactMatch("/v1/webhook"),
    routeKey: (method) => `${method} /v1/webhook`,
    async handle({ request, token, backend, extra, failed }) {
      const dev = tokenDevice(token);
      if (!dev) return failure({ error: "unauthorized" });
      let out: Outcome;
      if (request.method === "GET") out = await backend.device(dev).webhook(token!, { action: "get" });
      else if (request.method === "DELETE") out = await backend.device(dev).webhook(token!, { action: "delete" });
      else {
        const b = await body(request);
        if (!b) return failure({ error: "bad_request", message: "body must be a JSON object" });
        const invReject = await rejectMisplacedInvite(b, dev, backend);
        if (invReject) return invReject;
        out = await backend.device(dev).webhook(token!, { action: "set", spec: b });
      }
      return out.ok ? json({ ok: true, result: out.result, ...extra(out) }) : failed(out);
    },
  },
  {
    policyKeys: ["GET /v1/notes", "PUT /v1/notes", "DELETE /v1/notes"],
    methods: ["GET", "PUT", "DELETE"],
    match: exactMatch("/v1/notes"),
    routeKey: (method) => `${method} /v1/notes`,
    async handle({ request, url, token, backend, extra, failed }) {
      const dev = tokenDevice(token);
      if (!dev) return failure({ error: "unauthorized" });
      const key = url.searchParams.get("key");
      const keyReject = await rejectMisplacedInvite(key, dev, backend);
      if (keyReject) return keyReject;
      let out: Outcome;
      if (request.method === "GET") out = await backend.device(dev).notes(token!, key === null ? { action: "list" } : { action: "get", key });
      else if (request.method === "DELETE") out = await backend.device(dev).notes(token!, { action: "delete", key: key ?? undefined });
      else {
        const b = await body(request);
        if (!b) return failure({ error: "bad_request", message: "body must be a JSON object {key, value}" });
        const invReject = await rejectMisplacedInvite(b, dev, backend);
        if (invReject) return invReject;
        out = await backend.device(dev).notes(token!, { action: "put", key: b.key, value: b.value });
      }
      return out.ok ? json({ ok: true, result: out.result, ...extra(out) }) : failed(out);
    },
  },
  {
    policyKeys: ["GET /v1/devices/:id/agents"],
    methods: ["GET"],
    ownerCors: true,
    match: (p) => /^\/v1\/devices\/([^/]+)\/agents$/.exec(p),
    routeKey: () => "GET /v1/devices/:id/agents",
    async handle({ request, match, backend }) {
      const id = decodeSegment(match![1]);
      if (!DEVICE_ID_RE.test(id)) return failure({ error: "not_found" });
      const api = backend.device(id);
      if (!api.agents) return failure({ error: "not_found" });
      const out = await api.agents(request.headers.get("x-molty-owner-key") ?? "", { action: "list" });
      return out.ok ? json({ ok: true, result: out.result }) : failure(out);
    },
  },
  {
    policyKeys: ["DELETE /v1/devices/:id/agents/:agent"],
    methods: ["DELETE"],
    ownerCors: true,
    match: (p) => /^\/v1\/devices\/([^/]+)\/agents\/([0-9a-f]{64})$/.exec(p),
    routeKey: () => "DELETE /v1/devices/:id/agents/:agent",
    async handle({ request, match, backend }) {
      const id = decodeSegment(match![1]);
      if (!DEVICE_ID_RE.test(id)) return failure({ error: "not_found" });
      const api = backend.device(id);
      if (!api.agents) return failure({ error: "not_found" });
      const out = await api.agents(request.headers.get("x-molty-owner-key") ?? "", { action: "remove", id: match![2] });
      return out.ok ? json({ ok: true, result: out.result }) : failure(out);
    },
  },
  {
    policyKeys: ["GET /v1/devices/:id/speech", "DELETE /v1/devices/:id/speech"],
    methods: ["GET", "DELETE"],
    ownerCors: true,
    match: (p) => /^\/v1\/devices\/([^/]+)\/speech$/.exec(p),
    routeKey: (method) => `${method} /v1/devices/:id/speech`,
    async handle({ request, match, backend }) {
      const id = decodeSegment(match![1]);
      if (!DEVICE_ID_RE.test(id)) return failure({ error: "not_found" });
      const api = backend.device(id);
      if (!api.speechStats) return failure({ error: "not_found" });
      const out = await api.speechStats(request.headers.get("x-molty-owner-key") ?? "", { action: request.method === "GET" ? "get" : "reset" });
      return out.ok ? json({ ok: true, result: out.result }) : failure(out);
    },
  },
  {
    policyKeys: ["GET /v1/devices/:id/voice", "POST /v1/devices/:id/voice", "DELETE /v1/devices/:id/voice"],
    methods: ["GET", "POST", "DELETE"],
    ownerCors: true,
    match: (p) => /^\/v1\/devices\/([^/]+)\/voice$/.exec(p),
    routeKey: (method) => `${method} /v1/devices/:id/voice`,
    async handle({ request, match, backend }) {
      const id = decodeSegment(match![1]);
      if (!DEVICE_ID_RE.test(id)) return failure({ error: "not_found" });
      const ownerKey = request.headers.get("x-molty-owner-key") ?? "";
      let req: VoiceOwnerRequest;
      if (request.method === "GET") req = { action: "get" };
      else if (request.method === "DELETE") req = { action: "unpair" };
      else {
        const b = await body(request);
        if (!b) return failure({ error: "bad_request", message: "body must be a JSON object" });
        req = { action: "set", mode: b.mode, voice: b.voice, reflex: b.reflex, reflex_compare: b.reflex_compare, first_words: b.first_words, liveliness: b.liveliness, front: b.front };
      }
      const api = backend.device(id);
      if (!api.voiceSettings) return failure({ error: "not_found" });
      const out = await api.voiceSettings(ownerKey, req);
      return out.ok ? json({ ok: true, result: out.result }) : failure(out);
    },
  },
  {
    policyKeys: ["GET /v1/devices/:id/activity/audio/:job"],
    methods: ["GET"],
    ownerCors: true,
    match: (p) => /^\/v1\/devices\/([^/]+)\/activity\/audio\/([^/]+)$/.exec(p),
    routeKey: () => "GET /v1/devices/:id/activity/audio/:job",
    async handle({ request, match, backend }) {
      const id = decodeSegment(match![1]);
      const job = decodeSegment(match![2]);
      if (!DEVICE_ID_RE.test(id) || jobDevice(job) !== id) return failure({ error: "not_found" });
      const api = backend.device(id);
      if (!api.ownerAudio) return failure({ error: "not_found" });
      const out = await api.ownerAudio(request.headers.get("x-molty-owner-key") ?? "", job);
      if (!out.ok) return failure(out);
      const name = `${job.replace(/[^A-Za-z0-9_.-]/g, "_")}.wav`;
      return new Response(out.result.wav, { status: 200, headers: { "content-type": "audio/wav", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" } });
    },
  },
  {
    policyKeys: ["GET /v1/devices/:id/activity", "POST /v1/devices/:id/activity"],
    methods: ["GET", "POST"],
    ownerCors: true,
    match: (p) => /^\/v1\/devices\/([^/]+)\/activity$/.exec(p),
    routeKey: (method) => `${method} /v1/devices/:id/activity`,
    async handle({ request, url, match, backend }) {
      const id = decodeSegment(match![1]);
      if (!DEVICE_ID_RE.test(id)) return failure({ error: "not_found" });
      const ownerKey = request.headers.get("x-molty-owner-key") ?? "";
      let req: ActivityOwnerRequest;
      if (request.method === "GET") {
        req = { action: "get", query: queryParams(url) };
      } else {
        const b = await body(request);
        if (!b) return failure({ error: "bad_request", message: "body must be a JSON object" });
        req = { action: "set", transcripts: b.transcripts, keep_audio: b.keep_audio };
      }
      const api = backend.device(id);
      if (!api.ownerActivity) return failure({ error: "not_found" });
      const out = await api.ownerActivity(ownerKey, req);
      return out.ok ? json({ ok: true, result: out.result }) : failure(out);
    },
  },
  {
    policyKeys: ["GET /v1/activity"],
    methods: ["GET"],
    match: exactMatch("/v1/activity"),
    routeKey: () => "GET /v1/activity",
    async handle({ url, token, backend, failed }) {
      const dev = tokenDevice(token);
      if (!dev) return failure({ error: "unauthorized" });
      const q = queryParams(url);
      const invReject = await rejectMisplacedInvite(q, dev, backend);
      if (invReject) return invReject;
      const out = await backend.device(dev).activityLog(token!, q);
      return out.ok ? json({ ok: true, result: out.result }) : failed(out);
    },
  },
  {
    policyKeys: ["GET /v1/jobs/:job"],
    methods: ["GET"],
    match: (p) => /^\/v1\/jobs\/([^/]+)$/.exec(p),
    routeKey: () => "GET /v1/jobs/:job",
    async handle({ url, match, token, backend, extra, failed }) {
      const jobId = decodeSegment(match![1]);
      const dev = jobDevice(jobId);
      if (!dev) return failure({ error: "not_found" });
      if (tokenDevice(token) !== dev) return failure({ error: "unauthorized" });
      const w = url.searchParams.get("wait_s");
      const waitS = w === null ? 0 : Number(w);
      if (!Number.isInteger(waitS) || waitS < 0 || waitS > 8) return failure({ error: "invalid_args", message: "wait_s must be 0..8" });
      const out = await backend.device(dev).job(token!, jobId, waitS * 1000);
      return out.ok ? json({ ...out.result, ...extra(out) }) : failed(out);
    },
  },
  {
    policyKeys: ["DELETE /v1/token"],
    methods: ["DELETE"],
    match: exactMatch("/v1/token"),
    routeKey: () => "DELETE /v1/token",
    async handle({ token, backend, failed }) {
      const dev = tokenDevice(token);
      if (!dev) return failure({ error: "unauthorized" });
      const out = await backend.device(dev).revoke(token!);
      return out.ok ? json({ ok: true, result: out.result }) : failed(out);
    },
  },
];

/** Canonical list of every route key registered in the central REST dispatcher. */
export const REST_DISPATCH_KEYS: readonly string[] = Object.freeze(
  REST_ROUTES.flatMap((r) => [...r.policyKeys]),
);

export async function handleRest(request: Request, backend: RelayBackend, invite?: (id: string) => Promise<boolean>): Promise<Response> {
  try {
    return await dispatchRest(request, backend, invite);
  } catch (e) {
    if (e instanceof BodyTooLarge) {
      return ownerCors(failure({ error: "too_large" }));
    }
    throw e;
  }
}

async function dispatchRest(request: Request, backend: RelayBackend, invite?: (id: string) => Promise<boolean>): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const token = bearer(request.headers.get("authorization"));
  const extra = (out: RideAlong) => ({
    ...inboxExtra(out.inbox),
    ...(out.fw_notice ? { firmware_update: out.fw_notice } : {}),
  });
  // A failed outcome renders its ride-alongs too (events already marked read, firmware notice
  // already marked seen), like MCP's toolResult: dropping them here would lose them for good.
  const failed = (out: { error: string; message?: string; details?: Record<string, unknown> } & RideAlong) => failure(out, extra(out));

  for (const route of REST_ROUTES) {
    const match = route.match(path);
    if (!match) continue;
    if (route.ownerCors && request.method === "OPTIONS") {
      return ownerCors(new Response(null, { status: 204 }));
    }
    if (!route.methods.includes(request.method)) {
      const res = json({ ok: false, error: "method_not_allowed" }, 405);
      return route.ownerCors ? ownerCors(res) : res;
    }
    const routeKey = route.routeKey(request.method, match);
    const surfaceClass = requireRestRoutePolicy(routeKey);
    if (surfaceClass === "plaintext-content" && token) {
      const denied = await enforceCentralPrivatePolicy(surfaceClass, token, backend);
      if (denied) {
        const res = failure({ error: denied.error, message: denied.message });
        return route.ownerCors ? ownerCors(res) : res;
      }
    }
    const res = await route.handle({ request, url, match, token, backend, invite, extra, failed, surfaceClass });
    return route.ownerCors ? ownerCors(res) : res;
  }

  return json({ ok: false, error: "not_found" }, 404);
}
