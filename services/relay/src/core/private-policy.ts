// Table-driven classification of every relay surface (REST routes, commands, MCP tools)
// for private (kid) token enforcement. Every route, command, and MCP tool MUST appear here.

import { ACTIONS, MAX_MOOD_HOLD_S, MOODS } from "./commands.js";
import { type RelayBackend, tokenDevice } from "./api.js";
import { isRecord, type E2EMode, type JsonObject } from "./protocol.js";

export type SurfaceClass = "sealed" | "metadata-only" | "plaintext-content";

export const SURFACE_CLASSES: readonly SurfaceClass[] = ["sealed", "metadata-only", "plaintext-content"];
const VALID_SURFACE_CLASSES = new Set<string>(SURFACE_CLASSES);
const PERMITTED_PRIVATE_CLASSES = new Set<SurfaceClass>(["sealed", "metadata-only"]);

const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const KID_RE = /^[0-9a-f]{16}$/;
const SC_Q_RE = /^[A-Za-z0-9_-]{22}$/;
const SEALED_CMD_NAME_RE = /^[\x21-\x7e]{1,64}$/;
const MAX_SEALED_B64 = 45134;
const MOOD_SET = new Set<string>(MOODS);
const ACTION_SET = new Set<string>(ACTIONS);

/**
 * Every REST route handled by surfaces/rest.ts, classified by whether private (kid)
 * tokens may use it as sealed, metadata-only, or never (plaintext-content).
 */
export const REST_ROUTE_POLICY: Readonly<Record<string, SurfaceClass>> = Object.freeze({
  "POST /v1/pair": "sealed",
  "POST /v1/devices/:id/cmd": "sealed",
  "POST /v1/devices/:id/ask": "sealed",
  "POST /v1/devices/:id/talk": "plaintext-content",
  "POST /v1/devices/:id/draft": "plaintext-content",
  "POST /v1/devices/:id/react": "plaintext-content",
  "GET /v1/devices/:id/updates": "metadata-only",
  "POST /v1/devices/:id/update": "metadata-only",
  "GET /v1/devices/:id/phrases": "plaintext-content",
  "POST /v1/devices/:id/phrases": "plaintext-content",
  "PUT /v1/devices/:id/phrases": "plaintext-content",
  "DELETE /v1/devices/:id/phrases": "plaintext-content",
  "GET /v1/devices/:id/events": "metadata-only",
  "GET /v1/webhook": "plaintext-content",
  "PUT /v1/webhook": "plaintext-content",
  "DELETE /v1/webhook": "plaintext-content",
  "GET /v1/notes": "plaintext-content",
  "PUT /v1/notes": "plaintext-content",
  "DELETE /v1/notes": "plaintext-content",
  "GET /v1/activity": "metadata-only",
  "GET /v1/jobs/:job": "metadata-only",
  "DELETE /v1/token": "metadata-only",
  // Owner-key routes (never accept agent tokens; classified for exhaustiveness).
  "GET /v1/devices/:id/agents": "metadata-only",
  "DELETE /v1/devices/:id/agents/:agent": "metadata-only",
  "GET /v1/devices/:id/speech": "metadata-only",
  "DELETE /v1/devices/:id/speech": "metadata-only",
  "GET /v1/devices/:id/voice": "metadata-only",
  "POST /v1/devices/:id/voice": "metadata-only",
  "DELETE /v1/devices/:id/voice": "metadata-only",
  "GET /v1/devices/:id/activity/audio/:job": "metadata-only",
  "GET /v1/devices/:id/activity": "metadata-only",
  "POST /v1/devices/:id/activity": "metadata-only",
});

/**
 * Every command in core/commands.ts COMMANDS plus E2E-specific commands (sc.get, unpair).
 * When sent with `{sealed: ...}`, `/cmd` treats it as "sealed"; unsealed calls use this table.
 */
export const COMMAND_POLICY: Readonly<Record<string, SurfaceClass>> = Object.freeze({
  status: "metadata-only",
  mood: "metadata-only",
  act: "metadata-only",
  progress: "metadata-only",
  "scene.clear": "metadata-only",
  "sc.get": "metadata-only",
  unpair: "plaintext-content",
  state: "plaintext-content",
  show: "plaintext-content",
  say: "plaintext-content",
  quick: "plaintext-content",
  keep: "plaintext-content",
  listen: "plaintext-content",
  volume: "plaintext-content",
  imu: "plaintext-content",
  diag: "plaintext-content",
  log: "plaintext-content",
  buzz: "plaintext-content",
  gestures: "plaintext-content",
  "pkg.install": "plaintext-content",
  "pkg.remove": "plaintext-content",
  "pkg.list": "plaintext-content",
  "pkg.available": "plaintext-content",
  "scene.play": "plaintext-content",
  "scene.queue": "plaintext-content",
  "creature.select": "plaintext-content",
  "creature.list": "plaintext-content",
  "rhythm.play": "plaintext-content",
  "rhythm.set": "plaintext-content",
  "rhythm.stop": "plaintext-content",
  "wave.play": "plaintext-content",
  "wave.set": "plaintext-content",
  "wave.stop": "plaintext-content",
  "atlas.load": "plaintext-content",
  "atlas.show": "plaintext-content",
  front: "plaintext-content",
});

/**
 * Every hosted MCP tool in surfaces/mcp.ts TOOLS.
 * Private (kid) tokens only discover and invoke tools classified as "metadata-only".
 */
export const MCP_TOOL_POLICY: Readonly<Record<string, SurfaceClass>> = Object.freeze({
  molty_status: "metadata-only",
  molty_mood: "metadata-only",
  molty_act: "metadata-only",
  molty_progress: "metadata-only",
  molty_scene: "metadata-only",
  molty_events: "metadata-only",
  molty_updates: "metadata-only",
  molty_update: "metadata-only",
  molty_wait: "metadata-only",
  molty_activity: "metadata-only",
  molty_pair: "plaintext-content",
  molty_buzz: "plaintext-content",
  molty_package: "plaintext-content",
  molty_gestures: "plaintext-content",
  molty_show: "plaintext-content",
  molty_say: "plaintext-content",
  molty_quick: "plaintext-content",
  molty_keep: "plaintext-content",
  molty_phrases: "plaintext-content",
  molty_listen: "plaintext-content",
  molty_talk: "plaintext-content",
  molty_front: "plaintext-content",
  molty_ask: "plaintext-content",
  molty_draft: "plaintext-content",
  molty_react: "plaintext-content",
  molty_notes: "plaintext-content",
  molty_webhook: "plaintext-content",
  molty_state: "plaintext-content",
  molty_volume: "plaintext-content",
  molty_imu: "plaintext-content",
  molty_diag: "plaintext-content",
  molty_log: "plaintext-content",
});

export function isPrivateTokenRecord(rec: { private?: boolean; kid?: string } | undefined): boolean {
  return Boolean(rec && (rec.private === true || (typeof rec.kid === "string" && rec.kid.length > 0)));
}

export function ownPolicyLookup(table: Readonly<Record<string, SurfaceClass>>, key: string): SurfaceClass | undefined {
  if (!Object.hasOwn(table, key)) return undefined;
  const cls = table[key];
  return VALID_SURFACE_CLASSES.has(cls) ? cls : undefined;
}

export function requireRestRoutePolicy(routeKey: string): SurfaceClass {
  const cls = ownPolicyLookup(REST_ROUTE_POLICY, routeKey);
  if (!cls) throw new Error(`unclassified REST route: ${routeKey}`);
  return cls;
}

export function validateSealedCommand(name: unknown, args: unknown): { name: string; sealed: string } | undefined {
  if (typeof name !== "string" || !SEALED_CMD_NAME_RE.test(name)) return undefined;
  if (!isRecord(args)) return undefined;
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== "sealed") return undefined;
  if (typeof args.sealed !== "string" || args.sealed.length === 0 || args.sealed.length > MAX_SEALED_B64 || !B64URL_RE.test(args.sealed)) {
    return undefined;
  }
  return { name, sealed: args.sealed };
}

/**
 * Validates an unsealed metadata-only command against its strict private-mode schema
 * and returns a freshly constructed object containing only validated fields (or undefined).
 */
export function validatePrivateMetadataCommand(name: unknown, args: unknown): JsonObject | undefined {
  if (typeof name !== "string") return undefined;
  if (ownPolicyLookup(COMMAND_POLICY, name) !== "metadata-only") return undefined;
  if (name === "sc.get") {
    if (!isRecord(args)) return undefined;
    const keys = Object.keys(args);
    if (keys.length !== 2 || !Object.hasOwn(args, "kid") || !Object.hasOwn(args, "q")) return undefined;
    if (typeof args.kid !== "string" || !KID_RE.test(args.kid)) return undefined;
    if (typeof args.q !== "string" || !SC_Q_RE.test(args.q)) return undefined;
    return { kid: args.kid };
  }
  const obj = args === undefined || args === null ? {} : args;
  if (!isRecord(obj)) return undefined;
  const keys = Object.keys(obj);
  if (name === "status" || name === "scene.clear") {
    return keys.length === 0 ? {} : undefined;
  }
  if (name === "mood") {
    if (keys.some((k) => k !== "mood" && k !== "hold_s")) return undefined;
    if (typeof obj.mood !== "string" || !MOOD_SET.has(obj.mood)) return undefined;
    const out: JsonObject = { mood: obj.mood };
    if (Object.hasOwn(obj, "hold_s") && obj.hold_s !== undefined) {
      if (typeof obj.hold_s !== "number" || !Number.isFinite(obj.hold_s) || obj.hold_s < 0 || obj.hold_s > MAX_MOOD_HOLD_S) {
        return undefined;
      }
      out.hold_s = obj.hold_s;
    }
    return out;
  }
  if (name === "act") {
    if (keys.length !== 1 || keys[0] !== "action") return undefined;
    if (typeof obj.action !== "string" || !ACTION_SET.has(obj.action)) return undefined;
    return { action: obj.action };
  }
  if (name === "progress") {
    if (keys.some((k) => k !== "pct" && k !== "done")) return undefined;
    const out: JsonObject = {};
    if (Object.hasOwn(obj, "pct") && obj.pct !== undefined) {
      if (typeof obj.pct !== "number" || !Number.isFinite(obj.pct) || obj.pct < 0 || obj.pct > 100) return undefined;
      out.pct = obj.pct;
    }
    if (Object.hasOwn(obj, "done") && obj.done !== undefined) {
      if (typeof obj.done !== "boolean") return undefined;
      out.done = obj.done;
    }
    return out;
  }
  return undefined;
}

export function validateSealedAsk(req: unknown): { sealed: string; timeout_s?: number } | undefined {
  if (!isRecord(req)) return undefined;
  const keys = Object.keys(req);
  if (!Object.hasOwn(req, "sealed") || keys.some((k) => k !== "sealed" && k !== "timeout_s")) return undefined;
  if (typeof req.sealed !== "string" || req.sealed.length === 0 || req.sealed.length > MAX_SEALED_B64 || !B64URL_RE.test(req.sealed)) {
    return undefined;
  }
  const out: { sealed: string; timeout_s?: number } = { sealed: req.sealed };
  if (Object.hasOwn(req, "timeout_s") && req.timeout_s !== undefined) {
    if (typeof req.timeout_s !== "number" || !Number.isInteger(req.timeout_s) || req.timeout_s < 1 || req.timeout_s > 120) {
      return undefined;
    }
    out.timeout_s = req.timeout_s;
  }
  return out;
}

export function validateUpdateRequest(req: unknown): JsonObject | undefined {
  if (req === undefined || req === null) return {};
  if (isRecord(req) && Object.keys(req).length === 0) return {};
  return undefined;
}

export function classifyCommand(name: unknown, args: unknown): SurfaceClass {
  if (validateSealedCommand(name, args)) return "sealed";
  if (validatePrivateMetadataCommand(name, args)) return "metadata-only";
  return "plaintext-content";
}

export function classifyAsk(req: unknown): SurfaceClass {
  return validateSealedAsk(req) ? "sealed" : "plaintext-content";
}

export function classifyUpdate(req: unknown): SurfaceClass {
  return validateUpdateRequest(req) ? "metadata-only" : "plaintext-content";
}

export function classifyMcpTool(name: string, args?: Record<string, unknown>): SurfaceClass {
  const base = ownPolicyLookup(MCP_TOOL_POLICY, name);
  if (!base) return "plaintext-content";
  if (name === "molty_progress" && args && Object.hasOwn(args, "step") && args.step !== undefined) return "plaintext-content";
  if (name === "molty_scene" && args && Object.hasOwn(args, "op") && args.op !== undefined && args.op !== "clear") return "plaintext-content";
  if (name === "molty_act" && args && Object.hasOwn(args, "action") && (typeof args.action !== "string" || !ACTION_SET.has(args.action))) return "plaintext-content";
  if (name === "molty_mood" && args && Object.hasOwn(args, "mood") && (typeof args.mood !== "string" || !MOOD_SET.has(args.mood))) return "plaintext-content";
  return base;
}

export function privateSurfaceRefusal(
  surfaceClass: SurfaceClass,
  opts: { privateToken: boolean; boardPrivate: boolean; e2eMode: E2EMode; boardHasE2eCap?: boolean },
): "private_mode" | "e2e_required" | "firmware_too_old" | undefined {
  if (PERMITTED_PRIVATE_CLASSES.has(surfaceClass)) return undefined;
  if (opts.privateToken || opts.boardPrivate) {
    return opts.e2eMode === "required" && !opts.privateToken ? "e2e_required" : "private_mode";
  }
  if (opts.e2eMode === "required") {
    return opts.boardHasE2eCap ? "e2e_required" : "firmware_too_old";
  }
  return undefined;
}

const REST_ROUTE_MATCHERS: ReadonlyArray<{ pattern: RegExp; key: (method: string, m: RegExpExecArray) => string }> = [
  { pattern: /^\/v1\/pair$/, key: (m) => `${m} /v1/pair` },
  { pattern: /^\/v1\/devices\/[^/]+\/cmd$/, key: (m) => `${m} /v1/devices/:id/cmd` },
  { pattern: /^\/v1\/devices\/[^/]+\/(talk|ask|draft|react)$/, key: (m, match) => `${m} /v1/devices/:id/${match[1]}` },
  { pattern: /^\/v1\/devices\/[^/]+\/updates$/, key: (m) => `${m} /v1/devices/:id/updates` },
  { pattern: /^\/v1\/devices\/[^/]+\/update$/, key: (m) => `${m} /v1/devices/:id/update` },
  { pattern: /^\/v1\/devices\/[^/]+\/phrases$/, key: (m) => `${m} /v1/devices/:id/phrases` },
  { pattern: /^\/v1\/devices\/[^/]+\/events$/, key: (m) => `${m} /v1/devices/:id/events` },
  { pattern: /^\/v1\/webhook$/, key: (m) => `${m} /v1/webhook` },
  { pattern: /^\/v1\/notes$/, key: (m) => `${m} /v1/notes` },
  { pattern: /^\/v1\/devices\/[^/]+\/agents$/, key: (m) => `${m} /v1/devices/:id/agents` },
  { pattern: /^\/v1\/devices\/[^/]+\/agents\/[0-9a-f]{64}$/, key: (m) => `${m} /v1/devices/:id/agents/:agent` },
  { pattern: /^\/v1\/devices\/[^/]+\/speech$/, key: (m) => `${m} /v1/devices/:id/speech` },
  { pattern: /^\/v1\/devices\/[^/]+\/voice$/, key: (m) => `${m} /v1/devices/:id/voice` },
  { pattern: /^\/v1\/devices\/[^/]+\/activity\/audio\/[^/]+$/, key: (m) => `${m} /v1/devices/:id/activity/audio/:job` },
  { pattern: /^\/v1\/devices\/[^/]+\/activity$/, key: (m) => `${m} /v1/devices/:id/activity` },
  { pattern: /^\/v1\/activity$/, key: (m) => `${m} /v1/activity` },
  { pattern: /^\/v1\/jobs\/[^/]+$/, key: (m) => `${m} /v1/jobs/:job` },
  { pattern: /^\/v1\/token$/, key: (m) => `${m} /v1/token` },
];

export type WorkerRouteClass = SurfaceClass | "public";

/**
 * Classifies any incoming Worker HTTP request before route dispatch.
 * Unrecognized authenticated /v1/* paths fail closed as "plaintext-content".
 */
export function classifyWorkerRoute(
  method: string,
  pathname: string,
  publicPaths: readonly string[] = [],
): WorkerRouteClass {
  if (
    pathname === "/" ||
    pathname === "/healthz" ||
    pathname === "/v1/health" ||
    pathname === "/v1/device" ||
    publicPaths.includes(pathname)
  ) {
    return "public";
  }
  if (pathname === "/mcp") return "sealed";
  if (pathname === "/v1/voice") return "plaintext-content";
  const m = method.toUpperCase();
  for (const r of REST_ROUTE_MATCHERS) {
    const match = r.pattern.exec(pathname);
    if (!match) continue;
    const cls = ownPolicyLookup(REST_ROUTE_POLICY, r.key(m, match));
    if (cls) return cls;
    // Known REST path with a method outside REST_ROUTE_POLICY: let the surface answer 405,
    // except non-OPTIONS authenticated calls fail closed if they aren't metadata-only.
    return "plaintext-content";
  }
  if (pathname.startsWith("/v1/")) return "plaintext-content";
  return "public";
}

export interface CentralPolicyDenial {
  status: number;
  error: "unauthorized" | "forbidden" | "private_mode" | "e2e_required" | "firmware_too_old";
  message?: string;
}

/**
 * Enforces private-mode refusal centrally for any surface classified as "plaintext-content"
 * before any route handler or persistence runs.
 */
export async function enforceCentralPrivatePolicy(
  surfaceClass: SurfaceClass,
  token: string | undefined,
  backend: RelayBackend,
  opts: { e2eMode?: E2EMode; allowVoiceRole?: boolean } = {},
): Promise<CentralPolicyDenial | undefined> {
  if (PERMITTED_PRIVATE_CLASSES.has(surfaceClass)) return undefined;
  if (!token) return undefined;
  const dev = tokenDevice(token);
  if (!dev) return { status: 401, error: "unauthorized" };
  const api = backend.device(dev);
  if (typeof api.tokenInfo !== "function") {
    return { status: 409, error: "private_mode", message: "token privacy verification unavailable" };
  }
  const info = await api.tokenInfo(token);
  if (!info) return { status: 401, error: "unauthorized" };
  if (info.role === "voice" && !opts.allowVoiceRole) {
    return { status: 403, error: "forbidden", message: "this is a voice box token: it only opens the voice socket (GET /v1/voice), never agent calls" };
  }
  const refusal = privateSurfaceRefusal(surfaceClass, {
    privateToken: info.private === true,
    boardPrivate: info.boardPrivate === true,
    e2eMode: info.e2eMode ?? opts.e2eMode ?? "optional",
    boardHasE2eCap: info.boardHasE2eCap,
  });
  if (refusal) {
    return { status: 409, error: refusal };
  }
  return undefined;
}
