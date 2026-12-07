// Voice box: pairing with role "voice", token role isolation both ways, the voice
// socket (replace, drop), provider selection by voice_mode with fallback, streaming
// STT during the listen, the timings' provider field and the owner (console) API.
import { describe, expect, it } from "vitest";
import type { RelayBackend } from "../src/core/api.js";
import { decodeAudioFrame, encodeAudioFrame } from "../src/core/protocol.js";
import { DEFAULT_TIMINGS, type DeviceRoom } from "../src/core/room.js";
import { handleMcp } from "../src/surfaces/mcp.js";
import { handleRest } from "../src/surfaces/rest.js";
import { OWNER, DEVICE, type FakeHost, type FakeSocket, LINK, connect, makeRoom, spoken } from "./helpers.js";

const FAST = { cmdTimeoutMs: 300, pairWindowMs: 400, sayChunkSamples: 1600, sayLeadFrames: 2, listenGraceMs: 200, sayDoneGraceMs: 300, boxSttFinalMs: 300 };
const NEXT = ["NEWC2345", "NEWD2345", "NEWE2345", "NEWF2345"];

/**
 * A device that answers cmds, plays say streams, and streams a listen as `chunks` chunks
 * 30 ms apart, then the end frame. `listen_stop {job, reason?}` (firmware with the cap) ends it at
 * once with that reason (turn_end when absent), like link_audio.c.
 */
function device(room: DeviceRoom, sock: FakeSocket, o: { chunks?: number; ack?: string } = {}) {
  const chunks = o.chunks ?? 3;
  let timers: ReturnType<typeof setTimeout>[] = [];
  const log: Array<{ at: number; kind: string; name?: string; args?: any; bytes?: number }> = [];
  let codes = 0;
  const text = sock.sendText.bind(sock);
  const bin = sock.sendBinary.bind(sock);
  sock.sendText = (t: string) => {
    text(t);
    const f = JSON.parse(t);
    if (f.t === "cmd") {
      log.push({ at: Date.now(), kind: "cmd", name: f.name, args: f.args });
      // firmware with the ack cap reports the acknowledgement it will do in the listen's answer
      const result = f.name === "listen" && o.ack ? { job: f.args.job, ack: o.ack } : {};
      setTimeout(() => void room.socketMessage(sock, JSON.stringify({ t: "res", id: f.id, ok: true, result })), 1);
      if (f.name === "listen") {
        const job = f.args.job;
        let seq = 0;
        const chunk = () => encodeAudioFrame({ s: job, seq: seq++, kind: "pcm16", rate: 16000, end: false }, new Uint8Array(new Int16Array(1600).fill(4000 + seq).buffer));
        const end = (reason: string) => {
          log.push({ at: Date.now(), kind: "end", name: reason });
          void room.socketMessage(sock, new TextEncoder().encode(JSON.stringify({ s: job, seq: seq++, kind: "pcm16", rate: 16000, end: true, reason, speech_ms: 250 })));
        };
        timers = [];
        for (let i = 0; i < chunks; i++) timers.push(setTimeout(() => void room.socketMessage(sock, chunk()), 10 + 30 * i));
        timers.push(setTimeout(() => end(chunks > 3 ? "max" : "silence"), 20 + 30 * chunks));
      }
      if (f.name === "listen_stop") {
        for (const t of timers) clearTimeout(t);
        timers = [];
        setTimeout(() => void room.socketMessage(sock, new TextEncoder().encode(JSON.stringify({ s: f.args.job, seq: 99, kind: "pcm16", rate: 16000, end: true, reason: f.args.reason ?? "turn_end" }))), 2);
      }
    }
    if (f.t === "pair.request") setTimeout(() => void room.socketMessage(sock, JSON.stringify({ t: "pair.result", req: f.req, ok: true, link_code: NEXT[codes++] })), 2);
  };
  sock.sendBinary = (b: Uint8Array) => {
    bin(b);
    const fr = decodeAudioFrame(b)!;
    const nl = b.indexOf(10);
    log.push({ at: Date.now(), kind: "frame", args: JSON.parse(new TextDecoder().decode(nl < 0 ? b : b.subarray(0, nl))), bytes: nl < 0 ? 0 : b.length - nl - 1 });
    if (fr.header.end) setTimeout(() => void room.socketMessage(sock, JSON.stringify({ t: "evt", name: "say.done", data: { job: fr.header.s } })), 5);
  };
  return { log };
}

interface BoxOpts {
  maskedHold?: string;
  finalLanguage?: "en" | "es";
  /** Never answer tts / stt (a hung box). */
  silent?: boolean;
  stt?: boolean;
  tts?: boolean;
  /** Send stt.turn_end after this many audio chunks (the box's end-of-turn); `twice` repeats it. */
  turnEndAfter?: number;
  twice?: boolean;
  /** Send stt.turn_end {reason:"no_speech"} after this many audio chunks (nobody spoke). */
  noSpeechAfter?: number;
  /** TTS word timings (Kyutai's Text messages): tts.word {i, start_s: 0.05 + 0.1·i} per word but the last, before the audio. */
  words?: boolean;
  /** TTS: first audio this long after the request (default 5 ms). */
  delayMs?: number;
  /** TTS: stream like Kyutai — `frames` frames of 1280 samples (80 ms), one every `everyMs`, instead of one 3200-sample frame. */
  stream?: { frames: number; everyMs: number; samples?: number; failAfterMs?: number };
}

/** A voice box on the relay's voice socket: synthesises 3200 samples per tts, transcribes by counting the chunks it got. */
function box(room: DeviceRoom, sock: FakeSocket, o: BoxOpts = {}) {
  const got: Record<string, Array<{ at: number; bytes: number }>> = {};
  const tts: any[] = [];
  const control: any[] = [];
  const frames: number[] = []; // when the box sent each audio frame (stream): what the relay's pacing is timed against
  const cancels: number[] = []; // when the box sent its error end (stream.failAfterMs): the moment a cancel is timed from
  const text = sock.sendText.bind(sock);
  const say = (m: unknown) => void room.socketMessage(sock, JSON.stringify(m));
  sock.sendText = (t: string) => {
    text(t);
    const f = JSON.parse(t);
    control.push(f);
    if (o.silent) return;
    if (f.t === "tts") {
      tts.push({ ...f, at: Date.now() });
      setTimeout(() => {
        if (sock.closed) return;
        if (o.words) for (const bad of [{ i: 0, start_s: -1 }, { i: 0, start_s: 9999 }, { i: 0, start_s: "x" }, { i: 0.5, start_s: 0 }, { i: -1, start_s: 0 }]) say({ t: "tts.word", id: f.id, ...bad });
        if (o.words) f.text.split(" ").slice(0, -1).forEach((_: string, i: number) => say({ t: "tts.word", id: f.id, i, text: "x", start_s: 0.05 + 0.1 * i }));
        if (o.stream) {
          const { frames: n, everyMs, samples = 1280, failAfterMs } = o.stream;
          for (let k = 0; k < n; k++)
            setTimeout(() => {
              if (sock.closed) return;
              frames.push(Date.now());
              void room.socketMessage(sock, encodeAudioFrame({ s: f.id, seq: k, kind: "pcm16", rate: 16000, end: false }, new Uint8Array(new Int16Array(samples).fill(500).buffer)));
              if (k === n - 1 && failAfterMs === undefined) say({ t: "tts.end", id: f.id });
            }, k * everyMs);
          if (failAfterMs !== undefined) setTimeout(() => (cancels.push(Date.now()), say({ t: "tts.end", id: f.id, error: "cancelled" })), failAfterMs);
          return;
        }
        void room.socketMessage(sock, encodeAudioFrame({ s: f.id, seq: 0, kind: "pcm16", rate: 16000, end: false }, new Uint8Array(new Int16Array(3200).fill(500).buffer)));
        say({ t: "tts.end", id: f.id });
      }, o.delayMs ?? 5);
    }
    if (f.t === "opener" && o.maskedHold) setTimeout(() => say({ t: "opener.result", id: f.id, text: o.maskedHold }), 5);
    if (f.t === "stt.start") got[f.id] = [];
    if (f.t === "stt.end") setTimeout(() => !sock.closed && say({ t: "stt.final", id: f.id, text: `box heard ${got[f.id].length} chunks`, ms: { final: 3 }, language: o.finalLanguage }), 5);
  };
  sock.sendBinary = (b: Uint8Array) => {
    const fr = decodeAudioFrame(b)!;
    const list = got[fr.header.s];
    list?.push({ at: Date.now(), bytes: fr.payload.byteLength });
    if (list && o.noSpeechAfter !== undefined && list.length === o.noSpeechAfter) say({ t: "stt.turn_end", id: fr.header.s, reason: "no_speech" });
    if (list && o.turnEndAfter !== undefined && list.length === o.turnEndAfter) {
      say({ t: "stt.turn_end", id: fr.header.s });
      if (o.twice) say({ t: "stt.turn_end", id: fr.header.s });
    }
  };
  const hello = () => room.socketMessage(sock, JSON.stringify({ t: "voice.hello", ...(o.maskedHold ? { engine: "phone", opener: true, mask_holds: true } : {}), name: "gpu box", version: "0.1.0", voices: ["a.wav", "b.wav"], stt: o.stt ?? true, tts: o.tts ?? true }));
  return { got, tts, control, hello, cancels, frames };
}

async function pairAs(room: DeviceRoom, link: string, name: string, role?: "agent" | "voice") {
  const out = await room.pair({ device_id: DEVICE, link_code: link, agent_name: name, ...(role ? { role } : {}) });
  if (!out.ok || out.result.status !== "approved") throw new Error(JSON.stringify(out));
  return out.result;
}

async function openBox(room: DeviceRoom, host: FakeHost, token: string, o: BoxOpts = {}) {
  const auth = await room.voiceAuth(token);
  if (!auth.ok) throw new Error(JSON.stringify(auth));
  const sock = host.open();
  room.voiceOpen(sock, auth.result.hash);
  const b = box(room, sock, o);
  await b.hello();
  return { sock, ...b };
}

async function setup(o: { box?: BoxOpts | false; keepClosing?: boolean; caps?: string[]; chunks?: number; timings?: Record<string, number>; ack?: string; realVoiceCheck?: boolean } = {}) {
  const ctx = makeRoom({ timings: { ...FAST, ...o.timings }, ...(o.box && o.box.maskedHold ? { defaultFirstWords: "opener" as const } : {}), ...(o.realVoiceCheck ? { voiced: undefined } : {}) });
  ctx.host.keepClosing = !!o.keepClosing;
  const sock = await connect(ctx.room, ctx.host, undefined, LINK, o.caps ? { caps: o.caps } : {});
  const dev = device(ctx.room, sock, { chunks: o.chunks, ack: o.ack });
  const agent = await pairAs(ctx.room, LINK, "talker");
  const voice = await pairAs(ctx.room, NEXT[0], "gpu box", "voice");
  const b = o.box === false ? undefined : await openBox(ctx.room, ctx.host, voice.agent_token, o.box || {});
  const backend: RelayBackend = { device: () => ctx.room };
  return { ...ctx, sock, dev, token: agent.agent_token, voiceToken: voice.agent_token, box: b, backend, link: NEXT[1] };
}

const until = async (cond: () => boolean, ms = 1000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
};

const rest = async (b: RelayBackend, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await handleRest(new Request(`https://relay.test${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), b);
  return { status: r.status, headers: r.headers, body: r.status === 204 ? null : ((await r.json()) as any) };
};

describe("voice box pairing", () => {
  it("role voice: same tap flow, the device is told it is a voice box, the token is marked voice", async () => {
    const { room, host, kv } = makeRoom({ timings: FAST });
    const s = await connect(room, host);
    device(room, s);
    const r = await pairAs(room, LINK, "gpu box", "voice");
    expect(r).toMatchObject({ status: "approved", role: "voice", agent_name: "gpu box", device_id: DEVICE });
    expect(s.last("pair.request").agent_name).toBe("voice box · gpu box");
    const recs = [...(await kv.list<any>("tok:")).values()];
    expect(recs).toEqual([{ agent_name: "gpu box", created: expect.any(Number), claimed: true, role: "voice" }]);
    // no inbox cursor for a box
    expect((await kv.list("cur:")).size).toBe(0);
    // a name that already says it is not prefixed twice
    await pairAs(room, NEXT[0], "Voice box upstairs", "voice");
    expect(s.last("pair.request").agent_name).toBe("Voice box upstairs");
  });

  it("agent pairing is unchanged: no role anywhere, name shown verbatim", async () => {
    const { room, host, kv } = makeRoom({ timings: FAST });
    const s = await connect(room, host);
    device(room, s);
    const r = await pairAs(room, LINK, "Claude");
    expect(Object.keys(r).sort()).toEqual(["agent_name", "agent_token", "api_version", "code", "device_id", "status"]);
    expect(s.last("pair.request").agent_name).toBe("Claude");
    expect([...(await kv.list<any>("tok:")).values()][0]).not.toHaveProperty("role");
    const b: RelayBackend = { device: () => room };
    // REST pair reply keeps its exact shape for agents, and adds role only for a box
    const agent = await rest(b, "POST", "/v1/pair", { device_id: DEVICE, link_code: NEXT[0], agent_name: "rest agent" });
    expect(Object.keys(agent.body).sort()).toEqual(["agent_name", "agent_token", "api_version", "code", "device_id", "ok"]);
    const voice = await rest(b, "POST", "/v1/pair", { device_id: DEVICE, link_code: NEXT[1], agent_name: "box", role: "voice" });
    expect(voice.body).toMatchObject({ ok: true, role: "voice" });
    expect((await rest(b, "POST", "/v1/pair", { device_id: DEVICE, link_code: NEXT[2], agent_name: "x", role: "admin" })).body).toMatchObject({ ok: false, error: "invalid_args" });
  });

  it("one box per device: pairing a new box revokes the old token and closes its socket", async () => {
    const w = await setup();
    const second = await pairAs(w.room, w.link, "new box", "voice");
    expect(w.box!.sock.closed?.code).toBe(4401);
    expect(await w.room.voiceAuth(w.voiceToken)).toMatchObject({ ok: false, error: "unauthorized" });
    expect((await w.room.voiceAuth(second.agent_token)).ok).toBe(true);
    // agents are untouched
    expect((await w.room.command(w.token, "mood", { mood: "happy" })).ok).toBe(true);
  });
});

describe("token roles are isolated", () => {
  it("a voice token is refused (forbidden) on every agent call, room and surfaces", async () => {
    const w = await setup();
    const v = w.voiceToken;
    const forbidden = { ok: false, error: "forbidden" };
    expect(await w.room.command(v, "status", {})).toMatchObject(forbidden);
    expect(await w.room.command(v, "say", { text: "hi" })).toMatchObject(forbidden);
    expect(await w.room.talk(v, {})).toMatchObject(forbidden);
    expect(await w.room.ask(v, { options: ["ok"] })).toMatchObject(forbidden);
    expect(await w.room.job(v, `${DEVICE}.j_aaaaaaaaaaaaaaaa`, 0)).toMatchObject(forbidden);
    expect(await w.room.events(v, { wait_ms: 0 })).toMatchObject(forbidden);
    expect(await w.room.webhook(v, { action: "get" })).toMatchObject(forbidden);
    expect(await w.room.updates(v)).toMatchObject(forbidden);
    expect(await w.room.update(v, {})).toMatchObject(forbidden);
    const auth = { authorization: `Bearer ${v}` };
    expect((await rest(w.backend, "POST", `/v1/devices/${DEVICE}/cmd`, { name: "status" }, auth)).status).toBe(403);
    expect((await rest(w.backend, "POST", `/v1/devices/${DEVICE}/talk`, {}, auth)).status).toBe(403);
    expect((await rest(w.backend, "GET", `/v1/devices/${DEVICE}/events`, undefined, auth)).status).toBe(403);
    expect((await rest(w.backend, "GET", "/v1/webhook", undefined, auth)).status).toBe(403);
    const mcp = await handleMcp(
      new Request("https://relay.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "molty_status", arguments: {} } }),
      }),
      w.backend,
    );
    const res = ((await mcp.json()) as any).result;
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ ok: false, error: "forbidden" });
    // the agent token still works
    expect((await w.room.command(w.token, "status", {})).ok).toBe(true);
  });

  it("an agent token is refused on the voice socket; garbage is unauthorized", async () => {
    const w = await setup({ box: false });
    expect(await w.room.voiceAuth(w.token)).toMatchObject({ ok: false, error: "forbidden" });
    expect(await w.room.voiceAuth(`${DEVICE}.${"A".repeat(43)}`)).toMatchObject({ ok: false, error: "unauthorized" });
    expect((await w.room.voiceAuth(w.voiceToken)).ok).toBe(true);
  });

  it("revoking a voice token works (DELETE /v1/token) and closes its socket; the box no longer serves", async () => {
    const w = await setup();
    const r = await rest(w.backend, "DELETE", "/v1/token", undefined, { authorization: `Bearer ${w.voiceToken}` });
    expect(r.body).toMatchObject({ ok: true, result: { revoked: true } });
    expect(w.box!.sock.closed?.code).toBe(4401);
    expect(await w.room.voiceAuth(w.voiceToken)).toMatchObject({ ok: false, error: "unauthorized" });
    const say = await w.room.command(w.token, "status", {});
    expect(say.ok && (say.result.relay as any).voice).toBe("fake");
  });

  it("a voice socket whose token was revoked meanwhile cannot greet", async () => {
    const w = await setup({ box: false });
    const auth = await w.room.voiceAuth(w.voiceToken);
    if (!auth.ok) throw new Error();
    const sock = w.host.open();
    w.room.voiceOpen(sock, auth.result.hash);
    for (const [k, t] of await w.kv.list<any>("tok:")) if (t.role === "voice") await w.kv.delete(k);
    await box(w.room, sock).hello();
    expect(sock.closed?.code).toBe(4401);
  });
});

describe("voice socket", () => {
  it("is invisible to the device side: no device command goes to it, a new device socket does not close it", async () => {
    const w = await setup();
    expect((await w.room.command(w.token, "mood", { mood: "happy" })).ok).toBe(true);
    expect(w.box!.control.filter((f) => f.t === "cmd")).toHaveLength(0);
    // a burst of unauthenticated device sockets: the room keeps at most 4 waiting, oldest first out -- never the box
    for (let i = 0; i < 6; i++) w.room.socketOpen(w.host.open());
    expect(w.box!.sock.closed).toBeUndefined();
    expect(w.box!.control[0]).toEqual({ t: "voice.welcome", device_id: DEVICE, mode: "auto", voice: null });
  });

  it("holds the phone opener until the budget and yields to a prompt reply", async () => {
    const w = await setup({ box: { maskedHold: "Let me think." } });
    const first = await w.room.talk(w.token, { listen: true });
    expect(first).toMatchObject({ ok: true, result: { status: "done" } });
    expect(w.dev.log.some((f) => f.name === "say")).toBe(false);
    await w.room.talk(w.token, { say: "Here it is.", listen: false });
    await new Promise((resolve) => setTimeout(resolve, 1250));
    expect(w.dev.log.filter((f) => f.name === "say").map((f) => f.args.text)).toEqual(["Here it is."]);

    await w.room.talk(w.token, { listen: true });
    await until(() => w.dev.log.some((f) => f.name === "say" && f.args.text === "Let me think."), 1900);
    expect(w.dev.log.filter((f) => f.name === "say").map((f) => f.args.text)).toEqual(["Here it is.", "Let me think."]);
  });

  it("uses the voice box transcript language for built-in fillers", async () => {
    const w = await setup({ box: { finalLanguage: "es" } });
    const heard = await w.room.talk(w.token, { listen: true });
    expect(heard).toMatchObject({ ok: true, result: { language: "es" } });
    await until(() => w.dev.log.some((f) => f.name === "say"), 3300);
    const line = w.dev.log.find((f) => f.name === "say")?.args.text;
    expect(["Un segundito.", "Un momento.", "A ver."]).toContain(line);
  });

  it("keeps Spanish accents in box speech and folds the old device's display text", async () => {
    const w = await setup();
    const text = "¿Revisó el diseño?";
    await w.room.command(w.token, "show", { text });
    const spoken = await w.room.talk(w.token, { say: text, listen: false });
    expect(spoken).toMatchObject({ ok: true, result: { status: "done" } });
    expect(w.box!.tts.map((f) => f.text).join(" ")).toContain(text);
    expect(w.dev.log.filter((f) => f.name === "show" || f.name === "say").map((f) => f.args.text))
      .toEqual(["Reviso el diseno?", "Reviso el diseno?"]);
  });

  it("a new box connection replaces the old one (4409); the old one's in-flight say fails at once", async () => {
    const w = await setup({ box: { silent: true } });
    const started = await w.room.command(w.token, "say", { text: "Hello there." });
    if (!started.ok) throw new Error();
    await until(() => w.box!.control.some((f) => f.t === "tts"));
    const t0 = Date.now();
    await openBox(w.room, w.host, w.voiceToken);
    expect(w.box!.sock.closed?.code).toBe(4409);
    const out = await w.room.job(w.token, started.result.job as string, 2000);
    expect(out).toMatchObject({ ok: true, result: { status: "failed", error: "voice_box_offline" } });
    expect(Date.now() - t0).toBeLessThan(500);
  });

  describe("a closing socket the host still lists (Cloudflare getWebSockets() includes CLOSING ones)", () => {
    it("after a replacement, the NEW box serves; the old one is marked retired in its own metadata", async () => {
      const w = await setup({ keepClosing: true });
      const old = w.box!;
      const fresh = await openBox(w.room, w.host, w.voiceToken);
      expect(old.sock.closed?.code).toBe(4409);
      expect(w.host.sockets()).toContain(old.sock); // still listed, as on Cloudflare
      expect(old.sock.meta?.retired).toBe(true); // in the serialized attachment: survives hibernation
      const out = await w.room.talk(w.token, { say: "Hi there." });
      expect(out).toMatchObject({ ok: true, result: { heard: "box heard 3 chunks", timings: { say: { voice: "box" }, listen: { voice: "box" } } } });
      expect(spoken(fresh.tts.map((f) => f.text))).toHaveLength(1);
      expect(old.control.filter((f) => f.t === "tts" || f.t === "stt.start")).toHaveLength(0);
    });

    it("a late frame from the retired socket is ignored (it cannot re-greet itself back)", async () => {
      const w = await setup({ keepClosing: true });
      const old = w.box!;
      await openBox(w.room, w.host, w.voiceToken);
      old.sock.closed = undefined; // its close has not completed yet: it can still talk
      await old.hello();
      expect(old.sock.meta?.retired).toBe(true);
      expect(old.control.filter((f) => f.t === "voice.welcome")).toHaveLength(1); // only the first, before it was replaced
    });

    it("after a revoke, the closing box is never picked: auto uses the cloud, box mode says offline", async () => {
      const w = await setup({ keepClosing: true });
      await w.room.revoke(w.voiceToken);
      expect(w.host.sockets()).toContain(w.box!.sock);
      const out = await w.room.talk(w.token, { say: "Hi." });
      expect(out).toMatchObject({ ok: true, result: { timings: { say: { voice: "fake" }, listen: { voice: "fake" } } } });
      await w.room.voiceSettings(OWNER, { action: "set", mode: "box" });
      expect(await w.room.talk(w.token, {})).toMatchObject({ ok: false, error: "voice_box_offline" });
      expect((await w.room.voiceSettings(OWNER, { action: "get" })).ok && (await w.room.voiceSettings(OWNER, { action: "get" }) as any).result.box.connected).toBe(false);
    });

    it("after the owner unpairs, the closing box is not shown as connected nor picked", async () => {
      const w = await setup({ keepClosing: true });
      const un = await w.room.voiceSettings(OWNER, { action: "unpair" });
      expect(un).toMatchObject({ ok: true, result: { serving: { tts: "fake", stt: "fake" }, box: { connected: false } } });
    });
  });

  it("answers ping with pong", async () => {
    const w = await setup();
    await w.room.socketMessage(w.box!.sock, '{"t":"ping"}');
    expect(w.box!.sock.last("pong")).toEqual({ t: "pong" });
  });
});

describe("provider selection (voice_mode)", () => {
  it("auto + box connected: TTS and STT go to the box; timings say so; the agent's voice passes through", async () => {
    const w = await setup();
    const out = await w.room.talk(w.token, { say: "Hi there.", voice: "b.wav" });
    expect(out).toMatchObject({ ok: true, result: { status: "done", heard: "box heard 3 chunks", timings: { say: { voice: "box" }, listen: { voice: "box" } } } });
    expect(w.box!.tts[0]).toMatchObject({ t: "tts", text: "Hi there.", voice: "b.wav" });
    expect(w.voice.ttsCalls).toHaveLength(0);
    expect(w.voice.sttCalls).toHaveLength(0);
    const st = await w.room.command(w.token, "status", {});
    expect(st.ok && (st.result.relay as any).voice).toBe("box");
  });

  it("say / listen jobs report the provider too", async () => {
    const w = await setup();
    const say = await w.room.command(w.token, "say", { text: "One." });
    if (!say.ok) throw new Error();
    expect(await w.room.job(w.token, say.result.job as string, 2000)).toMatchObject({ ok: true, result: { status: "done", result: { timings: { voice: "box" } } } });
    const listen = await w.room.command(w.token, "listen", { ms: 2000 });
    if (!listen.ok) throw new Error();
    expect(await w.room.job(w.token, listen.result.job as string, 2000)).toMatchObject({ ok: true, result: { status: "done", result: { text: "box heard 3 chunks", timings: { voice: "box" } } } });
  });

  it("the owner's default box voice is used when the agent gives none", async () => {
    const w = await setup();
    expect((await w.room.voiceSettings(OWNER, { action: "set", voice: "a.wav" })).ok).toBe(true);
    await w.room.talk(w.token, { say: "Hi.", listen: false });
    expect(w.box!.tts[0].voice).toBe("a.wav");
  });

  it("auto without a box: the cloud provider, as before", async () => {
    const w = await setup({ box: false });
    const out = await w.room.talk(w.token, { say: "Hi." });
    expect(out).toMatchObject({ ok: true, result: { heard: "hello molty", timings: { say: { voice: "fake" }, listen: { voice: "fake" } } } });
    expect(spoken(w.voice.ttsCalls.map((c) => c.text))).toHaveLength(1);
    expect(w.voice.sttCalls).toHaveLength(1);
  });

  it("cloud mode ignores a connected box", async () => {
    const w = await setup();
    await w.room.voiceSettings(OWNER, { action: "set", mode: "cloud" });
    const out = await w.room.talk(w.token, { say: "Hi." });
    expect(out).toMatchObject({ ok: true, result: { timings: { say: { voice: "fake" }, listen: { voice: "fake" } } } });
    expect(w.box!.control.filter((f) => f.t === "tts" || f.t === "stt.start")).toHaveLength(0);
  });

  it("box mode without a box: voice_box_offline (REST 503), before anything reaches the device", async () => {
    const w = await setup({ box: false });
    await w.room.voiceSettings(OWNER, { action: "set", mode: "box" });
    expect(await w.room.talk(w.token, { say: "Hi." })).toMatchObject({ ok: false, error: "voice_box_offline" });
    expect(await w.room.talk(w.token, {})).toMatchObject({ ok: false, error: "voice_box_offline" });
    const r = await rest(w.backend, "POST", `/v1/devices/${DEVICE}/talk`, {}, { authorization: `Bearer ${w.token}` });
    expect(r.status).toBe(503);
    expect(w.dev.log.filter((l) => l.name === "say" || l.name === "listen")).toHaveLength(0);
    expect(w.voice.ttsCalls).toHaveLength(0);
  });

  it("a box that offers only TTS: auto transcribes in the cloud", async () => {
    const w = await setup({ box: { stt: false } });
    const out = await w.room.talk(w.token, { say: "Hi." });
    expect(out).toMatchObject({ ok: true, result: { heard: "hello molty", timings: { say: { voice: "box" }, listen: { voice: "fake" } } } });
  });
});

describe("box drops mid-job", () => {
  it("auto: the box drops during the listen -> cloud STT on the audio already buffered", async () => {
    const w = await setup({ box: { silent: true } });
    const p = w.room.talk(w.token, { listen_ms: 3000 });
    await until(() => (w.box!.control.some((f) => f.t === "stt.start")));
    await new Promise((r) => setTimeout(r, 50));
    w.box!.sock.close(1006, "gone");
    const out = await p;
    expect(out).toMatchObject({ ok: true, result: { heard: "hello molty", timings: { listen: { voice: "fake", voice_fallback: "voice_box_offline" } } } });
    expect(w.voice.sttCalls).toHaveLength(1);
    expect(w.voice.sttCalls[0].length).toBe(3 * 1600); // the whole clip, buffered by the relay
  });

  it("auto: a box that never sends its final text -> cloud after boxSttFinalMs, not the 30 s STT timeout", async () => {
    const w = await setup({ box: { silent: true } });
    const t0 = Date.now();
    const out = await w.room.talk(w.token, {});
    expect(out).toMatchObject({ ok: true, result: { heard: "hello molty", timings: { listen: { voice: "fake", voice_fallback: "stt_timeout" } } } });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("box mode: the box drops during the listen -> the job fails voice_box_offline", async () => {
    const w = await setup({ box: { silent: true } });
    await w.room.voiceSettings(OWNER, { action: "set", mode: "box" });
    const p = w.room.talk(w.token, {});
    await until(() => w.box!.control.some((f) => f.t === "stt.start"));
    w.box!.sock.close(1006, "gone");
    expect(await p).toMatchObject({ ok: false, error: "voice_box_offline" });
    expect(w.voice.sttCalls).toHaveLength(0);
  });

  it("the box drops before its TTS audio: the say fails cleanly and quickly (no hang, the early say's stream closed)", async () => {
    const w = await setup({ box: { silent: true } });
    const p = w.room.talk(w.token, { say: "Hello." });
    await until(() => w.box!.tts.length === 0 && w.box!.control.some((f) => f.t === "tts"));
    // with the box, `cmd say` went out with the tts request (its round trip overlaps the synthesis)
    await until(() => w.dev.log.some((l) => l.name === "say"));
    const t0 = Date.now();
    w.box!.sock.close(1006, "gone");
    expect(await p).toMatchObject({ ok: false, error: "voice_box_offline" });
    expect(Date.now() - t0).toBeLessThan(300);
    const job = w.dev.log.find((l) => l.name === "say")!.args.job;
    // no audio will come: one header-only end frame frees the speaker at once
    const frames = w.dev.log.filter((l) => l.kind === "frame" && l.args.s === job);
    expect(frames.map((f) => [f.args.seq, f.args.end])).toEqual([[0, true]]);
    expect(w.dev.log.filter((l) => l.name === "listen")).toHaveLength(0);
  });

  it("with the box, cmd say leaves before the first audio; the first frame leaves with 160 ms in hand, not a full chunk", async () => {
    const w = await setup({ box: { delayMs: 60 } });
    const job = ((await w.room.command(w.token, "say", { text: "Hello there." })) as any).result.job;
    await w.room.job(w.token, job, 3000);
    const say = w.dev.log.find((l) => l.name === "say")!;
    const tts = w.box!.tts[0];
    expect(say.at).toBeLessThan(tts.at + 30); // not after the box's first audio (60 ms later)
    const first = w.dev.log.find((l) => l.kind === "frame" && l.args.s === job)!;
    expect(first.at - tts.at).toBeLessThan(60 + 60); // no 100 ms hold on top of the first audio
  });

  it("the first frame goes once it holds 160 ms of a Kyutai-paced stream (not a full 320 ms chunk, not after 100 ms)", async () => {
    const w = await setup({ timings: { sayChunkSamples: 5120, sayLeadFrames: 3 }, box: { delayMs: 5, stream: { frames: 12, everyMs: 40 } } });
    const job = ((await w.room.command(w.token, "say", { text: "Hello there." })) as any).result.job;
    await w.room.job(w.token, job, 5000);
    const frames = w.dev.log.filter((l) => l.kind === "frame" && l.args.s === job);
    // timed from the box's own sends (its timers run late on a slow runner): it waited for the second 80 ms frame...
    expect(frames[0].at).toBeGreaterThanOrEqual(w.box!.frames[1]);
    expect(frames[0].at - w.box!.frames[1]).toBeLessThan(30); // ...and went with it: not the 100 ms hold, not a full chunk
    const bytes = frames.map((f) => f.bytes!);
    expect(bytes[0]).toBe(2560 * 2);
    expect(bytes.reduce((a, b) => a + b, 0)).toBe(12 * 1280 * 2); // nothing lost
  });
});

describe("say pacing to the device (live 2026-11-27: a front reply's burst stalled the device's TLS reads)", () => {
  // the production lead (DEFAULT_TIMINGS) on 100 ms frames: the same rule as 320 ms ones, ten times faster
  const PACED = { sayChunkSamples: 1600, sayLeadFrames: DEFAULT_TIMINGS.sayLeadFrames };
  const sent = (w: Awaited<ReturnType<typeof setup>>, job: string) => w.dev.log.filter((l) => l.kind === "frame" && l.args.s === job);

  it("a burst (15 frames in 45 ms) goes out at most 2 frames ahead of playback; the first at once; the whole of it about its length", async () => {
    const w = await setup({ timings: PACED, box: { delayMs: 5, stream: { frames: 15, everyMs: 3, samples: 1600 } } });
    const job = ((await w.room.command(w.token, "say", { text: "Hey there, all good here." })) as any).result.job;
    await w.room.job(w.token, job, 4000);
    const frames = sent(w, job);
    const t0 = frames[0].at;
    expect(t0 - w.box!.frames[0]).toBeLessThan(20); // first sound as fast as before: from the box's first frame
    let audio = 0;
    for (const f of frames) {
      audio += (f.bytes! / 2 / 16000) * 1000;
      expect(audio - (f.at - t0)).toBeLessThanOrEqual(2 * 100 + 25); // never more than 2 frames in flight
    }
    expect(audio).toBe(1500);
    expect(frames.at(-1)!.at - t0).toBeGreaterThan(1500 - 2 * 100 - 50); // paced over its length, less the lead
    expect(frames.at(-1)!.at - t0).toBeLessThan(1500);
  });

  it("audio arriving at real time (the cloud's pace) is forwarded as it comes, no delay added", async () => {
    const w = await setup({ timings: PACED, box: { delayMs: 5, stream: { frames: 8, everyMs: 100, samples: 1600 } } });
    const job = ((await w.room.command(w.token, "say", { text: "Hello there." })) as any).result.job;
    await w.room.job(w.token, job, 4000);
    const frames = sent(w, job).filter((f) => f.bytes! > 0);
    frames.forEach((f, k) => expect(f.at - w.box!.frames[k]).toBeLessThan(30)); // each within 30 ms of the box sending it
  });

  it("a cancel mid stream flushes what is still queued: the end frame at once, no more audio", async () => {
    const w = await setup({ timings: PACED, box: { delayMs: 5, stream: { frames: 15, everyMs: 3, samples: 1600, failAfterMs: 400 } } });
    const job = ((await w.room.command(w.token, "say", { text: "Hey there, all good here." })) as any).result.job;
    await w.room.job(w.token, job, 3000);
    // timed from the cancel itself (the box's own timers run late on a slow runner), once its end frame is out
    await until(() => sent(w, job).some((f) => f.args.end), 2000);
    const failAt = w.box!.cancels[0];
    const after = sent(w, job).filter((f) => f.at >= failAt);
    expect(after.filter((f) => f.bytes! > 0)).toEqual([]); // no more audio
    expect(after.map((f) => f.args.end)).toEqual([true]); // the header-only end frame, so the device frees its speaker
    expect(after[0].at - failAt).toBeLessThan(60); // at once
  });
});

describe("streaming STT", () => {
  it("every device chunk reaches the box as it arrives, before the listen ends; the transcript follows the end", async () => {
    const w = await setup();
    const out = await w.room.talk(w.token, {});
    expect(out).toMatchObject({ ok: true, result: { heard: "box heard 3 chunks", reason: "silence" } });
    const id = Object.keys(w.box!.got)[0];
    const chunks = w.box!.got[id];
    expect(chunks.map((c) => c.bytes)).toEqual([3200, 3200, 3200]);
    const end = w.dev.log.find((l) => l.kind === "end")!.at;
    // streamed: the first chunks were at the box well before the device's end frame
    expect(chunks[0].at).toBeLessThan(end - 40);
    expect(chunks[1].at).toBeLessThan(end - 10);
    // and stt.end follows the end frame
    expect(w.box!.control.findIndex((f) => f.t === "stt.end")).toBeGreaterThan(w.box!.control.findIndex((f) => f.t === "stt.start"));
  });

  it("no speech: the stream is cancelled, no transcript is asked for", async () => {
    const w = await setup();
    // this device's VAD hears nothing: rewrite its end frame
    const orig = w.room.socketMessage.bind(w.room);
    w.room.socketMessage = (s: any, d: any) => {
      if (s === w.sock && d instanceof Uint8Array) {
        const f = decodeAudioFrame(d);
        if (f?.header.end) d = new TextEncoder().encode(JSON.stringify({ ...f.header, reason: "no_speech", speech_ms: 0 }));
        else if (f) return Promise.resolve();
      }
      return orig(s, d);
    };
    const out = await w.room.talk(w.token, {});
    expect(out).toMatchObject({ ok: true, result: { heard: "", reason: "no_speech" } });
    expect(w.box!.control.some((f) => f.t === "stt.cancel")).toBe(true);
    expect(w.box!.control.some((f) => f.t === "stt.end")).toBe(false);
  });
});

describe("owner voice settings (console)", () => {
  it("needs the device's current link code", async () => {
    const w = await setup();
    expect(await w.room.voiceSettings(LINK, { action: "get" })).toMatchObject({ ok: false, error: "unauthorized" }); // rotated away
    expect(await w.room.voiceSettings("garbage", { action: "get" })).toMatchObject({ ok: false, error: "unauthorized" });
    const r = await rest(w.backend, "GET", `/v1/devices/${DEVICE}/voice`, undefined, { "x-molty-owner-key": "ZZZZ2345" });
    expect(r.status).toBe(401);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("reads status, sets mode and voice, unpairs the box", async () => {
    const w = await setup();
    await w.room.talk(w.token, { say: "Hi." });
    const h = { "x-molty-owner-key": OWNER };
    const get = await rest(w.backend, "GET", `/v1/devices/${DEVICE}/voice`, undefined, h);
    expect(get.body).toMatchObject({
      ok: true,
      result: {
        mode: "auto",
        voice: null,
        cloud: "fake",
        serving: { tts: "box", stt: "box" },
        box: { paired: true, name: "gpu box", connected: true, reported_name: "gpu box", version: "0.1.0", voices: ["a.wav", "b.wav"], stt: true, tts: true, last: { stt_ms: expect.any(Number), tts_first_audio_ms: expect.any(Number) } },
      },
    });
    expect((await rest(w.backend, "POST", `/v1/devices/${DEVICE}/voice`, { mode: "loud" }, h)).body).toMatchObject({ ok: false, error: "invalid_args" });
    const set = await rest(w.backend, "POST", `/v1/devices/${DEVICE}/voice`, { mode: "box", voice: "b.wav" }, h);
    expect(set.body.result).toMatchObject({ mode: "box", voice: "b.wav" });
    expect((await rest(w.backend, "POST", `/v1/devices/${DEVICE}/voice`, { voice: null }, h)).body.result).toMatchObject({ mode: "box", voice: null });
    const un = await rest(w.backend, "DELETE", `/v1/devices/${DEVICE}/voice`, undefined, h);
    expect(un.body.result).toMatchObject({ unpaired: 1, serving: { tts: "voice_box_offline" }, box: { paired: false, connected: false } });
    expect(w.box!.sock.closed?.code).toBe(4401);
    expect(await w.room.voiceAuth(w.voiceToken)).toMatchObject({ ok: false, error: "unauthorized" });
    const pre = await rest(w.backend, "OPTIONS", `/v1/devices/${DEVICE}/voice`);
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-headers")).toContain("x-molty-owner-key");
  });

  it("forgetting the device drops the box and its settings", async () => {
    const w = await setup();
    await w.room.voiceSettings(OWNER, { action: "set", mode: "box" });
    await w.room.socketMessage(w.sock, JSON.stringify({ t: "forget" }));
    expect(w.box!.sock.closed?.code).toBe(4401);
    expect(w.kv.data.has("voicecfg")).toBe(false);
  });
});

describe("semantic end of turn (box stt.turn_end)", () => {
  const NEW_FW = ["say", "listen", "listen_stop"];

  it("firmware with listen_stop: the device is told to stop, STT finishes at once, reason turn_end", async () => {
    const w = await setup({ caps: NEW_FW, chunks: 12, box: { turnEndAfter: 3 } });
    const t0 = Date.now();
    const out = await w.room.talk(w.token, { listen_ms: 8000 });
    expect(out).toMatchObject({ ok: true, result: { heard: "box heard 3 chunks", reason: "turn_end", timings: { listen: { voice: "box", turn_end: expect.any(Number) } } } });
    // ended at the turn, not at the device's 12-chunk window (~380 ms) nor the 8 s listen window
    expect(Date.now() - t0).toBeLessThan(300);
    const stops = w.dev.log.filter((l) => l.name === "listen_stop");
    expect(stops).toHaveLength(1);
    expect(stops[0].args).toEqual({ job: w.dev.log.find((l) => l.name === "listen")!.args.job, reason: "turn_end" });
    // stt.end went out right after the turn end; the device's own late end frame changed nothing
    const c = w.box!.control.map((f) => f.t);
    expect(c.indexOf("stt.end")).toBeGreaterThan(c.indexOf("stt.start"));
    expect((out as any).result.timings.listen.turn_end).toBeLessThan(250);
    // speech_ms is not invented: the device never measured this end
    expect((out as any).result).not.toHaveProperty("speech_ms");
  });

  it("a turn end on audio with no voice in it (flat tones here) is no_speech: the device stops without a chirp, nothing transcribed", async () => {
    const w = await setup({ caps: NEW_FW, chunks: 12, box: { turnEndAfter: 3 }, realVoiceCheck: true });
    const out = await w.room.talk(w.token, { listen_ms: 8000 });
    expect(out).toMatchObject({ ok: true, result: { heard: "", reason: "no_speech" } });
    const stops = w.dev.log.filter((l) => l.name === "listen_stop");
    expect(stops.map((l) => l.args.reason)).toEqual(["no_speech"]);
    // the stream was dropped, never finalized: no stt.end, and no thinking for it
    expect(w.box!.control.map((f) => f.t)).not.toContain("stt.end");
    expect(w.dev.log.filter((l) => l.name === "mood").map((l) => l.args.mood)).not.toContain("thinking");
  });

  it("old firmware (no listen_stop cap): no stop command, the job still ends early; late frames are dropped", async () => {
    const w = await setup({ caps: ["say", "listen"], chunks: 12, box: { turnEndAfter: 3 } });
    const t0 = Date.now();
    const out = await w.room.talk(w.token, { listen_ms: 8000 });
    expect(out).toMatchObject({ ok: true, result: { heard: "box heard 3 chunks", reason: "turn_end" } });
    expect(Date.now() - t0).toBeLessThan(300);
    expect(w.dev.log.filter((l) => l.name === "listen_stop")).toHaveLength(0);
    // the device keeps recording until its own window: those frames never reach the box or a job
    await until(() => w.dev.log.some((l) => l.kind === "end"), 1000);
    const id = Object.keys(w.box!.got)[0];
    expect(w.box!.got[id]).toHaveLength(3);
    expect(w.voice.sttCalls).toHaveLength(0);
    // and the next turn works normally
    expect(await w.room.talk(w.token, {})).toMatchObject({ ok: true, result: { status: "done" } });
  });

  it("firmware that acknowledges the turn itself (cap ack): the box's turn end sends listen_stop, but no thinking from the relay; older firmware still gets it", async () => {
    const w = await setup({ caps: [...NEW_FW, "ack"], chunks: 12, box: { turnEndAfter: 3 }, ack: "chirp" });
    expect(await w.room.talk(w.token, { listen_ms: 8000 })).toMatchObject({ ok: true, result: { reason: "turn_end" } });
    expect(w.dev.log.filter((l) => l.name === "listen_stop")).toHaveLength(1);
    expect(w.dev.log.filter((l) => l.name === "mood")).toEqual([]);   // the device chirped + thinks on its own
    const old = await setup({ caps: NEW_FW, chunks: 12, box: { turnEndAfter: 3 } });
    expect(await old.room.talk(old.token, { listen_ms: 8000 })).toMatchObject({ ok: true, result: { reason: "turn_end" } });
    expect(old.dev.log.filter((l) => l.name === "mood").map((l) => l.args.mood)).toContain("thinking");
  });

  it("a repeated turn_end is acted on once", async () => {
    const w = await setup({ caps: NEW_FW, chunks: 12, box: { turnEndAfter: 2, twice: true } });
    expect(await w.room.talk(w.token, {})).toMatchObject({ ok: true, result: { reason: "turn_end" } });
    expect(w.dev.log.filter((l) => l.name === "listen_stop")).toHaveLength(1);
  });

  it("without a turn end nothing changes: the device's own end frame decides", async () => {
    const w = await setup({ caps: NEW_FW });
    const out = await w.room.talk(w.token, {});
    expect(out).toMatchObject({ ok: true, result: { reason: "silence", speech_ms: 250 } });
    expect((out as any).result.timings.listen).not.toHaveProperty("turn_end");
    expect(w.dev.log.filter((l) => l.name === "listen_stop")).toHaveLength(0);
  });
});

describe("semantic end of turn is the default with a voice box", () => {
  const NEW_FW = ["say", "listen", "listen_stop", "listen_window"];
  const lastListen = (w: Awaited<ReturnType<typeof setup>>) => w.dev.log.filter((l) => l.name === "listen").at(-1)!.args;
  const sttStart = (w: Awaited<ReturnType<typeof setup>>) => w.box!.control.filter((f) => f.t === "stt.start").at(-1);

  it("box + listen_stop firmware: the device VAD is off (vad:false) and the box gets no_speech_ms (8 s by default, or the agent's)", async () => {
    const w = await setup({ caps: NEW_FW, box: { turnEndAfter: 2 } });
    expect(await w.room.talk(w.token, {})).toMatchObject({ ok: true, result: { reason: "turn_end" } });
    expect(lastListen(w).vad).toBe(false);
    expect(lastListen(w)).not.toHaveProperty("end_silence_ms");
    expect(sttStart(w).no_speech_ms).toBe(8000);
    // no_speech_ms alone still means semantic: it goes to the box (and the device, harmless with VAD off)
    expect(await w.room.talk(w.token, { no_speech_ms: 6000 })).toMatchObject({ ok: true });
    expect(lastListen(w).vad).toBe(false);
    expect(sttStart(w).no_speech_ms).toBe(6000);
    // plain listen too
    const job = ((await w.room.command(w.token, "listen", {})) as any).result.job;
    await w.room.job(w.token, job, 2000);
    expect(lastListen(w).vad).toBe(false);
  });

  it("shake to talk rides the same path: the adopted listen gets vad:false + the box's semantic end of turn, and its words become one utterance", async () => {
    const w = await setup({ caps: [...NEW_FW, "shake_talk"], box: { turnEndAfter: 2 } });
    await w.room.socketMessage(w.sock, JSON.stringify({ t: "evt", name: "shake", data: { peak_g: 2.4, reversals: 5, ms: 900, listen: "shake-1" } }));
    expect(lastListen(w)).toMatchObject({ adopt: "shake-1", vad: false });
    expect(sttStart(w).no_speech_ms).toBe(8000);
    const seen: any[] = [];
    await until(() => {
      void w.room.events(w.token, { wait_ms: 0 }).then((r: any) => r.ok && seen.push(...r.result.events));
      return seen.some((e) => e.type === "utterance");
    }, 2000);
    const u = seen.find((e) => e.type === "utterance");
    expect(u.data).toMatchObject({ reason: "turn_end", trigger: "shake", turn_id: lastListen(w).job, device: { voice: "box" } });
  });

  it("a button held to talk: the box's end of turn never cuts it (only the release or the window ends it); the utterance names the button", async () => {
    const w = await setup({ caps: [...NEW_FW, "shake_talk"], chunks: 12, box: { turnEndAfter: 2 } });
    const data = { peak_g: 0, reversals: 0, ms: 0, listen: "shake-1", input: "button_accept", hold: true };
    await w.room.socketMessage(w.sock, JSON.stringify({ t: "evt", name: "shake", data }));
    expect(lastListen(w)).toMatchObject({ adopt: "shake-1", vad: false });
    expect(lastListen(w)).not.toHaveProperty("hold"); // relay-only
    expect(sttStart(w)).not.toHaveProperty("no_speech_ms"); // nobody but the release decides
    const seen: any[] = [];
    await until(() => {
      void w.room.events(w.token, { wait_ms: 0 }).then((r: any) => r.ok && seen.push(...r.result.events));
      return seen.some((e) => e.type === "utterance");
    }, 2000);
    expect(seen.find((e) => e.type === "shake").data).toMatchObject({ input: "button_accept", hold: true });
    const u = seen.find((e) => e.type === "utterance");
    expect(w.dev.log.filter((l) => l.name === "listen_stop")).toHaveLength(0); // the box's turn_end after 2 chunks was ignored
    expect(u.data).toMatchObject({ trigger: "shake", input: "button_accept", turn_id: lastListen(w).job });
    expect(u.data.reason).not.toBe("turn_end");
  });

  it("an agent that tunes the device VAD keeps it: vad or end_silence_ms given -> no vad:false, no no_speech_ms to the box", async () => {
    const w = await setup({ caps: NEW_FW, box: { turnEndAfter: 2 } });
    for (const args of [{ vad: true }, { end_silence_ms: 500 }, { vad: false }]) {
      expect(await w.room.talk(w.token, args), JSON.stringify(args)).toMatchObject({ ok: true });
      expect(lastListen(w).vad, JSON.stringify(args)).toBe((args as any).vad);
      expect(sttStart(w), JSON.stringify(args)).not.toHaveProperty("no_speech_ms");
    }
  });

  it("older firmware (no listen_stop), the cloud, or a box that cannot open: the device VAD stays on", async () => {
    const old = await setup({ caps: ["say", "listen"], box: { turnEndAfter: 2 } });
    expect(await old.room.talk(old.token, {})).toMatchObject({ ok: true });
    expect(lastListen(old)).not.toHaveProperty("vad");
    expect(sttStart(old)).not.toHaveProperty("no_speech_ms");
    const cloud = await setup({ caps: NEW_FW, box: false });
    expect(await cloud.room.talk(cloud.token, {})).toMatchObject({ ok: true, result: { timings: { listen: { voice: "fake" } } } });
    expect(lastListen(cloud)).not.toHaveProperty("vad");
    const cm = await setup({ caps: NEW_FW, box: { turnEndAfter: 2 } });
    await cm.room.voiceSettings(OWNER, { action: "set", mode: "cloud" });
    expect(await cm.room.talk(cm.token, {})).toMatchObject({ ok: true });
    expect(lastListen(cm)).not.toHaveProperty("vad");
  });

  it("no_speech from the box: the listen ends at once with reason no_speech, heard \"\", no STT, no thinking, the device is stopped", async () => {
    const w = await setup({ caps: NEW_FW, chunks: 40, box: { noSpeechAfter: 2 } });
    const t0 = Date.now();
    const out = await w.room.talk(w.token, {});
    expect(out).toMatchObject({ ok: true, result: { status: "done", heard: "", reason: "no_speech" } });
    expect(Date.now() - t0).toBeLessThan(400); // not the device's 40-chunk run
    const stops = w.dev.log.filter((l) => l.name === "listen_stop");
    expect(stops).toHaveLength(1);
    // the device is told WHY: it ends with no_speech and acknowledges nothing (no chirp, no thinking)
    expect(stops[0].args).toEqual({ job: w.dev.log.find((l) => l.name === "listen")!.args.job, reason: "no_speech" });
    const c = w.box!.control.map((f) => f.t);
    expect(c).toContain("stt.cancel"); // nobody wants a transcript
    expect(c).not.toContain("stt.end");
    expect(w.voice.sttCalls).toHaveLength(0);
    expect(w.dev.log.filter((l) => l.name === "mood").map((l) => l.args.mood)).not.toContain("thinking");
    // and the next turn works
    expect(await w.room.talk(w.token, {})).toMatchObject({ ok: true, result: { status: "done" } });
  });

  it("a no_speech after the word-based turn end changes nothing (one end per listen)", async () => {
    const w = await setup({ caps: NEW_FW, chunks: 12, box: { turnEndAfter: 2, noSpeechAfter: 3 } });
    expect(await w.room.talk(w.token, {})).toMatchObject({ ok: true, result: { reason: "turn_end", heard: "box heard 2 chunks" } });
  });

  it("the box drops mid-listen with the device VAD off: the listen ends at once (reason error), auto transcribes what was said in the cloud", async () => {
    const w = await setup({ caps: NEW_FW, chunks: 60, box: { silent: true } });
    const p = w.room.talk(w.token, {});
    await until(() => w.box!.control.some((f) => f.t === "stt.start"));
    await new Promise((r) => setTimeout(r, 100));
    const tDrop = Date.now();
    w.box!.sock.close(1006, "gone");
    const out = await p;
    expect(Date.now() - tDrop).toBeLessThan(400); // not the device's ~1.8 s run
    expect(out).toMatchObject({ ok: true, result: { reason: "error", heard: "hello molty", timings: { listen: { voice: "fake", voice_fallback: "voice_box_offline" } } } });
    expect(w.dev.log.filter((l) => l.name === "listen_stop")).toHaveLength(1);
  });
});

describe("say word cues from the voice box", () => {
  it("the box's word timing reaches the device as cues on the stream's timeline; words it did not time are estimated; malformed timings are ignored", async () => {
    const w = await setup({ caps: ["say", "say_cues", "listen"], box: { words: true } });
    // the box streams, so sentences are grouped (up to ~220 chars) even for the first segment
    const long = "x".repeat(215) + ".";
    const job = ((await w.room.command(w.token, "say", { text: `One two ${long} Four five.` })) as any).result.job;
    await w.room.job(w.token, job, 3000);
    expect(w.box!.tts.map((t) => t.text)).toEqual([`One two ${long}`, "Four five."]);
    const cues = new Map(w.dev.log.filter((l) => l.kind === "frame").flatMap((l) => (l.args.w ?? []) as Array<[number, number]>));
    // segment 1 (3200 samples): its own times for words 0, 1; word 2 estimated ("One two " of 4 + 4 + 217)
    expect(cues.get(0)).toBe(800);
    expect(cues.get(1)).toBe(2400);
    expect(cues.get(2)).toBe(Math.round((3200 * 8) / 225));
    // segment 2 starts at 3200: word 3 at its own 0.05 s, word 4 estimated
    expect(cues.get(3)).toBe(3200 + 800);
    expect(cues.get(4)).toBe(3200 + Math.round((3200 * 5) / 11));
  });
});

describe("quick phrases follow the voice (core/phrases.ts)", () => {
  it("registered on the box; re-synthesised when the owner changes the voice and when the box goes (auto: the cloud speaks); plays stay TTS-free", async () => {
    const w = await setup();
    const text = "Hmm, let me check.";
    const set = (await w.room.phrases(w.token, { phrases: [{ id: "check", text }] })) as any;
    expect(set.result).toMatchObject({ voice: "box", phrases: [{ id: "check", ready: true }] });
    expect(w.box!.tts.filter((f) => f.text === text).map((f) => f.voice)).toEqual([undefined]);
    // the owner picks another box voice: the phrase is synthesised again, in it
    await w.room.voiceSettings(OWNER, { action: "set", voice: "b.wav" });
    await until(() => w.box!.tts.filter((f) => f.text === text).length === 2);
    expect(w.box!.tts.filter((f) => f.text === text).map((f) => f.voice)).toEqual([undefined, "b.wav"]);
    for (let i = 0; i < 100 && !((await w.room.phrases(w.token, {})) as any).result.phrases[0].ready; i++) await new Promise((r) => setTimeout(r, 5));
    const before = w.box!.tts.length;
    const q = (await w.room.command(w.token, "quick", { id: "check" })) as any;
    expect(q).toMatchObject({ ok: true, result: { cached: true } });
    expect(await w.room.job(w.token, q.result.job, 3000)).toMatchObject({ ok: true, result: { status: "done", result: { timings: { voice: "box", cached: true } } } });
    expect(w.box!.tts.length).toBe(before); // no TTS for the play
    // the box goes away (auto mode): the cloud's voice now, the phrase follows it
    w.box!.sock.close(1006, "gone");
    await until(() => w.voice.ttsCalls.some((c) => c.text === text));
    expect(w.voice.ttsCalls.filter((c) => c.text === text)).toHaveLength(1);
  });
});
