import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { admitEnrollment } from "../src/core/enrollment.js";
import { b64Decode, sha256Hex } from "../src/core/crypto.js";
import { githubMetadata } from "../src/core/github.js";
import { encodeAudioFrame } from "../src/core/protocol.js";
import type { ReleaseSource } from "../src/core/releases.js";
import { MemoryKV, realClock } from "../src/core/store.js";
import { servePublicRelease } from "../src/surfaces/releases.js";
import { D1WaitlistStore } from "../src/waitlist-host.js";
import worker, { MoltyDevice } from "../src/worker.js";
import { connect, DEVICE, FakeHost, FakeVoice, flush, KEY, LINK, makeRoom, OWNER } from "./helpers.js";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(readonly ctx: unknown, readonly env: unknown) {}
  },
}));

const NEXT = "NEXT2345";
const PAIR = { device_id: DEVICE, link_code: LINK, agent_name: "Test agent", wait_ms: 0 };
const req = (path: string, method = "GET", data?: unknown, headers: HeadersInit = {}) =>
  new Request(`https://relay.test${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: data === undefined ? undefined : JSON.stringify(data) });
const rpc = (id: number, method = "tools/call", params: unknown = { name: "molty_pair", arguments: { device_id: DEVICE, link_code: LINK, agent_name: PAIR.agent_name, wait_s: 0 } }) => ({ jsonrpc: "2.0", id, method, params });
const pass = () => ({ limit: vi.fn(async () => ({ success: true })) });
const deny = () => ({ limit: vi.fn(async () => ({ success: false })) });

function host(stub = {}) {
  const DEVICE = { idFromName: vi.fn((id) => id), get: vi.fn(() => stub) };
  const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
  const call = (request: Request, bindings = {}) => worker.fetch(request, { DEVICE, ...bindings } as never, ctx);
  return { DEVICE, call };
}

async function pair(w: ReturnType<typeof makeRoom>, sock: Awaited<ReturnType<typeof connect>>, link = LINK, next = NEXT) {
  const created = await w.room.pair({ ...PAIR, link_code: link });
  if (!created.ok || created.result.status !== "pending") throw new Error(JSON.stringify(created));
  await w.room.socketMessage(sock, JSON.stringify({ t: "pair.result", req: sock.last("pair.request").req, ok: true, link_code: next }));
  return created.result.pair_id;
}

async function claim(w: ReturnType<typeof makeRoom>, pair_id: string) {
  const out = await w.room.pair({ device_id: DEVICE, pair_id, wait_ms: 0 });
  if (!out.ok || out.result.status !== "approved") throw new Error(JSON.stringify(out));
  return out.result.agent_token;
}

function autoCommands(w: ReturnType<typeof makeRoom>, sock: Awaited<ReturnType<typeof connect>>) {
  const write = sock.sendText.bind(sock);
  sock.sendText = (text) => {
    write(text);
    const f = JSON.parse(text);
    if (f.t === "cmd") queueMicrotask(() => void w.room.socketMessage(sock, JSON.stringify({ t: "res", id: f.id, ok: true, result: {} })));
  };
}

describe("public launch configuration and admission", () => {
  it("uses the custom domain and keeps existing workers.dev clients on the same worker", () => {
    const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, ""));
    expect(config).toMatchObject({
      workers_dev: true,
      routes: [{ pattern: "relay.molty.uno", custom_domain: true }],
      vars: { VOICE_PROVIDER: "none", WEBHOOKS_ENABLED: "false", TURNSTILE_HOSTNAME: "molty.uno", REQUIRE_BOUND_DEVICE_ID: "true" },
    });
    expect(config.ai).toBeUndefined();
    expect(config.ratelimits.map((rate: { name: string }) => rate.name)).toEqual(expect.arrayContaining(["SOCKET_RATE", "ROOM_RATE", "ROOM_DEVICE_RATE", "INVITE_DEVICE_RATE", "WAITLIST_RATE"]));
  });

  it("limits anonymous REST and MCP room routing and invitations before selecting a room", async () => {
    const h = host();
    const room = deny();
    expect((await h.call(req("/v1/pair", "POST", PAIR), { ROOM_RATE: room })).status).toBe(429);
    expect((await h.call(req("/mcp", "POST", rpc(1)), { ROOM_RATE: room })).status).toBe(429);
    const perIp = pass(), perDevice = deny();
    const limits = { INVITE_IP_RATE: perIp, INVITE_DEVICE_RATE: perDevice };
    expect((await h.call(req("/v1/pair", "POST", PAIR), limits)).status).toBe(429);
    const mcp = await h.call(req("/mcp", "POST", rpc(1)), limits);
    expect(await mcp.json()).toMatchObject({ result: { structuredContent: { error: "rate_limited" } } });
    expect(perIp.limit).toHaveBeenCalledTimes(2);
    expect(perDevice.limit).toHaveBeenCalledWith({ key: `unknown|${DEVICE}` });
    expect(h.DEVICE.get).not.toHaveBeenCalled();
  });

  it("refuses a voice upgrade in text mode before routing", async () => {
    const h = host();
    const r = await h.call(req(`/v1/voice?device_id=${DEVICE}`, "GET", undefined, { upgrade: "websocket", authorization: `Bearer ${DEVICE}.${"a".repeat(43)}` }), { VOICE_PROVIDER: "none" });
    expect(r.status).toBe(409);
    expect(h.DEVICE.get).not.toHaveBeenCalled();
  });

  it("opens signup without a secret and verifies tokens and hostnames with a secret", async () => {
    const h = host();
    const first = vi.fn(async () => ({ hits: 1 }));
    const run = vi.fn(async () => ({ meta: { changes: 1 } }));
    const prepare = vi.fn(() => ({ bind: () => ({ first, run }) }));
    const callSiteverify = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network call"));
    try {
      const body = { email: "agent@example.org" };
      const bindings = { WAITLIST: { prepare }, TURNSTILE_HOSTNAME: "molty.uno" };
      const protectedBindings = { ...bindings, TURNSTILE_SECRET: "example" };
      expect((await h.call(req("/waitlist", "POST", { ...body, turnstile: "example" }), { ...protectedBindings, WAITLIST_RATE: deny() })).status).toBe(429);
      expect((await h.call(req("/waitlist", "POST", { email: "invalid" }), protectedBindings)).status).toBe(400);
      expect((await h.call(req("/waitlist", "POST", body), protectedBindings)).status).toBe(403);
      expect(prepare).not.toHaveBeenCalled();
      expect(callSiteverify).not.toHaveBeenCalled();
      expect((await h.call(req("/waitlist", "POST", body), bindings)).status).toBe(200);
      expect(run).toHaveBeenCalledTimes(1);
      expect(callSiteverify).not.toHaveBeenCalled();
      callSiteverify.mockResolvedValueOnce(Response.json({ success: true, hostname: "other.example" }));
      expect((await h.call(req("/waitlist", "POST", { ...body, turnstile: "token" }), protectedBindings)).status).toBe(403);
      callSiteverify.mockResolvedValueOnce(Response.json({ success: true, hostname: "molty.uno" }));
      expect((await h.call(req("/waitlist", "POST", { ...body, turnstile: "token" }), protectedBindings)).status).toBe(200);
      expect(run).toHaveBeenCalledTimes(2);
    } finally { callSiteverify.mockRestore(); }
  });

  it("admits credentialed owner and agent calls independently behind a saturated IP, with an aggregate ceiling across rooms", async () => {
    const agent = `${DEVICE}.${"a".repeat(43)}`;
    const ownerActivity = vi.fn(async () => ({ ok: true, result: {} }));
    const command = vi.fn(async () => ({ ok: true, result: {} }));
    const events = vi.fn(async () => ({ ok: true, result: { events: [] } }));
    const h = host({ ownerActivity, command, events });
    const room = { limit: vi.fn(async ({ key }: { key: string }) => ({ success: !key.startsWith("ip:") })) };
    let used = 0;
    const device = { limit: vi.fn(async () => ({ success: used++ < 3 })) };
    const env = { ROOM_RATE: room, ROOM_DEVICE_RATE: device };
    expect((await h.call(req("/v1/pair", "POST", PAIR), env)).status).toBe(429);
    expect((await h.call(req(`/v1/devices/${DEVICE}/activity`, "GET", undefined, { "x-molty-owner-key": OWNER }), env)).status).toBe(200);
    expect((await h.call(req(`/v1/devices/${DEVICE}/cmd`, "POST", { name: "status" }, { authorization: `Bearer ${agent}` }), env)).status).toBe(200);
    expect(await (await h.call(req("/mcp", "POST", rpc(1, "tools/call", { name: "molty_status" }), { authorization: `Bearer ${agent}` }), env)).json()).toMatchObject({ result: { isError: false } });
    expect(device.limit).toHaveBeenCalledTimes(3);
    expect(device.limit).toHaveBeenCalledWith({ key: "ip:unknown" });
    expect(room.limit).toHaveBeenCalledWith({ key: `credential:${await sha256Hex(OWNER)}` });
    expect(room.limit).toHaveBeenCalledWith({ key: `credential:${await sha256Hex(agent)}` });
    // Rotating fake tokens across distinct rooms still hits the shared per-IP ceiling before room lookup.
    const otherId = "molty-bbbbbbbbbb";
    const fakeAgent = `${otherId}.${"z".repeat(43)}`;
    expect((await h.call(req(`/v1/devices/${otherId}/cmd`, "POST", { name: "status" }, { authorization: `Bearer ${fakeAgent}` }), env)).status).toBe(429);
    expect((await h.call(req(`/v1/devices/${DEVICE}/cmd`, "POST", { name: "status" }, { authorization: `Bearer ${DEVICE}.${"y".repeat(43)}` }), env)).status).toBe(429);
    expect(command).toHaveBeenCalledTimes(2);
    expect(h.DEVICE.get).toHaveBeenCalledTimes(3);
  });

  it("shares the device call budget across its authenticated agents and keeps owner access separate", async () => {
    const admitDevice = vi.fn(async (_role: string) => true);
    const w = makeRoom({ admitDevice });
    const sock = await connect(w.room, w.host);
    autoCommands(w, sock);
    const first = await claim(w, await pair(w, sock));
    const second = await claim(w, await pair(w, sock, NEXT, "CODE2345"));
    admitDevice.mockImplementation(async (role) => role === "owner");
    expect(await w.room.command(`${DEVICE}.${"z".repeat(43)}`, "status", {})).toMatchObject({ error: "unauthorized" });
    expect(admitDevice).not.toHaveBeenCalled();
    for (const token of [first, second]) {
      expect(await w.room.command(token, "show", { text: "hello" })).toMatchObject({ error: "rate_limited" });
    }
    expect(await w.room.agents(OWNER, { action: "list" })).toMatchObject({ ok: true });
    expect(admitDevice.mock.calls).toEqual([["agent"], ["agent"], ["owner"]]);
    expect(sock.last("cmd")).toBeUndefined();
  });

  it("bounds device upgrades per room and across rooms before room lookup on both public hosts while allowing shared-router reconnects", async () => {
    const fetch = vi.fn(async () => new Response("upgraded", { status: 200 }));
    const h = host({ fetch });
    const perRoom = new Map<string, number>();
    const perIp = new Map<string, number>();
    const SOCKET_RATE = { limit: vi.fn(async ({ key }: { key: string }) => {
      const n = (perRoom.get(key) ?? 0) + 1;
      perRoom.set(key, n);
      return { success: n <= 10 };
    }) };
    const ROOM_RATE = { limit: vi.fn(async ({ key }: { key: string }) => {
      const n = (perIp.get(key) ?? 0) + 1;
      perIp.set(key, n);
      return { success: n <= 25 };
    }) };
    const env = { SOCKET_RATE, ROOM_RATE };
    const upgrade = (origin: string, id: string) =>
      new Request(`${origin}/v1/device?id=${id}`, { headers: { upgrade: "websocket" } });
    // Per-room cap stops repeated upgrades to one room (even pinned or forgotten) before touching the DO.
    for (let i = 0; i < 10; i++) expect((await h.call(upgrade("https://relay.molty.uno", DEVICE), env)).status).toBe(200);
    expect((await h.call(upgrade("https://relay.molty.uno", DEVICE), env)).status).toBe(429);
    expect((await h.call(upgrade("https://molty-relay.example.workers.dev", DEVICE), env)).status).toBe(429);
    expect(h.DEVICE.get).toHaveBeenCalledTimes(10);
    // Twelve neighboring boards behind the same router reconnect cleanly on both public hostnames.
    for (let i = 0; i < 12; i++) {
      const origin = i % 2 === 0 ? "https://relay.molty.uno" : "https://molty-relay.example.workers.dev";
      const id = `molty-aaaaaaa${String(i + 222).replace(/[01]/g, "a")}`;
      expect((await h.call(upgrade(origin, id), env)).status).toBe(200);
    }
    expect(h.DEVICE.get).toHaveBeenCalledTimes(22);
    // Exhausting the aggregate per-IP socket budget blocks sprays across fresh rooms before DO lookup.
    for (let i = 0; i < 3; i++) {
      expect((await h.call(upgrade("https://relay.molty.uno", `molty-bbbbbb222${i + 2}`), env)).status).toBe(200);
    }
    expect((await h.call(upgrade("https://relay.molty.uno", "molty-cccccccccc"), env)).status).toBe(429);
    expect((await h.call(upgrade("https://molty-relay.example.workers.dev", "molty-dddddddddd"), env)).status).toBe(429);
    expect(h.DEVICE.get).toHaveBeenCalledTimes(25);
  });

  it("saturates the D1 hourly counter without writes on rejection and prunes via the indexed window", async () => {
    const db = new DatabaseSync(":memory:");
    for (const migration of ["0001_waitlist.sql", "0002_waitlist_rate_window.sql"]) {
      db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), "utf8"));
    }
    const store = new D1WaitlistStore({ prepare: (sql: string) => ({
      bind: (...args: Array<string | number>) => ({
        first: async () => db.prepare(sql.replace(/\?\d+/g, (v) => '$' + v.slice(1))).get(Object.fromEntries(args.map((v, i) => ['$' + (i + 1), v]))),
        run: async () => db.prepare(sql.replace("?1", "?")).run(...args),
      }),
    }) } as never);
    try {
      for (let i = 1; i <= 5; i++) expect(await store.hit("hash", 0)).toBe(i);
      const changes = () => db.prepare("SELECT total_changes() AS n").get()!.n;
      const before = changes();
      expect(await store.hit("hash", 0)).toBeGreaterThan(5);
      expect(changes()).toBe(before);
      const plan = db.prepare("EXPLAIN QUERY PLAN DELETE FROM waitlist_rate WHERE window_start < 1").get();
      expect(plan?.detail).toContain("waitlist_rate_window");
      await store.prune(1);
      expect(db.prepare("SELECT * FROM waitlist_rate").all()).toEqual([]);
    } finally { db.close(); }
  });

  it.each([["/v1/pair", 64 * 1024], ["/mcp", 256 * 1024], ["/waitlist", 8 * 1024]] as const)(
    "rejects oversized declared and streamed byte bodies on %s",
    async (path, limit) => {
      const h = host();
      const bindings = { WAITLIST: { prepare: vi.fn() } };
      expect((await h.call(req(path, "POST", {}, { "content-length": String(limit + 1) }), bindings)).status).toBe(413);
      const bytes = new TextEncoder().encode("é".repeat(limit / 2));
      const cancel = vi.fn();
      let pulls = 0;
      const body = new ReadableStream({
        pull(c) { pulls++; c.enqueue(pulls === 1 ? bytes : new Uint8Array([0])); },
        cancel,
      }, { highWaterMark: 0 });
      const streamed = new Request(`https://relay.test${path}`, { method: "POST", body, duplex: "half", headers: { "content-type": "application/json", "content-length": "2" } });
      expect((await h.call(streamed, bindings)).status).toBe(413);
      expect(pulls).toBe(2);
      expect(cancel).toHaveBeenCalled();
      expect(h.DEVICE.get).not.toHaveBeenCalled();
      expect(bindings.WAITLIST.prepare).not.toHaveBeenCalled();
    },
  );

  it("caps legacy MCP batches and discovery, charges every member, and dispatches at most two together", async () => {
    let running = 0, peak = 0;
    const pair = vi.fn(async () => {
      peak = Math.max(peak, ++running);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      return { ok: false, error: "device_offline" };
    });
    const h = host({ pair });
    const rpcs = Array.from({ length: 8 }, (_, i) => rpc(i));
    const roomRate = pass();
    const call = (body: unknown, version = "2025-03-26") => h.call(req("/mcp", "POST", body, { "mcp-protocol-version": version }), { ROOM_RATE: roomRate });
    expect((await call([...rpcs, rpc(8)])).status).toBe(413);
    expect((await call(rpcs, "2025-06-18")).status).toBe(400);
    expect((await call([rpc(1, "tools/list"), rpc(2, "tools/list")])).status).toBe(400);
    expect(pair).not.toHaveBeenCalled();
    roomRate.limit.mockClear();
    expect((await call(rpcs)).status).toBe(200);
    expect(roomRate.limit).toHaveBeenCalledTimes(8);
    expect(pair).toHaveBeenCalledTimes(8);
    expect(peak).toBe(2);
    roomRate.limit.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false });
    expect((await call(rpcs)).status).toBe(429);
    expect(pair).toHaveBeenCalledTimes(8);
  });
});

describe("room launch safeguards", () => {
  it("keeps the invitation out of owner routes and status, including before approval and offline", async () => {
    const w = makeRoom();
    const s = await connect(w.room, w.host);
    autoCommands(w, s);
    const a = await claim(w, await pair(w, s));
    const b = await w.room.pair({ ...PAIR, link_code: NEXT, agent_name: "Second agent" });
    expect(b).toMatchObject({ ok: true, result: { status: "pending" } });
    for (const [path, method, data] of [["activity", "GET"], ["activity", "POST", { transcripts: false }], ["voice", "GET"], ["speech", "GET"], [`activity/audio/${DEVICE}.j_example123`, "GET"]] as const) {
      // The Worker RPC carries the device ID before the owner key.
      const owner = (key: string) => req(`/v1/devices/${DEVICE}/${path}`, method, data, { "x-molty-owner-key": key });
      const api = {
        voiceSettings: (_: string, ...args: Parameters<typeof w.room.voiceSettings>) => w.room.voiceSettings(...args),
        ownerActivity: (_: string, ...args: Parameters<typeof w.room.ownerActivity>) => w.room.ownerActivity(...args),
        ownerAudio: (_: string, ...args: Parameters<typeof w.room.ownerAudio>) => w.room.ownerAudio(...args),
        speechStats: (_: string, ...args: Parameters<typeof w.room.speechStats>) => w.room.speechStats(...args),
      };
      expect((await host(api).call(owner(NEXT))).status).toBe(401);
    }
    await w.room.socketMessage(s, JSON.stringify({ t: "evt", name: "link_code", data: { link_code: NEXT } }));
    await w.room.socketMessage(s, JSON.stringify({ t: "evt", name: "tap", data: { x: 0, y: 1, code: NEXT, owner_key: OWNER } }));
    const status = await w.room.command(a, "status", {});
    expect(JSON.stringify(status)).not.toContain(NEXT);
    expect(status).toMatchObject({ ok: true, result: { relay: { events: { tap: { data: { x: 0, y: 1 } } } } } });
    s.close(1000, "offline");
    expect(await w.room.ownerActivity(NEXT, { action: "get", query: {} })).toMatchObject({ error: "unauthorized" });
    expect(await w.room.ownerActivity(OWNER, { action: "get", query: {} })).toMatchObject({ ok: true });
    expect(JSON.stringify([...w.kv.data.values()])).not.toContain(OWNER);
    const legacy = makeRoom();
    await connect(legacy.room, legacy.host, KEY, LINK, { owner_key: undefined });
    expect(await legacy.room.ownerActivity(OWNER, { action: "get", query: {} })).toMatchObject({ error: "unauthorized" });
  });

  it("expires invitations after 15 minutes even when an unchanged code is repeated at reconnect", async () => {
    let now = 0;
    const w = makeRoom({ clock: { ...realClock, now: () => now } });
    const s = await connect(w.room, w.host);
    s.close(1000, "offline");
    now += 900_000;
    await connect(w.room, w.host);
    expect(await w.room.pair(PAIR)).toMatchObject({ error: "bad_link_code" });
    await connect(w.room, w.host, KEY, NEXT);
    expect(await w.room.pair({ ...PAIR, link_code: NEXT })).toMatchObject({ ok: true, result: { status: "pending" } });
  });

  it("keeps a replacement invitation announced before the decision and rejects the used code", async () => {
    const w = makeRoom();
    const s = await connect(w.room, w.host);
    expect(await w.room.pair(PAIR)).toMatchObject({ ok: true, result: { status: "pending" } });
    await w.room.socketMessage(s, JSON.stringify({ t: "link_code", link_code: NEXT }));
    await w.room.socketMessage(s, JSON.stringify({ t: "pair.result", req: s.last("pair.request").req, ok: true, link_code: NEXT }));
    expect(await w.room.pair(PAIR)).toMatchObject({ error: "bad_link_code" });
    expect(await w.room.pair({ ...PAIR, link_code: NEXT })).toMatchObject({ ok: true, result: { status: "pending" } });
  });

  it("consumes approval once, expires uncollected records and revokes legacy unclaimed tokens by alarm", async () => {
    let now = 100;
    const clock = { ...realClock, now: () => now };
    const alarm = vi.fn(async () => {});
    const w = makeRoom({ clock, timings: { pairWindowMs: 200 }, scheduler: { setAlarm: alarm } });
    const s = await connect(w.room, w.host);
    const one = await pair(w, s);
    expect((await w.kv.list("tok:")).size).toBe(0);
    expect(alarm).toHaveBeenCalledWith(300);
    const outcomes = await Promise.all([0, 0].map((wait_ms) => w.room.pair({ device_id: DEVICE, pair_id: one, wait_ms })));
    expect(outcomes.filter((r) => r.ok)).toHaveLength(1);
    expect((await w.kv.list("tok:")).size).toBe(1);
    const abandoned = await pair(w, s, NEXT, "LAST2345");
    const legacy = `${DEVICE}.${"x".repeat(43)}`;
    const hash = await sha256Hex(legacy);
    await w.kv.put(`tok:${hash}`, { agent_name: "Old approval", created: now });
    const old = await w.kv.get<Record<string, unknown>>(`pair:${abandoned}`);
    await w.kv.put(`pair:${abandoned}`, { ...old, token: legacy });
    now = 300;
    expect(await w.room.command(legacy, "status", {})).toMatchObject({ error: "unauthorized" });
    await w.room.alarm();
    expect((await w.kv.list("pair:")).size).toBe(0);
    expect(await w.kv.get(`tok:${hash}`)).toBeUndefined();
    expect(await w.room.pair({ device_id: DEVICE, pair_id: abandoned, wait_ms: 0 })).toMatchObject({ error: "not_found" });
    const late = await pair(w, s, "LAST2345");
    now += 201;
    expect(await w.room.pair({ device_id: DEVICE, pair_id: late, wait_ms: 0 })).toMatchObject({ error: "timeout" });
    expect((await w.kv.list("tok:")).size).toBe(1);
  });

  it("caps paired agents at eight and lets the owner revoke one to free capacity", async () => {
    const w = makeRoom();
    const s = await connect(w.room, w.host);
    let last = await claim(w, await pair(w, s));
    let code = NEXT;
    for (const n of "2345678") {
      const replacement = `PAIR${n}345`;
      last = await claim(w, await pair(w, s, code, replacement));
      code = replacement;
    }
    expect(await w.room.pair({ ...PAIR, link_code: code })).toMatchObject({ error: "pair_busy" });
    const stub = { agents: (_: string, ...args: Parameters<typeof w.room.agents>) => w.room.agents(...args) };
    const h = host(stub);
    const path = `/v1/devices/${DEVICE}/agents`;
    const headers = { "x-molty-owner-key": OWNER };
    const listed = await h.call(req(path, "GET", undefined, headers));
    expect((await listed.json()).result.agents).toHaveLength(8);
    const targeted = path + "/" + await sha256Hex(last);
    expect((await h.call(req(targeted, "DELETE", undefined, { "x-molty-owner-key": code }))).status).toBe(401);
    expect((await h.call(req(targeted, "DELETE", undefined, headers))).status).toBe(200);
    expect(await w.room.command(last, "status", {})).toMatchObject({ error: "unauthorized" });
    expect(await w.room.pair({ ...PAIR, link_code: code })).toMatchObject({ ok: true });
  });

  it("constructs an unclaimed Durable Object without persisting its name on rejected RPCs", async () => {
    const storage = new MemoryKV();
    const put = vi.spyOn(storage, "put");
    vi.stubGlobal("WebSocketRequestResponsePair", class {});
    try {
      const ctx = { storage, setWebSocketAutoResponse() {}, getWebSockets: () => [] };
      const dobj = new MoltyDevice(ctx as never, { VOICE_PROVIDER: "none" } as never);
      expect(await dobj.pair(DEVICE, PAIR)).toMatchObject({ error: "device_offline" });
      expect(await dobj.ownerActivity(DEVICE, OWNER, { action: "get", query: {} })).toMatchObject({ error: "unauthorized" });
      expect(put).not.toHaveBeenCalled();
      expect(storage.data.size).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it("writes nothing for a rejected upgrade, wrong credentials or an idle hello; honors the pinned key when enrollment pauses", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const enroll = vi.fn(async () => false);
      const w = makeRoom({ enroll });
      const s = w.host.open();
      w.room.socketOpen(s);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(s.closed?.reason).toBe("hello timeout");
      expect((await connect(w.room, w.host)).closed?.code).toBe(4429);
      expect(await w.room.ownerActivity(OWNER, { action: "get", query: {} })).toMatchObject({ error: "unauthorized" });
      expect(await w.room.pair(PAIR)).toMatchObject({ error: "device_offline" });
      expect(await w.room.command(`${DEVICE}.${"z".repeat(43)}`, "status", {})).toMatchObject({ error: "unauthorized" });
      expect(w.kv.data.size).toBe(0);
      enroll.mockResolvedValueOnce(true);
      const live = await connect(w.room, w.host);
      const pinned = await w.kv.get("device");
      expect(pinned).toMatchObject({ room_id: DEVICE, key_hash: expect.any(String) });
      live.close(1000, "reconnect");
      const bad = await connect(w.room, w.host, "a".repeat(43));
      expect(bad.closed?.code).toBe(4401);
      expect((await connect(w.room, w.host)).last("welcome")).toBeDefined();
      expect(enroll).toHaveBeenCalledTimes(2);
      expect(await w.kv.get("device")).toEqual(pinned);
    } finally { vi.useRealTimers(); }
  });

  it("requires the matching device key on a disclosed new ID while welcoming legacy pins", async () => {
    const key_hash = await sha256Hex(b64Decode(KEY)!);
    const deviceId = `molty-${key_hash.slice(0, 32)}`;
    const enroll = vi.fn(async () => true);
    const w = makeRoom({ deviceId, enroll, requireBoundId: true });
    const wrong = await connect(w.room, w.host, "a".repeat(43));
    expect(wrong.closed?.code).toBe(4401);
    expect(w.kv.data.size).toBe(0);
    expect(enroll).not.toHaveBeenCalled();
    const board = await connect(w.room, w.host);
    expect(board.last("welcome")).toBeDefined();
    const pair = await w.room.pair({ ...PAIR, device_id: deviceId });
    if (!pair.ok || pair.result.status !== "pending") throw new Error(JSON.stringify(pair));
    await w.room.socketMessage(board, JSON.stringify({ t: "pair.result", req: board.last("pair.request").req, ok: true }));
    const approved = await w.room.pair({ device_id: deviceId, pair_id: pair.result.pair_id, wait_ms: 0 });
    if (!approved.ok || approved.result.status !== "approved") throw new Error(JSON.stringify(approved));
    const transport = host({ job: (id: string, token: string, job: string) => w.room.job(token, job, 0) });
    const auth = { authorization: `Bearer ${approved.result.agent_token}` };
    const job = await transport.call(req(`/v1/jobs/${deviceId}.j_missing0`, "GET", undefined, auth));
    expect(await job.json()).toMatchObject({ error: "not_found" });
    expect(transport.DEVICE.idFromName).toHaveBeenCalledWith(deviceId);
    const legacy = makeRoom({ enroll, requireBoundId: true });
    expect((await connect(legacy.room, legacy.host)).closed?.code).toBe(4403);
    await legacy.kv.put("device", { key_hash, claimed_at: 0 });
    expect((await connect(legacy.room, legacy.host, KEY, LINK, { owner_key: undefined })).last("welcome")).toBeDefined();
    expect(enroll).toHaveBeenCalledTimes(1);
  });

  it("caps the shared enrollment budget independently of the per-client limit", async () => {
    const kv = new MemoryKV();
    for (let i = 0; i < 3; i++) expect(await admitEnrollment(kv, "first", 0)).toBe(true);
    const before = new Map(kv.data);
    expect(await admitEnrollment(kv, "first", 0)).toBe(false);
    expect(kv.data).toEqual(before);
    for (let i = 0; i < 97; i++) expect(await admitEnrollment(kv, `bucket-${i}`, 0)).toBe(true);
    expect(await admitEnrollment(kv, "last", 0)).toBe(false);
    expect(await admitEnrollment(kv, "first", 3_600_000)).toBe(true);
  });

  it("forces legacy voice settings off, refuses recording and keeps audio and upstream calls at zero", async () => {
    const voice = new FakeVoice();
    voice.name = "none";
    const fetch = vi.fn(async () => new Response(null, { status: 503 }));
    const w = makeRoom({ voice, fetch, reflexKeys: { openai: "example" } });
    await w.kv.put("voicecfg", { mode: "auto", reflex: "openai", front: "on" });
    await w.kv.put("al:cfg", { transcripts: true, keep_audio: true });
    const s = await connect(w.room, w.host, KEY, LINK, { caps: ["show", "shake_talk"] });
    autoCommands(w, s);
    const agent = await claim(w, await pair(w, s));
    const voiceToken = `${DEVICE}.${"v".repeat(43)}`;
    await w.kv.put(`tok:${await sha256Hex(voiceToken)}`, { role: "voice", agent_name: "Old box" });
    expect(s.last("welcome").features).toEqual([]);
    expect(await w.room.voiceAuth(voiceToken)).toMatchObject({ error: "voice_off" });
    expect(await w.room.voiceSettings(OWNER, { action: "set", mode: "cloud", reflex: "openai" })).toMatchObject({ error: "voice_off" });
    expect(await w.room.ownerActivity(OWNER, { action: "set", keep_audio: true })).toMatchObject({ error: "voice_off" });
    expect(await w.room.ownerActivity(OWNER, { action: "get", query: {} })).toMatchObject({ result: { keep_audio: false } });
    expect(await w.room.talk(agent, { say: "Text only", listen: true })).toMatchObject({ ok: true, result: { said: "Text only", reason: "voice_off" } });
    expect(await w.room.command(agent, "listen", {})).toMatchObject({ error: "voice_off" });
    await w.room.socketMessage(s, JSON.stringify({ t: "evt", name: "shake", data: { listen: "shake-1", peak_g: 2, reversals: 3, ms: 500 } }));
    await w.room.socketMessage(s, encodeAudioFrame({ s: "shake-1", seq: 0, kind: "pcm16", rate: 16000, end: true }, new Uint8Array(64)));
    expect(s.frames().filter((f) => f.t === "cmd").map((f) => f.name)).toEqual(["show"]);
    expect(s.bins).toHaveLength(0);
    expect(voice.sttCalls).toHaveLength(0);
    expect(voice.ttsCalls).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
    expect((await w.kv.list("aud:")).size).toBe(0);
  });

  it("disables webhook registration, enqueueing and old queued delivery with pull events intact", async () => {
    const fetch = vi.fn();
    const w = makeRoom({ fetch });
    const s = await connect(w.room, w.host);
    const token = await claim(w, await pair(w, s));
    const hash = await sha256Hex(token);
    const record = await w.kv.get<Record<string, unknown>>(`tok:${hash}`);
    await w.kv.put(`tok:${hash}`, { ...record, webhook: { url: "https://hooks.example", events: ["tap"] } });
    expect(await w.room.webhook(token, { action: "set", spec: { url: "https://hooks.example" } })).toMatchObject({ error: "forbidden" });
    await w.room.socketMessage(s, JSON.stringify({ t: "evt", name: "tap", data: { x: 0, y: 1 } }));
    expect((await w.kv.list("whq:")).size).toBe(0);
    await w.kv.put(`whq:${hash}:1`, { tok: hash, seq: 1, due: 0, attempt: 0 });
    await w.room.alarm();
    expect((await w.kv.list("whq:")).size).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(await w.room.events(token, { wait_ms: 0 })).toMatchObject({ result: { events: [{ type: "tap" }] } });
  });

  it("bounds socket frames, in-flight device commands and waits across endpoints, then recovers", async () => {
    const voice = new FakeVoice();
    voice.name = "none";
    let now = 100_000;
    const w = makeRoom({ voice, clock: { ...realClock, now: () => now } });
    const s = await connect(w.room, w.host);
    const token = await claim(w, await pair(w, s));
    for (let i = 0; i < 40; i++) await w.room.socketMessage(s, '{"t":"ping"}');
    expect(s.frames().filter((f) => f.t === "pong")).toHaveLength(40);
    await w.room.socketMessage(s, '{"t":"evt","name":"tap","data":{"x":0,"y":1}}');
    expect((await w.kv.list("ev:")).size).toBe(0);
    now += 50;
    await w.room.socketMessage(s, '{"t":"evt","name":"tap","data":{"x":0,"y":1}}');
    expect((await w.kv.list("ev:")).size).toBe(1);
    await w.room.events(token, { wait_ms: 0 });
    const stop = new AbortController();
    const waits = [0, 0].map(() => w.room.events(token, { wait_ms: 10_000, signal: stop.signal }));
    const openPolls = () => [...((w.room as unknown as { polls: Map<string, number> }).polls).values()].reduce((x, y) => x + y, 0);
    await vi.waitFor(() => expect(openPolls()).toBe(2));
    expect(await w.room.job(token, `${DEVICE}.j_example`, 1000)).toMatchObject({ error: "too_many_polls" });
    stop.abort();
    await Promise.all(waits);
    now += 10_000;
    const running = [0, 0, 0, 0].map(() => w.room.command(token, "show", { text: "waiting" }));
    await vi.waitFor(() => expect(s.frames().filter((f) => f.t === "cmd")).toHaveLength(4));
    expect(await w.room.command(token, "show", { text: "overflow" })).toMatchObject({ error: "rate_limited" });
    for (const f of s.frames().filter((f) => f.t === "cmd")) {
      await w.room.socketMessage(s, JSON.stringify({ t: "res", id: f.id, ok: true }));
    }
    await Promise.all(running);
    autoCommands(w, s);
    expect(await w.room.command(token, "show", { text: "recovered" })).toMatchObject({ ok: true });
  });
  it("approves a real invitation, rotates codes, finishes a command and revokes tokens with no event capacity", async () => {
    const voice = new FakeVoice();
    voice.name = "none";
    const w = makeRoom({ voice, clock: { ...realClock, now: () => 100_000 } });
    const s = await connect(w.room, w.host);
    for (let i = 0; i < 40; i++) await w.room.socketMessage(s, '{"t":"ping"}');
    await w.room.socketMessage(s, JSON.stringify({ t: "link_code", link_code: NEXT }));
    const token = await claim(w, await pair(w, s, NEXT, "CODE2345"));
    autoCommands(w, s);
    expect(await w.room.command(token, "show", { text: "hello" })).toMatchObject({ ok: true });
    await w.room.socketMessage(s, '{"t":"forget"}');
    expect(s.closed?.code).toBe(4410);
    expect((await w.kv.list("tok:")).size).toBe(0);
    expect(await w.room.command(token, "status", {})).toMatchObject({ error: "unauthorized" });
    expect((await connect(w.room, w.host)).closed?.code).toBe(4410);
  });

  it("preserves terminal ask, package and update results under a full frame budget and bounds link-code writes", async () => {
    const voice = new FakeVoice();
    voice.name = "none";
    let now = 100_000;
    const clock = { ...realClock, now: () => now };
    const w = makeRoom({ voice, clock });
    const s = await connect(w.room, w.host, KEY, LINK, { caps: ["ask", "pkg", "update"] });
    autoCommands(w, s);
    const token = await claim(w, await pair(w, s));
    const drainFrames = async () => {
      for (let i = 0; i < 40; i++) await w.room.socketMessage(s, '{"t":"ping"}');
    };

    // Tapped answer survives a full frame budget and stays readable as a done job.
    const askCall = w.room.ask(token, { options: ["yes", "no"] });
    await vi.waitFor(() => expect(s.last("cmd")?.name).toBe("ask"));
    const askJob = (s.last("cmd").args as { job: string }).job;
    await flush();
    await drainFrames();
    await w.room.socketMessage(s, JSON.stringify({ t: "evt", name: "answer", data: { job: askJob, index: 0, label: "yes" } }));
    expect(await askCall).toMatchObject({ ok: true, result: { index: 0, answer: "yes" } });
    expect(await w.room.job(token, askJob, 0)).toMatchObject({
      ok: true,
      result: { job: askJob, status: "done", result: { index: 0, answer: "yes" } },
    });

    // Completed package installation survives a full frame budget once, and duplicate events stay bounded.
    const pkgArgs = { id: "example", name: "Example", size: 20, sha256: "a".repeat(64), url: "https://raw.githubusercontent.com/example/packages/main/example.json" };
    const install = await w.room.command(token, "pkg.install", pkgArgs);
    expect(install.ok).toBe(true);
    const pkgJob = (install as { ok: true; result: { job: string } }).result.job;
    await drainFrames();
    await w.room.socketMessage(s, JSON.stringify({ t: "evt", name: "pkg", data: { job: pkgJob, state: "installed", id: "example", version: "1.0.0" } }));
    await w.room.socketMessage(s, JSON.stringify({ t: "evt", name: "pkg", data: { job: pkgJob, state: "installed", id: "example", version: "1.0.0" } }));
    await flush();
    expect(await w.room.job(token, pkgJob, 0)).toMatchObject({
      ok: true,
      result: { job: pkgJob, status: "done", result: { installed: "example", version: "1.0.0" } },
    });

    // Successive link-code rotations are bounded by their own time budget even sequentially.
    const update = vi.spyOn(w.kv, "update");
    update.mockClear();
    const codes = ["AAAA2222", "BBBB2222", "CCCC2222", "DDDD2222", "EEEE2222", "FFFF2222"];
    for (const code of codes) {
      await w.room.socketMessage(s, JSON.stringify({ t: "link_code", link_code: code }));
    }
    const linkWrites = () => update.mock.calls.filter(([k]) => k === "link").length;
    expect(linkWrites()).toBe(4);
    expect(await w.kv.get("link")).toMatchObject({ code: "DDDD2222" });
    now += 15_000;
    await w.room.socketMessage(s, JSON.stringify({ t: "link_code", link_code: "GGGG2222" }));
    expect(linkWrites()).toBe(5);
    expect(await w.kv.get("link")).toMatchObject({ code: "GGGG2222" });
    update.mockRestore();
  });

  const updateBoard = "waveshare-esp32-s3-touch-lcd-1.46";
  const updateReleases: ReleaseSource = {
    latest: async () => ({
      state: "fresh",
      checked_at: 1,
      release: {
        version: "0.2.0",
        tag: "v0.2.0",
        prerelease: false,
        published_at: "2026-11-01T10:00:00Z",
        notes_url: "https://github.com/example/molty/releases/tag/v0.2.0",
        notes: "notes",
        boards: {
          [updateBoard]: {
            name: `molty-0.2.0-${updateBoard}-ota.bin`,
            url: `https://github.com/example/molty/releases/download/v0.2.0/molty-0.2.0-${updateBoard}-ota.bin`,
            size: 1234567,
            sha256: "d".repeat(64),
          },
        },
      },
    }),
  };

  it("keeps the accepted update deadline under a full frame budget and settles as updated on reconnect", async () => {
    const voice = new FakeVoice();
    voice.name = "none";
    let now = 100_000;
    const clock = { ...realClock, now: () => now };
    const timings = { talkBudgetMs: 0, updateConfirmMs: 60_000, askGraceMs: 5_000, updateMs: 300_000 };
    const w = makeRoom({ voice, clock, releases: updateReleases, timings });
    const hello = { fw: "0.1.0", board: updateBoard, caps: ["ask", "pkg", "update"] };
    const s = await connect(w.room, w.host, KEY, LINK, hello);
    autoCommands(w, s);
    const token = await claim(w, await pair(w, s));

    const started = await w.room.update(token, {});
    expect(started).toMatchObject({ ok: true, result: { status: "pending", phase: "confirm" } });
    const job = (started as { ok: true; result: { job: string } }).result.job;
    await vi.waitFor(() => expect(s.last("cmd")?.name).toBe("update"));
    await flush();

    // Exhaust the ordinary frame allowance before the owner accepts.
    for (let i = 0; i < 40; i++) await w.room.socketMessage(s, '{"t":"ping"}');
    await w.room.socketMessage(s, JSON.stringify({ t: "evt", name: "update", data: { job, state: "accepted" } }));

    // Advance past the shorter confirmation window, still inside the longer update window.
    now += 70_000;
    expect(await w.room.job(token, job, 0)).toMatchObject({
      ok: true,
      result: { job, status: "running", phase: "accepted" },
    });

    // Board comes back on the requested firmware and settles the update as done.
    s.close(1000, "restart");
    await connect(w.room, w.host, KEY, null, { ...hello, fw: "0.2.0" });
    expect(await w.room.job(token, job, 0)).toMatchObject({
      ok: true,
      result: { job, status: "done", result: { outcome: "updated", from: "0.1.0", to: "0.2.0" } },
    });
  });

  it("reads stored update state at most once a wake for update frames, with no update pending", async () => {
    const voice = new FakeVoice();
    voice.name = "none";
    const w = makeRoom({ voice, clock: { ...realClock, now: () => 100_000 }, releases: updateReleases });
    const s = await connect(w.room, w.host, KEY, LINK, { fw: "0.1.0", board: updateBoard, caps: ["update"] });
    for (let i = 0; i < 40; i++) await w.room.socketMessage(s, '{"t":"ping"}');
    const get = vi.spyOn(w.kv, "get");
    get.mockClear();
    for (let i = 0; i < 50; i++) {
      await w.room.socketMessage(s, JSON.stringify({ t: "evt", name: "update", data: { job: `x${i}`, state: i % 2 ? "failed" : "downloading" } }));
    }
    expect(get.mock.calls.filter(([k]) => k === "upd").length).toBeLessThanOrEqual(1);
    get.mockRestore();
  });

  it("settles a declined or failed update from stored state after room recreation with an empty frame budget", async () => {
    const voice = new FakeVoice();
    voice.name = "none";
    const clock = { ...realClock, now: () => 100_000 };
    const timings = { talkBudgetMs: 0, updateConfirmMs: 60_000, askGraceMs: 5_000, updateMs: 300_000 };
    const kv = new MemoryKV();
    const host = new FakeHost();
    const w = makeRoom({ kv, host, voice, clock, releases: updateReleases, timings });
    const s = await connect(w.room, host, KEY, LINK, { fw: "0.1.0", board: updateBoard, caps: ["update"] });
    autoCommands(w, s);
    const token = await claim(w, await pair(w, s));

    // Start an update, recreate the room with the live socket and stored job, exhaust frames, then decline.
    const first = await w.room.update(token, {});
    expect(first).toMatchObject({ ok: true, result: { status: "pending", phase: "confirm" } });
    const declineJob = (first as { ok: true; result: { job: string } }).result.job;
    await vi.waitFor(() => expect(s.last("cmd")?.name).toBe("update"));
    await flush();

    const recreated1 = makeRoom({ kv, host, voice, clock, releases: updateReleases, timings });
    for (let i = 0; i < 40; i++) await recreated1.room.socketMessage(s, '{"t":"ping"}');
    await recreated1.room.socketMessage(s, JSON.stringify({ t: "evt", name: "update", data: { job: declineJob, state: "declined" } }));
    expect(await recreated1.room.job(token, declineJob, 0)).toMatchObject({
      ok: true,
      result: { job: declineJob, status: "done", result: { outcome: "declined", current: "0.1.0", latest: "0.2.0" } },
    });

    // Repeat for a device-reported failure after room recreation with the frame allowance empty.
    autoCommands(recreated1, s);
    const second = await recreated1.room.update(token, {});
    expect(second).toMatchObject({ ok: true, result: { status: "pending", phase: "confirm" } });
    const failJob = (second as { ok: true; result: { job: string } }).result.job;
    await flush();

    const recreated2 = makeRoom({ kv, host, voice, clock, releases: updateReleases, timings });
    for (let i = 0; i < 40; i++) await recreated2.room.socketMessage(s, '{"t":"ping"}');
    await recreated2.room.socketMessage(s, JSON.stringify({ t: "evt", name: "update", data: { job: failJob, state: "failed", error: "sha256 mismatch" } }));
    expect(await recreated2.room.job(token, failJob, 0)).toMatchObject({
      ok: true,
      result: { job: failJob, status: "failed", error: "update_failed" },
    });
  });

  it("keeps legacy board pairings working after switching to a bound-id relay and back", async () => {
    const legacyId = "molty-yz23456789";
    const keyHash = await sha256Hex(b64Decode(KEY)!);
    const boundId = `molty-${keyHash.slice(0, 32)}`;
    const legacyToken = `${legacyId}.${"b".repeat(43)}`;
    // Original relay (workers.dev / relay.molty.uno sharing the same DO namespace) has the legacy pin and token.
    const orig = makeRoom({ deviceId: legacyId, requireBoundId: true });
    await orig.kv.put("device", { key_hash: keyHash, claimed_at: 100 });
    await orig.kv.put(`tok:${await sha256Hex(legacyToken)}`, { agent_name: "Original agent" });
    // Second relay requires a key-bound ID and has no pin for the legacy ID.
    const secondLegacy = makeRoom({ deviceId: legacyId, requireBoundId: true });
    expect((await connect(secondLegacy.room, secondLegacy.host, KEY, LINK, { id: legacyId })).closed?.code).toBe(4403);
    const secondBound = makeRoom({ deviceId: boundId, requireBoundId: true });
    const boundSock = await connect(secondBound.room, secondBound.host, KEY, LINK, { id: boundId });
    expect(boundSock.last("welcome")).toBeDefined();
    // Switching back to the original relay with the preserved legacy ID keeps the original agent working.
    const origSock = await connect(orig.room, orig.host, KEY, LINK, { id: legacyId });
    expect(origSock.last("welcome")).toBeDefined();
    autoCommands(orig, origSock);
    expect(await orig.room.command(legacyToken, "status", {})).toMatchObject({ ok: true });
  });

  it("returns pickup IDs at wait capacity through REST and MCP and prompts only once", async () => {
    const w = makeRoom();
    const s = await connect(w.room, w.host, KEY, LINK, { caps: ["pkg"] });
    const runningJob = `${DEVICE}.j_install0`;
    const callers = Array.from({ length: 8 }, (_, i) => `${DEVICE}.${String(i).repeat(43)}`);
    for (const token of callers) await w.kv.put(`tok:${await sha256Hex(token)}`, { agent_name: "Test", claimed: true });
    const stop = new AbortController();
    const waits = callers.flatMap((token) => [0, 0].map(() => w.room.events(token, { wait_ms: 10_000, signal: stop.signal })));
    const token = callers[0];
    const auth = { authorization: `Bearer ${token}` };
    await vi.waitFor(async () => expect(await w.room.job(token, runningJob, 1000)).toMatchObject({ error: "too_many_polls" }));
    await w.room.revoke(callers[7]);
    autoCommands(w, s);
    const h = host({
      pair: (_: string, data: Parameters<typeof w.room.pair>[0]) => w.room.pair(data),
      command: (_: string, t: string, name: string, args: unknown) => w.room.command(t, name, args),
      job: (_: string, t: string, id: string, wait: number) => w.room.job(t, id, wait),
      events: (_: string, t: string) => w.room.events(t, { wait_ms: 0 }),
      tokenInfo: (_: string, t: string) => w.room.tokenInfo(t),
    });
    try {
      const start = await h.call(req("/v1/pair", "POST", { ...PAIR, wait_s: 8 }));
      expect(start.status).toBe(202);
      const data = await start.json() as { pair_id: string };
      expect(data.pair_id).toMatch(/^p_/);
      const pickup = rpc(1, "tools/call", { name: "molty_pair", arguments: { device_id: DEVICE, pair_id: data.pair_id, wait_s: 8 } });
      expect(await (await h.call(req("/mcp", "POST", pickup))).json()).toMatchObject({ result: { structuredContent: { status: "pending", pair_id: data.pair_id } } });
      expect(s.frames().filter((f) => f.t === "pair.request")).toHaveLength(1);
      await w.room.socketMessage(s, JSON.stringify({ t: "pair.result", req: s.last("pair.request").req, ok: true, link_code: NEXT }));
      expect(await (await h.call(req("/mcp", "POST", pickup))).json()).toMatchObject({ result: { structuredContent: { status: "approved", agent_token: expect.any(String) } } });

      const args = { id: "example", name: "Example", size: 20, sha256: "a".repeat(64), url: "https://raw.githubusercontent.com/example/packages/main/example.json" };
      const install = await h.call(req(`/v1/devices/${DEVICE}/cmd`, "POST", { name: "pkg.install", args, wait: true }, auth));
      expect(install.status).toBe(202);
      const { result } = await install.json() as { result: { job: string } };
      expect(result).toMatchObject({ job: expect.stringContaining(".j_"), status: "pending" });
      await w.room.socketMessage(s, JSON.stringify({ t: "evt", name: "pkg", data: { job: result.job, state: "installed", id: args.id, version: "1.0.0" } }));
      expect(await (await h.call(req(`/v1/jobs/${result.job}`, "GET", undefined, auth))).json()).toMatchObject({
        job: result.job, status: "done", result: { installed: args.id },
      });

      const askInstall = rpc(2, "tools/call", { name: "molty_package", arguments: { op: "install", ...args, wait: true } });
      expect(await (await h.call(req("/mcp", "POST", askInstall, auth))).json()).toMatchObject({
        result: { isError: false, structuredContent: { job: expect.stringContaining(".j_"), status: "pending" } },
      });
      expect(s.frames().filter((f) => f.t === "cmd" && f.name === "pkg.install")).toHaveLength(2);
    } finally {
      stop.abort();
      await Promise.all(waits);
    }
  });

  it("enforces 60 commands per token per minute across room reloads", async () => {
    let now = 100_000;
    const clock = { ...realClock, now: () => now };
    const w = makeRoom({ clock });
    const sock = await connect(w.room, w.host);
    autoCommands(w, sock);
    const token = await claim(w, await pair(w, sock));
    for (let i = 0; i < 60; i++) expect((await w.room.command(token, "show", { text: "hello" })).ok).toBe(true);
    const fresh = makeRoom({ clock, kv: w.kv, host: w.host });
    const before = new Map(w.kv.data);
    expect(await fresh.room.command(token, "show", { text: "over limit" })).toMatchObject({ error: "rate_limited" });
    expect(w.kv.data).toEqual(before);
    now += 60_000;
    autoCommands(fresh, sock);
    expect((await fresh.room.command(token, "show", { text: "new window" })).ok).toBe(true);
  });

});

describe("shared upstream work", () => {
  it("uses one catalog and skill refresh for concurrent rooms, with a stale cache and backoff", async () => {
    let now = 0;
    let offline = false;
    const fetch = vi.fn(async (r: Request) => {
      if (offline) return new Response(null, { status: 503 });
      return r.url.endsWith("CHANGES.md") ? new Response("## 2026.11.29\n") : Response.json({});
    });
    const clock = { ...realClock, now: () => now };
    const background: Promise<void>[] = [];
    const cache = new MemoryKV();
    const github = githubMetadata(fetch, clock, "test-ref", (p) => background.push(p), cache);
    const w = [makeRoom({ clock, github }), makeRoom({ clock, github })];
    const tokens = await Promise.all(w.map(async (r) => {
      const sock = await connect(r.room, r.host);
      autoCommands(r, sock);
      return claim(r, await pair(r, sock));
    }));
    const rooms = (name: string) => Promise.all(w.map((r, i) => r.room.command(tokens[i], name, {})));
    await rooms("pkg.available");
    await rooms("status");
    await Promise.all(background);
    expect(fetch).toHaveBeenCalledTimes(2);
    const restarted = githubMetadata(fetch, clock, "test-ref", undefined, cache);
    expect((await restarted.packages()).ok).toBe(true);
    expect(await restarted.skill()).toBe("2026.11.29");
    expect(fetch).toHaveBeenCalledTimes(2);
    now = 300_001;
    offline = true;
    const stale = await rooms("pkg.available");
    expect(stale.every((r) => r.ok)).toBe(true);
    await rooms("pkg.available");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("shares one edge release snapshot even for distinct board names", async () => {
    const saved = new Map([["https://relay.test/v1/releases/latest", Response.json({ ok: true, latest: null, board: null })]]);
    const cache = { match: async (k: Request) => saved.get(k.url)?.clone(), put: async (k: Request, r: Response) => { saved.set(k.url, r); } };
    const latest = vi.fn(async () => ({ release: null, state: "fresh" as const, checked_at: 1 }));
    for (const board of ["example-one", "example-two"]) {
      const response = await servePublicRelease(req(`/v1/releases/latest?board=${board}`), { latest }, { cache });
      expect(await response.json()).toMatchObject({ board: null, release_check: "fresh" });
    }
    expect(latest).toHaveBeenCalledOnce();
    expect(saved.size).toBe(2);
  });
});
