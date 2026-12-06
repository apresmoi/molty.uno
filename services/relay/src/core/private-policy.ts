// Table-driven classification of every relay surface (REST routes, commands, MCP tools)
// for private (kid) token enforcement. Every route, command, and MCP tool MUST appear here.

import { isRecord, type E2EMode } from "./protocol.js";

export type SurfaceClass = "sealed" | "metadata-only" | "plaintext-content";

export const SURFACE_CLASSES: readonly SurfaceClass[] = ["sealed", "metadata-only", "plaintext-content"];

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

export function requireRestRoutePolicy(routeKey: string): SurfaceClass {
  const cls = REST_ROUTE_POLICY[routeKey];
  if (!cls) throw new Error(`unclassified REST route: ${routeKey}`);
  return cls;
}

export function classifyCommand(name: unknown, args: unknown): SurfaceClass {
  if (isRecord(args) && typeof args.sealed === "string") {
    const keys = Object.keys(args);
    if (keys.every((k) => k === "sealed")) return "sealed";
    return "plaintext-content";
  }
  if (typeof name !== "string") return "plaintext-content";
  if (name === "progress" && isRecord(args) && args.step !== undefined) return "plaintext-content";
  return COMMAND_POLICY[name] ?? "plaintext-content";
}

export function classifyAsk(req: unknown): SurfaceClass {
  if (isRecord(req) && typeof req.sealed === "string") {
    const keys = Object.keys(req);
    if (keys.every((k) => k === "sealed" || k === "timeout_s")) return "sealed";
    return "plaintext-content";
  }
  return "plaintext-content";
}

export function classifyMcpTool(name: string, args?: Record<string, unknown>): SurfaceClass {
  const base = MCP_TOOL_POLICY[name];
  if (!base) return "plaintext-content";
  if (name === "molty_progress" && args && args.step !== undefined) return "plaintext-content";
  if (name === "molty_scene" && args && args.op !== undefined && args.op !== "clear") return "plaintext-content";
  return base;
}

export function privateSurfaceRefusal(
  surfaceClass: SurfaceClass,
  opts: { privateToken: boolean; boardPrivate: boolean; e2eMode: E2EMode; boardHasE2eCap?: boolean },
): "private_mode" | "e2e_required" | "firmware_too_old" | undefined {
  if (surfaceClass !== "plaintext-content") return undefined;
  if (opts.privateToken || opts.boardPrivate) {
    return opts.e2eMode === "required" && !opts.privateToken ? "e2e_required" : "private_mode";
  }
  if (opts.e2eMode === "required") {
    return opts.boardHasE2eCap ? "e2e_required" : "firmware_too_old";
  }
  return undefined;
}
