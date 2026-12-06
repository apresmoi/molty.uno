// Cloudflare host for one DeviceRoom: a Durable Object per device_id with
// hibernatable WebSockets. All logic is in src/core; this file only adapts
// storage, sockets and RPC. Hibernation rule: the authenticated-device flag
// lives in each socket's serialized attachment (SocketMeta), never here.
import { DurableObject } from "cloudflare:workers";
import { type ActivityOwnerRequest, type AgentOwnerRequest, type EventsRequest, type JobView, type NotesRequest, type Outcome, type PairRequest, type PairResult, type VoiceOwnerRequest, type WebhookRequest, bearer } from "./core/api.js";
import { sha256Hex } from "./core/crypto.js";
import { admitEnrollment } from "./core/enrollment.js";
import { githubMetadata, type GithubMetadata } from "./core/github.js";
import { PING_TEXT, PONG_TEXT } from "./core/protocol.js";
import { type DeviceSocket, DeviceRoom, type SocketMeta } from "./core/room.js";
import { type KV, realClock } from "./core/store.js";
import { dohResolver } from "./core/webhook.js";
import { DEFAULT_PACKAGES_REF, PACKAGES_RAW } from "./core/catalog.js";
import { createVoice, type VoiceEnv, type VoiceProvider } from "./voice/index.js";
import type { LookupMode, ReleaseCache, ReleaseLookup } from "./core/releases.js";
import { type ReleaseEnv, releaseCache, releaseSource } from "./releases-host.js";

export interface Env extends VoiceEnv, ReleaseEnv {
  DEVICE: DurableObjectNamespace<MoltyDevice>;
  /** Optional secrets for Molty's reflex engines (core/reflex.ts): `wrangler secret put TYPESAFE_API_KEY` / `OPENAI_API_KEY`. */
  TYPESAFE_API_KEY?: string;
  OPENAI_API_KEY?: string;
  /** The branch or tag whose packages/index.json pkg.available lists (core/catalog.ts); default main. */
  PACKAGES_REF?: string;
  WEBHOOKS_ENABLED?: string;
  REQUIRE_BOUND_DEVICE_ID?: string;
  ROOM_DEVICE_RATE?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  SOCKET_RATE?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  /** Dev only (never set in production): the repo's raw files from here instead of GitHub (the sim serves its worktree). */
  RAW_MIRROR?: string;
}

interface Attachment {
  device: string;
  meta?: SocketMeta;
}

class WsSocket implements DeviceSocket {
  constructor(readonly ws: WebSocket) {}
  sendText(text: string) {
    this.ws.send(text);
  }
  sendBinary(bytes: Uint8Array) {
    this.ws.send(bytes);
  }
  close(code: number, reason: string) {
    try {
      this.ws.close(code, reason);
    } catch {
      /* already closed */
    }
  }
  getMeta() {
    return (this.ws.deserializeAttachment() as Attachment | null)?.meta;
  }
  setMeta(meta: SocketMeta) {
    const att = (this.ws.deserializeAttachment() as Attachment | null) ?? { device: "" };
    this.ws.serializeAttachment({ ...att, meta } satisfies Attachment);
  }
  same(other: DeviceSocket): boolean {
    return other instanceof WsSocket && other.ws === this.ws;
  }
}

function storageKV(storage: DurableObjectStorage): KV {
  return {
    get: (k) => storage.get(k),
    put: (k, v) => storage.put(k, v),
    delete: async (k) => {
      await storage.delete(k);
    },
    write: (puts, deletes) => storage.transaction(async (txn) => {
      if (Object.keys(puts).length) await txn.put(puts);
      for (let i = 0; i < deletes.length; i += 128) await txn.delete(deletes.slice(i, i + 128));
    }),
    list: (prefix) => storage.list({ prefix }) as Promise<Map<string, never>>,
    // Atomic by the Durable Object input gate: while `storage.get` runs no other
    // event is delivered to this object, and between its completion and the
    // write below there is no await on external I/O (only microtasks), so no
    // other request can interleave. Never add a fetch/RPC await in here.
    update: async (key, fn) => {
      const { next, result } = fn(await storage.get(key));
      if (next === null) await storage.delete(key);
      else if (next !== undefined) await storage.put(key, next);
      return result;
    },
  };
}

function safeVoice(env: Env): VoiceProvider {
  try {
    return createVoice(env);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { name: "misconfigured", tts: () => Promise.reject(new Error(msg)), stt: () => Promise.reject(new Error(msg)) };
  }
}

interface RelayServices extends GithubMetadata {
  enroll(ipHash: string): Promise<boolean>;
}

export class MoltyDevice extends DurableObject<Env> {
  // A cache of the stateless-by-construction core object, rebuilt after eviction.
  #room: DeviceRoom | undefined;
  /** Only in the `releases` singleton (releases-host.ts). */
  #releases: ReleaseCache | undefined;
  #github: GithubMetadata | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_TEXT, PONG_TEXT));
  }

  private fetchRaw(req: Request): Promise<Response> {
    const mirror = this.env.RAW_MIRROR;
    return fetch(mirror && req.url.startsWith(PACKAGES_RAW) ? new Request(mirror + req.url.slice(PACKAGES_RAW.length), req) : req);
  }

  private sharedGithub(): GithubMetadata {
    return this.#github ??= githubMetadata(
      (req) => this.fetchRaw(req),
      realClock,
      this.env.PACKAGES_REF || undefined,
      (work) => this.ctx.waitUntil(work),
      storageKV(this.ctx.storage),
    );
  }

  packages() { return this.sharedGithub().packages(); }
  skill() { return this.sharedGithub().skill(); }
  cards(skills: string[]) { return this.sharedGithub().cards(skills); }

  enroll(ipHash: string) {
    return admitEnrollment(storageKV(this.ctx.storage), ipHash, Date.now());
  }

  private services(name: string): RelayServices {
    return this.env.DEVICE.get(this.env.DEVICE.idFromName(name)) as unknown as RelayServices;
  }

  private room(deviceId: string): DeviceRoom {
    if (this.#room && this.#room.deviceId === deviceId) return this.#room;
    const fetcher = (req: Request) => this.fetchRaw(req);
    const ref = this.env.PACKAGES_REF || DEFAULT_PACKAGES_REF;
    const deviceRate = this.env.ROOM_DEVICE_RATE;
    const shared = () => this.services(`github:${ref}`);
    this.#room = new DeviceRoom({
      deviceId,
      kv: storageKV(this.ctx.storage),
      clock: realClock,
      voice: safeVoice(this.env),
      host: { sockets: () => this.ctx.getWebSockets().map((ws) => new WsSocket(ws)) },
      log: (msg, data) => console.log(JSON.stringify({ msg, ...data })),
      scheduler: { setAlarm: (at) => this.ctx.storage.setAlarm(at) },
      fetch: fetcher,
      // Workers have no socket-level resolver: DNS-over-HTTPS for the SSRF guard (services/relay/README.md "Webhooks").
      resolveHost: dohResolver(fetcher),
      releases: releaseSource(this.env.DEVICE as unknown as DurableObjectNamespace),
      github: {
        packages: () => shared().packages(),
        skill: () => shared().skill(),
        cards: (skills) => shared().cards(skills),
      },
      requireBoundId: this.env.REQUIRE_BOUND_DEVICE_ID === "true",
      admitDevice: deviceRate ? async (role) => (await deviceRate.limit({ key: `${role}:${deviceId}` })).success : undefined,
      enroll: (ipHash) => this.services("enrollment").enroll(ipHash),
      webhooksEnabled: this.env.WEBHOOKS_ENABLED === "true",
      reflexKeys: { jev: this.env.TYPESAFE_API_KEY, openai: this.env.OPENAI_API_KEY },
    });
    return this.#room;
  }

  private roomFor(ws: WebSocket): DeviceRoom | undefined {
    const att = ws.deserializeAttachment() as Attachment | null;
    return att?.device ? this.room(att.device) : undefined;
  }

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/v1/voice") return this.voiceUpgrade(request);
    const id = new URL(request.url).searchParams.get("id") ?? "";
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    // Existing pins do not compete with enrollment traffic or neighboring boards.
    // The following hello still has to authenticate against the stored key.
    if (this.env.SOCKET_RATE && !(await this.ctx.storage.get("device")) &&
      !(await this.env.SOCKET_RATE.limit({ key: ip })).success) {
      return Response.json({ ok: false, error: "rate_limited" }, { status: 429, headers: { "retry-after": "60" } });
    }
    const ipHash = await sha256Hex(ip);
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ device: id } satisfies Attachment);
    this.room(id).socketOpen(new WsSocket(server), ipHash);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * The voice box's socket (worker.ts checked the upgrade and the token's device). The
   * token is checked HERE, before accepting: a refused box sees the HTTP status (401
   * unknown/revoked, 403 an agent token), never an open socket. Hibernatable like the
   * device's: its role lives in its own attachment (SocketMeta stage "voice").
   */
  private async voiceUpgrade(request: Request): Promise<Response> {
    const id = new URL(request.url).searchParams.get("device_id") ?? "";
    const room = this.room(id);
    const auth = await room.voiceAuth(bearer(request.headers.get("authorization")) ?? "");
    if (!auth.ok) return Response.json({ ok: false, error: auth.error, message: auth.message }, { status: auth.error === "voice_off" ? 409 : auth.error === "forbidden" ? 403 : 401 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ device: id } satisfies Attachment);
    room.voiceOpen(new WsSocket(server), auth.result.hash);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const room = this.roomFor(ws);
    if (!room) return ws.close(4400, "unknown socket");
    await room.socketMessage(new WsSocket(ws), typeof message === "string" ? message : new Uint8Array(message));
  }

  async webSocketClose(ws: WebSocket, code: number) {
    this.roomFor(ws)?.socketClose(new WsSocket(ws), code);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closing");
    } catch {
      /* already closed */
    }
  }

  async webSocketError(ws: WebSocket) {
    this.roomFor(ws)?.socketClose(new WsSocket(ws));
  }

  // ---- RPC used by the Worker's RelayBackend ----
  pair(deviceId: string, req: PairRequest): Promise<Outcome<PairResult>> {
    return this.room(deviceId).pair(req);
  }
  command(deviceId: string, token: string, name: string, args: unknown): Promise<Outcome> {
    return this.room(deviceId).command(token, name, args);
  }
  job(deviceId: string, token: string, job: string, waitMs: number): Promise<Outcome<JobView>> {
    return this.room(deviceId).job(token, job, waitMs);
  }
  revoke(deviceId: string, token: string): Promise<Outcome> {
    return this.room(deviceId).revoke(token);
  }
  events(deviceId: string, token: string, req: EventsRequest): Promise<Outcome> {
    return this.room(deviceId).events(token, req);
  }
  webhook(deviceId: string, token: string, req: WebhookRequest): Promise<Outcome> {
    return this.room(deviceId).webhook(token, req);
  }
  talk(deviceId: string, token: string, req: unknown): Promise<Outcome> {
    return this.room(deviceId).talk(token, req);
  }
  ask(deviceId: string, token: string, req: unknown): Promise<Outcome> {
    return this.room(deviceId).ask(token, req);
  }
  updates(deviceId: string, token: string): Promise<Outcome> {
    return this.room(deviceId).updates(token);
  }
  update(deviceId: string, token: string, req: unknown): Promise<Outcome> {
    return this.room(deviceId).update(token, req);
  }
  agents(deviceId: string, ownerKey: string, req: AgentOwnerRequest): Promise<Outcome> {
    return this.room(deviceId).agents(ownerKey, req);
  }
  voiceSettings(deviceId: string, ownerKey: string, req: VoiceOwnerRequest): Promise<Outcome> {
    return this.room(deviceId).voiceSettings(ownerKey, req);
  }
  ownerActivity(deviceId: string, ownerKey: string, req: ActivityOwnerRequest): Promise<Outcome> {
    return this.room(deviceId).ownerActivity(ownerKey, req);
  }
  activityLog(deviceId: string, token: string, req: unknown): Promise<Outcome> {
    return this.room(deviceId).activityLog(token, req);
  }
  ownerAudio(deviceId: string, ownerKey: string, job: string): Promise<Outcome<{ wav: Uint8Array }>> {
    return this.room(deviceId).ownerAudio(ownerKey, job);
  }
  draft(deviceId: string, token: string, req: unknown): Promise<Outcome> {
    return this.room(deviceId).draft(token, req);
  }
  react(deviceId: string, token: string, req: unknown): Promise<Outcome> {
    return this.room(deviceId).react(token, req);
  }
  notes(deviceId: string, token: string, req: NotesRequest): Promise<Outcome> {
    return this.room(deviceId).notes(token, req);
  }
  speechStats(deviceId: string, ownerKey: string, req: { action: "get" | "reset" }): Promise<Outcome> {
    return this.room(deviceId).speechStats(ownerKey, req);
  }
  phrases(deviceId: string, token: string, req: unknown): Promise<Outcome> {
    return this.room(deviceId).phrases(token, req);
  }

  // ---- the `releases` singleton (never a device room) ----
  releaseLookup(mode: LookupMode): Promise<ReleaseLookup> {
    this.#releases ??= releaseCache(this.env, this.ctx.storage);
    return this.#releases.latest(mode);
  }

  // Webhook deliveries and retries (DeviceRoom.alarm).
  async alarm() {
    const device = await this.ctx.storage.get<{ room_id?: string }>("device");
    const id = device?.room_id ?? await this.ctx.storage.get<string>("room_id");
    if (id) await this.room(id).alarm();
  }
}
