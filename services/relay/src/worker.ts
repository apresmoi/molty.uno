// Worker entry: routing + the Durable Object-backed RelayBackend. The MCP and
// REST surfaces run here (stateless); per-device state lives in MoltyDevice.
import { type AgentApi, type OwnerApi, type RelayBackend, type TokenInfo, bearer, tokenDevice } from "./core/api.js";
import { windowStart } from "./core/waitlist.js";
import { sha256Hex } from "./core/crypto.js";
import { classifyWorkerRoute, enforceCentralPrivatePolicy } from "./core/private-policy.js";
import { DEVICE_ID_RE, OWNER_KEY_RE, parseE2EMode } from "./core/protocol.js";
import { healthResponse } from "./core/version.js";
import { type Env, MoltyDevice } from "./device-object.js";
import { handleMcp } from "./surfaces/mcp.js";
import { handleRest } from "./surfaces/rest.js";
import { SKILL_PATHS, handleSkill } from "./surfaces/skill.js";
import { WAITLIST_PATH, handleWaitlist } from "./surfaces/waitlist.js";
import { RELEASES_PATH, servePublicRelease } from "./surfaces/releases.js";
import { releaseSource } from "./releases-host.js";
import { D1WaitlistStore, turnstileCheck } from "./waitlist-host.js";

export { MoltyDevice };

type RateLimit = { limit(opts: { key: string }): Promise<{ success: boolean }> };

interface WorkerEnv extends Env {
  /** D1 database molty-waitlist (migrations/); absent = the waitlist answers 503 */
  WAITLIST?: D1Database;
  /** optional secret: when set, signups must pass Cloudflare Turnstile */
  TURNSTILE_SECRET?: string;
  /** optional Workers Rate Limiting binding for the public GET /v1/releases/latest (per client IP) */
  RELEASES_RATE?: RateLimit;
  ROOM_RATE?: RateLimit;
  SOCKET_RATE?: RateLimit;
  INVITE_IP_RATE?: RateLimit;
  INVITE_DEVICE_RATE?: RateLimit;
  WAITLIST_RATE?: RateLimit;
  TURNSTILE_HOSTNAME?: string;
}

interface DeviceRpc {
  pair(id: string, req: Parameters<AgentApi["pair"]>[0]): ReturnType<AgentApi["pair"]>;
  command(id: string, token: string, name: string, args: unknown): ReturnType<AgentApi["command"]>;
  job(id: string, token: string, job: string, waitMs: number): ReturnType<AgentApi["job"]>;
  revoke(id: string, token: string): ReturnType<AgentApi["revoke"]>;
  events(id: string, token: string, req: Parameters<AgentApi["events"]>[1]): ReturnType<AgentApi["events"]>;
  webhook(id: string, token: string, req: Parameters<AgentApi["webhook"]>[1]): ReturnType<AgentApi["webhook"]>;
  talk(id: string, token: string, req: unknown): ReturnType<AgentApi["talk"]>;
  ask(id: string, token: string, req: unknown): ReturnType<AgentApi["ask"]>;
  updates(id: string, token: string): ReturnType<AgentApi["updates"]>;
  update(id: string, token: string, req: unknown): ReturnType<AgentApi["update"]>;
  agents(id: string, ownerKey: string, req: Parameters<OwnerApi["agents"]>[1]): ReturnType<OwnerApi["agents"]>;
  voiceSettings(id: string, ownerKey: string, req: Parameters<OwnerApi["voiceSettings"]>[1]): ReturnType<OwnerApi["voiceSettings"]>;
  ownerActivity(id: string, ownerKey: string, req: Parameters<OwnerApi["ownerActivity"]>[1]): ReturnType<OwnerApi["ownerActivity"]>;
  activityLog(id: string, token: string, req: unknown): ReturnType<AgentApi["activityLog"]>;
  ownerAudio(id: string, ownerKey: string, job: string): ReturnType<OwnerApi["ownerAudio"]>;
  draft(id: string, token: string, req: unknown): ReturnType<AgentApi["draft"]>;
  react(id: string, token: string, req: unknown): ReturnType<AgentApi["react"]>;
  notes(id: string, token: string, req: Parameters<AgentApi["notes"]>[1]): ReturnType<AgentApi["notes"]>;
  speechStats(id: string, ownerKey: string, req: Parameters<OwnerApi["speechStats"]>[1]): ReturnType<OwnerApi["speechStats"]>;
  phrases(id: string, token: string, req: unknown): ReturnType<AgentApi["phrases"]>;
  burnInvite?(id: string, inviteId: string): Promise<void>;
  tokenInfo(id: string, token: string): Promise<TokenInfo | undefined>;
}

function backendFor(env: Env): RelayBackend {
  const stubs = new Map<string, DeviceRpc>();
  return {
    device(id: string): AgentApi & OwnerApi {
      // Typed as the plain RPC shape: the generated DO stub type recurses too deep for tsc.
      let stub = stubs.get(id);
      if (!stub) {
        stub = env.DEVICE.get(env.DEVICE.idFromName(id)) as unknown as DeviceRpc;
        stubs.set(id, stub);
      }
      return {
        pair: (req) => stub.pair(id, req),
        command: (token, name, args) => stub.command(id, token, name, args),
        job: (token, job, waitMs) => stub.job(id, token, job, waitMs),
        revoke: (token) => stub.revoke(id, token),
        // An AbortSignal does not cross DO RPC: strip it (the room frees the wait at its deadline).
        events: (token, req) => stub.events(id, token, { since: req.since, wait_ms: req.wait_ms }),
        webhook: (token, req) => stub.webhook(id, token, req),
        talk: (token, req) => stub.talk(id, token, req),
        ask: (token, req) => stub.ask(id, token, req),
        updates: (token) => stub.updates(id, token),
        update: (token, req) => stub.update(id, token, req),
        agents: (ownerKey, req) => stub.agents(id, ownerKey, req),
        voiceSettings: (ownerKey, req) => stub.voiceSettings(id, ownerKey, req),
        ownerActivity: (ownerKey, req) => stub.ownerActivity(id, ownerKey, req),
        activityLog: (token, req) => stub.activityLog(id, token, req),
        ownerAudio: (ownerKey, job) => stub.ownerAudio(id, ownerKey, job),
        draft: (token, req) => stub.draft(id, token, req),
        react: (token, req) => stub.react(id, token, req),
        notes: (token, req) => stub.notes(id, token, req),
        speechStats: (ownerKey, req) => stub.speechStats(id, ownerKey, req),
        phrases: (token, req) => stub.phrases(id, token, req),
        burnInvite: (inviteId) => stub.burnInvite?.(id, inviteId) ?? Promise.resolve(),
        ...(typeof stub.tokenInfo === "function" ? { tokenInfo: (token) => stub.tokenInfo(id, token) } : {}),
      };
    },
  };
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    const allowed = async (rate?: RateLimit, key = ip) => !rate || (await rate.limit({ key })).success;
    const limited = () => Response.json({ ok: false, error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });
    const token = bearer(request.headers.get("authorization"));
    const owner = request.headers.get("x-molty-owner-key") ?? "";
    const ownerDevice = url.pathname.match(/^\/v1\/devices\/([^/]+)\//)?.[1];
    const agentDevice = tokenDevice(token);
    const device = agentDevice ?? (ownerDevice && DEVICE_ID_RE.test(ownerDevice) && OWNER_KEY_RE.test(owner) ? ownerDevice : undefined);
    const roomBudget = async () => {
      if (!device) return allowed(env.ROOM_RATE, `ip:${ip}`);
      const caller = await sha256Hex(agentDevice ? token! : owner);
      return await allowed(env.ROOM_DEVICE_RATE, `ip:${ip}`) && await allowed(env.ROOM_RATE, `credential:${caller}`);
    };
    const socketBudget = async (id: string) =>
      await allowed(env.SOCKET_RATE, `${ip}|${id}`) && await allowed(env.ROOM_RATE, `socket:${ip}`);
    const invite = async (id: string) => await allowed(env.INVITE_IP_RATE) && await allowed(env.INVITE_DEVICE_RATE, `${ip}|${id}`);
    const backend = backendFor(env);
    const path = url.pathname;
    const workerRouteClass = classifyWorkerRoute(request.method, path, [WAITLIST_PATH, RELEASES_PATH, ...SKILL_PATHS]);
    let roomBudgetChecked = false;
    if (request.method !== "OPTIONS" && token && workerRouteClass === "plaintext-content") {
      if (path === "/v1/voice" && (env.VOICE_PROVIDER === "none" || (!env.VOICE_PROVIDER && !env.AI))) {
        return Response.json({ ok: false, error: "voice_off" }, { status: 409 });
      }
      if (path.startsWith("/v1/") && path !== "/v1/voice") {
        roomBudgetChecked = true;
        if (!(await roomBudget())) {
          const response = limited();
          response.headers.set("access-control-allow-origin", "*");
          return response;
        }
      }
      const denied = await enforceCentralPrivatePolicy(workerRouteClass, token, backend, {
        e2eMode: parseE2EMode(env.E2E),
        allowVoiceRole: path === "/v1/voice",
      });
      if (denied) {
        return Response.json({ ok: false, error: denied.error, ...(denied.message ? { message: denied.message } : {}) }, { status: denied.status });
      }
    }
    if (url.pathname === WAITLIST_PATH) {
      if (!env.WAITLIST) return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
      return handleWaitlist(request, {
        store: new D1WaitlistStore(env.WAITLIST),
        ip,
        limit: () => allowed(env.WAITLIST_RATE),
        humanCheck: env.TURNSTILE_SECRET ? turnstileCheck(env.TURNSTILE_SECRET, env.TURNSTILE_HOSTNAME) : undefined,
      });
    }
    if (url.pathname === "/v1/device") {
      const id = url.searchParams.get("id") ?? "";
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket upgrade", { status: 426 });
      if (!DEVICE_ID_RE.test(id)) return new Response("bad device id", { status: 400 });
      if (!(await socketBudget(id))) return limited();
      return env.DEVICE.get(env.DEVICE.idFromName(id)).fetch(request);
    }
    if (url.pathname === "/v1/voice") {
      if (env.VOICE_PROVIDER === "none" || (!env.VOICE_PROVIDER && !env.AI)) {
        return Response.json({ ok: false, error: "voice_off" }, { status: 409 });
      }
      // The owner's voice box (docs/AGENT-LINK.md "Voice box"): GET /v1/voice?device_id=… + Bearer <voice token>.
      const id = url.searchParams.get("device_id") ?? "";
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket upgrade", { status: 426 });
      if (!DEVICE_ID_RE.test(id)) return new Response("bad device id", { status: 400 });
      if (tokenDevice(bearer(request.headers.get("authorization"))) !== id) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
      if (!(await socketBudget(id))) return limited();
      return env.DEVICE.get(env.DEVICE.idFromName(id)).fetch(request);
    }
    if (SKILL_PATHS.includes(url.pathname)) return handleSkill(request);
    if (url.pathname === "/mcp") return handleMcp(request, backend, { call: roomBudget, invite });
    if (url.pathname === "/v1/health") return healthResponse();
    if (url.pathname === RELEASES_PATH) return publicRelease(request, env, ctx);
    if (url.pathname.startsWith("/v1/")) {
      if (request.method !== "OPTIONS" && !roomBudgetChecked && !(await roomBudget())) {
        const response = limited();
        response.headers.set("access-control-allow-origin", "*");
        return response;
      }
      return handleRest(request, backend, invite);
    }
    if (url.pathname === "/" || url.pathname === "/healthz") {
      return new Response("molty-relay ok\n", { headers: { "content-type": "text/plain" } });
    }
    return new Response("not found", { status: 404 });
  },
  async scheduled(event: ScheduledController, env: WorkerEnv) {
    if (env.WAITLIST) await new D1WaitlistStore(env.WAITLIST).prune(windowStart(event.scheduledTime));
  },
} satisfies ExportedHandler<WorkerEnv>;

/**
 * Public latest-release info, edge-cached per board (Cache API) in front of the
 * singleton's own hourly cache, and optionally rate-limited per client IP
 * (RELEASES_RATE binding, wrangler.jsonc) on every method that reaches the lookup.
 */
function publicRelease(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  return servePublicRelease(request, releaseSource(env.DEVICE as unknown as DurableObjectNamespace), {
    limit: env.RELEASES_RATE ? async () => (await env.RELEASES_RATE!.limit({ key: ip })).success : undefined,
    cache: (caches as unknown as { default: Cache }).default,
    waitUntil: (p) => ctx.waitUntil(p),
  });
}
