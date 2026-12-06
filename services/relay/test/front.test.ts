// The voice front (core/front.ts, docs/AGENT-LINK.md "Voice front"): a voice box whose engine is a
// realtime voice model hears the person, ends their turn, answers at once; the agent stays the inner
// voice (utterance with `front`, its say / talk spoken by the front), hands-free turns, the owner's
// switch, and every way a conversation ends. The box here is a fake speaking the box side of the wire.
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../src/core/events.js";
import { decodeAudioFrame, encodeAudioFrame } from "../src/core/protocol.js";
import type { DeviceRoom } from "../src/core/room.js";
import { FRONT, FRONT_ROLE, FRONT_SETUP, FrontTalk, frontText, frontTurnSummary, stopPhrase } from "../src/core/front.js";
import { OWNER, DEVICE, type FakeHost, type FakeSocket, LINK, connect, makeRoom } from "./helpers.js";

const FAST = { cmdTimeoutMs: 300, pairWindowMs: 400, sayChunkSamples: 1600, sayLeadFrames: 2, listenGraceMs: 200, sayDoneGraceMs: 300, boxSttFinalMs: 400, frontWaitMs: 150, frontSaidWaitMs: 300 };
const CAPS = ["say", "say_cues", "say_marks", "listen", "listen_stop", "listen_window", "ack", "shake_talk", "dnd"];
const NEXT = ["NEWC2345", "NEWD2345", "NEWE2345", "NEWF2345"];

/** A device: answers cmds, streams 100 ms mic chunks every 15 ms for a listen (`chunks`, then its own end), stops on listen_stop, says say.done. */
function device(room: DeviceRoom, sock: FakeSocket, o: { chunks?: number; sayText?: () => boolean; sayTextMs?: number; packages?: Array<{ id: string; version: string }> } = {}) {
  let tick = 0; // one order for the device's commands and frames
  const cmds: Array<{ name: string; args: any; at: number; n: number }> = [];
  const says: Record<string, number> = {};
  const ends: Record<string, number> = {}; // when each say's end frame reached the device
  const frames: Record<string, Array<{ at: number; samples: number; end: boolean; n: number }>> = {}; // every frame of each say
  let timers: ReturnType<typeof setTimeout>[] = [];
  let codes = 0;
  const text = sock.sendText.bind(sock);
  const bin = sock.sendBinary.bind(sock);
  sock.sendText = (t: string) => {
    text(t);
    const f = JSON.parse(t);
    if (f.t === "pair.request") setTimeout(() => void room.socketMessage(sock, JSON.stringify({ t: "pair.result", req: f.req, ok: true, link_code: NEXT[codes++] })), 2);
    if (f.t !== "cmd") return;
    cmds.push({ name: f.name, args: f.args, at: Date.now(), n: tick++ });
    const result = f.name === "listen" ? { job: f.args.job, ms: 30000, ack: "chirp" } : f.name === "listen_stop" ? { job: f.args.job, stopping: true } : f.name === "say_text" ? { job: f.args.job, taken: o.sayText?.() ?? true } : f.name === "pkg.list" ? { packages: o.packages ?? [] } : {};
    setTimeout(() => void room.socketMessage(sock, JSON.stringify({ t: "res", id: f.id, ok: true, result })), f.name === "say_text" ? (o.sayTextMs ?? 1) : 1);
    if (f.name === "listen") {
      const job = f.args.job;
      let seq = 0;
      timers = [];
      const n = o.chunks ?? 6;
      for (let i = 0; i < n; i++) timers.push(setTimeout(() => void room.socketMessage(sock, encodeAudioFrame({ s: job, seq: seq++, kind: "pcm16", rate: 16000, end: false }, new Uint8Array(new Int16Array(1600).fill(6000).buffer))), 10 + 15 * i));
      timers.push(setTimeout(() => void room.socketMessage(sock, new TextEncoder().encode(JSON.stringify({ s: job, seq: seq++, kind: "pcm16", rate: 16000, end: true, reason: "silence", speech_ms: 400 }))), 20 + 15 * n));
    }
    if (f.name === "listen_stop") {
      for (const x of timers) clearTimeout(x);
      timers = [];
      setTimeout(() => void room.socketMessage(sock, new TextEncoder().encode(JSON.stringify({ s: f.args.job, seq: 90, kind: "pcm16", rate: 16000, end: true, reason: f.args.reason ?? "turn_end" }))), 3);
    }
  };
  sock.sendBinary = (b: Uint8Array) => {
    bin(b);
    const fr = decodeAudioFrame(b)!;
    says[fr.header.s] = (says[fr.header.s] ?? 0) + fr.payload.byteLength / 2;
    (frames[fr.header.s] ??= []).push({ at: Date.now(), samples: fr.payload.byteLength / 2, end: !!fr.header.end, n: tick++ });
    if (fr.header.end) ends[fr.header.s] = Date.now();
    if (fr.header.end) setTimeout(() => void room.socketMessage(sock, JSON.stringify({ t: "evt", name: "say.done", data: { job: fr.header.s } })), 5);
  };
  return { cmds, says, ends, frames, named: (n: string) => cmds.filter((c) => c.name === n) };
}

interface BoxOpts {
  /** offer the front in the hello (a realtime box); false: an older or kyutai box */
  front?: boolean;
  /** the person's words for each listen, in order ("" = nobody spoke: no_speech; default: a question, then nobody) */
  heard?: string[];
  /** an agent line the box keeps as context even for the turn it waits on (its progress rule: "Checking ...") */
  absorb?: (text: string) => boolean;
  /** the front's own reply to a turn: its words and whether it hands the turn to the agent */
  reply?: (heard: string) => { said: string; wait: boolean };
  /** turn end after this many mic chunks */
  turnEndAfter?: number;
  /** the opener sounds before its line is known (a device with say_text): "Mm," and its audio, the line 150 ms later */
  openerFirst?: boolean;
  /** ...and its line is generated (the talker's: no plan, its text grows word by word), this long after the opener */
  generatedAfterMs?: number;
  /** pieces: the box places each word again once the next one is in (its phrase measured: moved 50 ms later) */
  recue?: boolean;
  /** the box knows the whole line before its first sound (a composed line, read aloud): tts.plan first */
  plan?: boolean;
  /** the box found its read-aloud missing the agent's facts: tts.end faithful false */
  unfaithful?: boolean;
  /** speak as a model does: the transcript one word at a time with each word's audio (and cue), the final text at the end */
  pieces?: boolean;
  /** an agent line spoken as the real provider does a read-aloud: `seconds` of audio in 2400-sample frames within about 0.6 s */
  burst?: { seconds: number };
}

/** A realtime voice box on the voice socket, as molty-voice's realtime engine speaks it. */
function frontBox(room: DeviceRoom, sock: FakeSocket, o: BoxOpts = {}) {
  const got: any[] = [];
  const listens: Record<string, { n: number; front: boolean; hold: boolean; heard: string; turned: boolean }> = {};
  let k = 0;
  // the box's rule (molty_voice/realtime.py "state"): an agent line is voiced only when the front waits
  // for its turn, or with no turn between conversations; anything else is context (tts.end absorbed)
  let waitingFor: string | undefined;
  let talking = false;
  const say = (m: unknown) => void room.socketMessage(sock, JSON.stringify(m));
  const speak = (id: string, words: string, end: Record<string, unknown> = {}, delay = 5, inner = false) => {
    if (o.openerFirst && words.startsWith("Mm, ")) {
      const ws = words.split(" ");
      const frame = (k: number) => void room.socketMessage(sock, encodeAudioFrame({ s: id, seq: k, kind: "pcm16", rate: 16000, end: false }, new Uint8Array(new Int16Array(3200).fill(700).buffer)));
      setTimeout(() => {
        say({ t: "tts.text", id, text: "Mm," });
        say({ t: "tts.word", id, i: 0, text: "Mm,", start_s: 0 });
        frame(0);
      }, delay);
      if (o.generatedAfterMs !== undefined) {
        ws.slice(1).forEach((_, i) =>
          setTimeout(() => {
            if (sock.closed) return;
            say({ t: "tts.text", id, text: ws.slice(0, i + 2).join(" ") });
            say({ t: "tts.word", id, i: i + 1, text: ws[i + 1], start_s: 0.2 * (i + 1) });
            frame(i + 1);
          }, delay + o.generatedAfterMs! + 40 * i));
        setTimeout(() => {
          if (sock.closed) return;
          say({ t: "tts.text", id, text: words, final: true });
          say({ t: "tts.end", id, ms: { first_audio: 300 }, ...end });
        }, delay + o.generatedAfterMs + 40 * ws.length);
        return;
      }
      setTimeout(() => {
        if (sock.closed) return;
        say({ t: "tts.plan", id, text: words });
        say({ t: "tts.text", id, text: words });
        ws.slice(1).forEach((w, i) => say({ t: "tts.word", id, i: i + 1, text: w, start_s: 0.2 * (i + 1) }));
        ws.slice(1).forEach((_, i) => frame(i + 1));
        say({ t: "tts.text", id, text: words, final: true });
        say({ t: "tts.end", id, ms: { first_audio: 300 }, ...end });
      }, delay + 150);
      return;
    }
    if (o.plan) say({ t: "tts.plan", id, text: words });
    if (o.burst && inner) {
      const total = Math.round(o.burst.seconds * 16000);
      const ws = words.split(" ");
      let sent = 0;
      let k = 0;
      const tick = () => {
        if (sock.closed) return;
        const n = Math.min(2400, total - sent);
        const w = Math.floor((sent / total) * ws.length);
        say({ t: "tts.text", id, text: ws.slice(0, w + 1).join(" ") });
        say({ t: "tts.word", id, i: w, text: ws[w], start_s: sent / 16000 });
        void room.socketMessage(sock, encodeAudioFrame({ s: id, seq: k++, kind: "pcm16", rate: 16000, end: false }, new Uint8Array(new Int16Array(n).fill(700).buffer)));
        sent += n;
        if (sent < total) return void setTimeout(tick, 10);
        say({ t: "tts.text", id, text: words, final: true });
        say({ t: "tts.end", id, ms: { first_audio: 300 }, ...end });
      };
      setTimeout(tick, delay);
      return;
    }
    if (o.pieces) {
      const ws = words.split(" ");
      ws.forEach((_, i) =>
        setTimeout(() => {
          if (sock.closed) return;
          say({ t: "tts.text", id, text: ws.slice(0, i + 1).join(" ") });
          say({ t: "tts.word", id, i, text: ws[i], start_s: 0.2 * i });
          if (o.recue && i > 0) say({ t: "tts.word", id, i: i - 1, text: ws[i - 1], start_s: 0.2 * (i - 1) + 0.05 });
          void room.socketMessage(sock, encodeAudioFrame({ s: id, seq: i, kind: "pcm16", rate: 16000, end: false }, new Uint8Array(new Int16Array(3200).fill(700).buffer)));
        }, delay + 40 * i),
      );
      setTimeout(() => !sock.closed && (say({ t: "tts.text", id, text: words, final: true }), say({ t: "tts.end", id, ms: { first_audio: 300 }, ...end })), delay + 40 * ws.length);
      return;
    }
    setTimeout(() => {
      if (sock.closed) return;
      say({ t: "tts.text", id, text: words.split(" ").slice(0, 2).join(" ") });
      void room.socketMessage(sock, encodeAudioFrame({ s: id, seq: 0, kind: "pcm16", rate: 16000, end: false }, new Uint8Array(new Int16Array(3200).fill(700).buffer)));
      words.split(" ").forEach((_, i) => say({ t: "tts.word", id, i, text: "w", start_s: 0.1 * i }));
      say({ t: "tts.text", id, text: words, final: true });
      say({ t: "tts.end", id, ms: { first_audio: 300 }, ...end });
    }, delay);
  };
  const text = sock.sendText.bind(sock);
  sock.sendText = (t: string) => {
    text(t);
    const f = JSON.parse(t);
    got.push(f);
    if (f.t === "stt.start" && f.front) talking = true;
    if (f.t === "front.end") (talking = false), (waitingFor = undefined);
    if (f.t === "stt.start") listens[f.id] = { n: 0, front: f.front === true, hold: f.hold === true, heard: o.heard?.[Object.keys(listens).length] ?? (Object.keys(listens).length ? "" : "what is on my calendar today?"), turned: false };
    // Molty ended the turn itself (held: the release): the box commits it and its front answers now
    const l = f.t === "stt.end" ? listens[f.id] : undefined;
    if (l && l.front && l.heard && !l.turned) {
      l.turned = true;
      say({ t: "front.reply", id: `fr${++k}`, stt: f.id });
      const r = (o.reply ?? (() => ({ said: "Hi there!", wait: false })))(l.heard);
      if (r.wait) waitingFor = f.id;
      speak(`fr${k}`, r.said, r.wait ? { wait: true } : {}, 20);
    }
    if (f.t === "stt.end") setTimeout(() => !sock.closed && listens[f.id] && say({ t: "stt.final", id: f.id, text: listens[f.id].heard, ms: { final: 2 } }), 3);
    const voiced = (f.turn !== undefined ? f.turn === waitingFor : !talking) && !(f.t === "tts" && o.absorb?.(f.text));
    if (f.t === "tts" && f.front === "inner" && voiced && f.turn !== undefined) waitingFor = undefined;
    if (f.t === "tts" && f.front === "inner" && !voiced) setTimeout(() => say({ t: "tts.end", id: f.id, absorbed: true }), 5);
    else if (f.t === "tts") {
      const words = f.front === "inner" && !f.exact ? `So, ${f.text}` : f.front === "wait" ? "Still checking, one moment." : f.text;
      speak(f.id, words, f.front === "inner" && o.unfaithful ? { faithful: false } : {}, 5, f.front === "inner");
    }
  };
  sock.sendBinary = (b: Uint8Array) => {
    const fr = decodeAudioFrame(b)!;
    const l = listens[fr.header.s];
    if (!l || l.turned) return;
    l.n++;
    if (l.hold) return; // held to talk: no turn detection, the release ends it
    if (l.n === 1 && l.heard) say({ t: "stt.hint", id: fr.header.s, k: "speech" });
    if (l.n === 1 && l.heard && l.front && !stopPhrase(l.heard)) waitingFor = undefined; // a new turn wins (a "bye" keeps the wait)
    if (!l.heard && l.n === 3) {
      l.turned = true;
      say({ t: "stt.turn_end", id: fr.header.s, reason: "no_speech" });
    } else if (l.heard && l.n === (o.turnEndAfter ?? 3)) {
      l.turned = true;
      say({ t: "stt.turn_end", id: fr.header.s });
      if (l.front) {
        const r = (o.reply ?? ((h: string) => (h.includes("?") ? { said: "Let me check on that.", wait: true } : { said: "Hi there!", wait: false })))(l.heard);
        const id = `fr${++k}`;
        say({ t: "front.reply", id, stt: fr.header.s, ms: { created: 180 } });
        if (r.wait) waitingFor = fr.header.s;
        speak(id, r.said, r.wait ? { wait: true } : {}, 20);
      }
    }
  };
  const hello = (front = o.front ?? true) =>
    room.socketMessage(sock, JSON.stringify({ t: "voice.hello", name: "laptop", version: "0.2.0", voices: ["marin"], stt: true, tts: true, engine: "realtime", ...(front ? { front: 1 } : {}) }));
  return { got, listens, hello, of: (t: string) => got.filter((m) => m.t === t) };
}

async function setup(o: { box?: BoxOpts; front?: "on" | "off"; chunks?: number; caps?: string[]; sayText?: () => boolean; sayTextMs?: number; voiced?: () => boolean; timings?: Record<string, number>; fetch?: (req: Request) => Promise<Response>; packages?: Array<{ id: string; version: string }> } = {}) {
  const ctx = makeRoom({ timings: { ...FAST, ...o.timings }, ...(o.voiced ? { voiced: o.voiced } : {}), ...(o.fetch ? { fetch: o.fetch } : {}), log: process.env.FRONT_DEBUG ? (m, d) => console.log(m, JSON.stringify(d)) : undefined });
  const sock = await connect(ctx.room, ctx.host, undefined, LINK, { caps: o.caps ?? CAPS });
  const dev = device(ctx.room, sock, { chunks: o.chunks, sayText: o.sayText, sayTextMs: o.sayTextMs, packages: o.packages });
  const pair = async (link: string, name: string, role?: "voice") => {
    const out = await ctx.room.pair({ device_id: DEVICE, link_code: link, agent_name: name, ...(role ? { role } : {}) });
    if (!out.ok || out.result.status !== "approved") throw new Error(JSON.stringify(out));
    return out.result.agent_token as string;
  };
  const token = await pair(LINK, "agent");
  const voiceToken = await pair(NEXT[0], "laptop", "voice");
  const box = await openBox(ctx.room, ctx.host, voiceToken, o.box);
  const owner = OWNER;
  if (o.front !== "off") expect((await ctx.room.voiceSettings(owner, { action: "set", front: "on" })).ok).toBe(true);
  const shake = (n = 1) => ctx.room.socketMessage(sock, JSON.stringify({ t: "evt", name: "shake", data: { peak_g: 2.4, reversals: 5, ms: 900, listen: `shake-${n}` } }));
  // every event read so far (a read moves the agent's cursor)
  const seen: AgentEvent[] = [];
  const inbox = async () => {
    seen.push(...(((await ctx.room.events(token, { wait_ms: 0 })) as any).result.events as AgentEvent[]));
    return seen;
  };
  return { ...ctx, sock, dev, token, voiceToken, box, owner, shake, inbox };
}

async function openBox(room: DeviceRoom, host: FakeHost, token: string, o: BoxOpts = {}) {
  const auth = await room.voiceAuth(token);
  if (!auth.ok) throw new Error(JSON.stringify(auth));
  const sock = host.open();
  room.voiceOpen(sock, auth.result.hash);
  const b = frontBox(room, sock, o);
  await b.hello();
  return { sock, ...b };
}

const until = async (cond: () => boolean | Promise<boolean>, ms = 2000) => {
  const end = Date.now() + ms;
  while (!(await cond()) && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sayTexts = (dev: ReturnType<typeof device>) => dev.named("say").map((c) => c.args.text);

describe("voice front: the owner's switch", () => {
  it("is off by default: the box serves STT / TTS as today, the view says why the front is not serving", async () => {
    const ctx = await setup({ front: "off" });
    let v = ((await ctx.room.voiceSettings(ctx.owner, { action: "get" })) as any).result;
    expect(v.front).toEqual({ mode: "off", available: true, serving: false, conversation: false, engine: "realtime", manners: [], known: "" });
    await ctx.shake();
    await until(() => ctx.box.of("stt.final").length > 0 || ctx.box.of("stt.start").length > 0);
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    expect(ctx.box.of("stt.start")[0].front).toBeUndefined();
    expect(ctx.box.of("front.reply").length + ctx.box.of("tts").filter((t) => t.front).length).toBe(0);
    // turned on without a box that offers it: unavailable, in plain words; nothing is sent to any box
    expect((await ctx.room.voiceSettings(ctx.owner, { action: "set", front: "maybe" })).ok).toBe(false);
    await ctx.box.hello(false);
    v = ((await ctx.room.voiceSettings(ctx.owner, { action: "set", front: "on" })) as any).result;
    expect(v.front).toMatchObject({ mode: "on", available: false, serving: false });
    expect(v.front.reason).toMatch(/offers no voice front/);
  });

  it("the kill switch: turning it off ends the conversation and closes the box's session at once", async () => {
    const ctx = await setup({ box: { reply: () => ({ said: "Hi!", wait: false }) } });
    await ctx.shake();
    await until(() => ctx.dev.named("say").length > 0);
    expect(((await ctx.room.voiceSettings(ctx.owner, { action: "get" })) as any).result.front.conversation).toBe(true);
    await ctx.room.voiceSettings(ctx.owner, { action: "set", front: "off" });
    expect(ctx.box.of("front.end").map((m) => m.reason)).toContain("front_off");
    expect(((await ctx.room.voiceSettings(ctx.owner, { action: "get" })) as any).result.front.conversation).toBe(false);
    // the hands-free listen that may still start uses no front
    await sleep(150);
    const starts = ctx.box.of("stt.start");
    expect(starts.slice(1).every((s) => s.front === undefined)).toBe(true);
  });
});

describe("voice front: a turn", () => {
  it("the model ends the turn, the front answers at once, the agent gets the utterance with what it said, then speaks through it", async () => {
    const ctx = await setup();
    await ctx.shake();
    await until(() => ctx.dev.named("say").length > 0);
    // the box got the listen as a front listen; the device's own VAD is off: the model ends the turn
    const start = ctx.box.of("stt.start")[0];
    expect(start.front).toBe(true);
    const adopt = ctx.dev.named("listen")[0];
    expect(adopt.args.vad).toBe(false);
    expect(ctx.dev.named("listen_stop")[0].args.reason).toBe("turn_end");
    // the front's reply plays; the device shows what the front says (its transcript), not a TTS of anything
    expect(sayTexts(ctx.dev)[0]).toBe("Let me check on that.");
    expect(ctx.dev.named("listen_stop")[0].at).toBeLessThanOrEqual(ctx.dev.named("say")[0].at);
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const u = (await ctx.inbox()).find((e) => e.type === "utterance")!;
    expect(u.data).toMatchObject({ text: "what is on my calendar today?", trigger: "shake", front: { said: "Let me check on that.", waiting: true, role: FRONT_ROLE + FRONT_SETUP } });
    expect(u.data.front.role).toMatch(/^you are the inner voice/);
    expect(u.data.filler_in_ms).toBeUndefined(); // no auto filler: the front answered
    // the inner voice: no TTS request, the box's front says it in its own words
    const r = (await ctx.room.talk(ctx.token, { say: "Standup at 10 and a dentist at 3.", listen: false, in_reply_to: u.data.turn_id })) as any;
    expect(r.ok).toBe(true);
    // one voice: the waiting turn's answer, said at once by the front; the agent is told it is not the speaker
    expect(r.result).toMatchObject({ spoken: true, as: "inner", how: "said", said: "So, Standup at 10 and a dentist at 3." });
    expect(r.result.hint).toMatch(/inner voice, not the speaker/);
    expect(ctx.box.of("tts").map((t) => [t.text, t.front, t.exact])).toEqual([["Standup at 10 and a dentist at 3.", "inner", undefined]]);
    expect(sayTexts(ctx.dev)[1]).toBe("So, Standup at 10 and a dentist at 3.");
    // word cues follow the front's words
    const head = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b.indexOf(10) < 0 ? b : b.subarray(0, b.indexOf(10))));
    const cued = ctx.sock.bins.map(head).filter((h) => h.s === ctx.dev.named("say")[1].args.job).flatMap((h) => h.w ?? []);
    expect(cued.map((c) => c[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // hands-free: Molty listens again; nobody speaks -> the conversation ends and the box closes its session
    await until(() => ctx.box.of("front.end").length > 0, 3000);
    expect(ctx.box.of("stt.start").length).toBe(2);
    expect(ctx.box.of("front.end")[0].reason).toBe("idle");
    // the turn's line in the activity log
    const act = ((await ctx.room.ownerActivity(ctx.owner, { action: "get", query: {} })) as any).result.entries;
    const line = act.find((e: any) => e.kind === "trace" && e.ev === "front");
    expect(line.data.line).toMatch(/^front turn: Molty answered [\d.]+ s after the person stopped \(model 0.48 s\), utterance [\d.]+ s, handed to the agent, agent answered [\d.]+ s, spoken [\d.]+ s$/);
    expect(Object.keys(line.data)).toEqual(expect.arrayContaining(["reply", "box", "reply_first_audio", "utterance", "agent_answer", "agent_first_audio"]));
    expect(act.some((e: any) => e.ev === "front.end" && e.data.reason === "idle")).toBe(true);
  });

  it("exact goes through the front too (it keeps the wording); no marks with the front", async () => {
    const ctx = await setup({ box: { reply: () => ({ said: "One sec.", wait: true }) } });
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id;
    const out = (await ctx.room.command(ctx.token, "say", { text: "Build [happy] 42 passed.", exact: true, in_reply_to: t1 })) as any;
    expect(out.ok).toBe(true);
    await until(() => ctx.dev.named("say").length >= 2);
    expect(ctx.box.of("tts").at(-1)).toMatchObject({ text: "Build 42 passed.", front: "inner", exact: true });
    expect(ctx.dev.named("say")[1].args).toMatchObject({ text: "Build 42 passed." });
    expect(ctx.dev.named("say")[1].args.marks).toBeUndefined();
    expect(ctx.dev.named("say")[1].args.exact).toBeUndefined(); // relay-only
  });

  it("the inner voice arriving while the front still speaks queues behind it: never cut off, never audio_busy", async () => {
    const ctx = await setup({ box: { reply: () => ({ said: "Let me look that up for you right now.", wait: true }) } });
    await ctx.shake();
    await until(() => ctx.dev.named("say").length > 0);
    const r = (await ctx.room.command(ctx.token, "say", { text: "It is sunny.", in_reply_to: ctx.dev.named("listen")[0].args.job })) as any;
    expect(r.ok).toBe(true);
    await until(() => ctx.dev.named("say").length >= 2);
    const [first, second] = ctx.dev.named("say");
    expect(first.args.text).toBe("Let me look that up for you right now.");
    expect(second.args.text).toBe("So, It is sunny.");
    expect(second.at).toBeGreaterThan(first.at);
  });

  it("while the person is still talking an agent line cannot cut in: it is only context", async () => {
    const ctx = await setup({ box: { turnEndAfter: 4 } });
    await ctx.shake();
    await until(() => ctx.box.of("stt.start").length > 0);
    await sleep(25);
    const early = (await ctx.room.command(ctx.token, "say", { text: "Hello." })) as any;
    const job = (await ctx.room.job(ctx.token, early.result.job, 0)) as any;
    expect(job.result).toMatchObject({ status: "done", result: { spoken: false, as: "inner", how: "absorbed" } });
    await until(() => sayTexts(ctx.dev).length > 0);
    expect(sayTexts(ctx.dev)).toEqual(["Let me check on that."]);
  });

  it("the agent never answers: the front says it is still waiting, once, then listens", async () => {
    const ctx = await setup();
    await ctx.shake();
    await until(() => ctx.box.of("tts").some((t) => t.front === "wait"), 3000);
    expect(ctx.box.of("tts").filter((t) => t.front === "wait").length).toBe(1);
    await until(() => sayTexts(ctx.dev).includes("Still checking, one moment."));
    expect(sayTexts(ctx.dev)).toContain("Still checking, one moment.");
    // thinking while it waited
    expect(ctx.dev.named("mood").some((c) => c.args.mood === "thinking")).toBe(true);
    await until(() => ctx.box.of("stt.start").length >= 2, 3000);
    await until(() => ctx.box.of("front.end").length > 0, 3000);
    expect(ctx.box.of("tts").filter((t) => t.front === "wait").length).toBe(1);
  });

  it("small talk: the front answers itself and Molty listens again, hands-free, for several turns; the agent may stay quiet", async () => {
    const ctx = await setup({ box: { heard: ["hi molty", "how are you", "bye"], reply: (h) => ({ said: h === "bye" ? "Bye!" : "Hi there!", wait: false }) } });
    await ctx.shake();
    await until(() => ctx.box.of("front.end").length > 0, 4000);
    expect(ctx.box.of("stt.start").length).toBe(3);
    expect(sayTexts(ctx.dev)).toEqual(["Hi there!", "Hi there!", "Bye!"]);
    // a stop phrase ends it after the goodbye
    expect(ctx.box.of("front.end")[0].reason).toBe("stop_phrase");
    const us = (await ctx.inbox()).filter((e) => e.type === "utterance");
    expect(us.map((e) => [e.data.text, e.data.trigger])).toEqual([["hi molty", "shake"], ["how are you", "front"], ["bye", "front"]]);
  });

  it("a held listen (the button): the box is told, the release ends the turn and the front answers it then", async () => {
    // live 2026-11-27: held, spoke, let go; the box was never told it was held (its model could cut a pause)
    const ctx = await setup({ box: { heard: ["what's up, is this fast?"], reply: () => ({ said: "Pretty fast!", wait: false }) } });
    await ctx.room.socketMessage(ctx.sock, JSON.stringify({ t: "evt", name: "shake", data: { peak_g: 0, reversals: 0, ms: 0, listen: "shake-1", input: "button_accept", hold: true } }));
    await until(() => sayTexts(ctx.dev).length > 0);
    expect(ctx.box.of("stt.start")[0]).toMatchObject({ front: true, hold: true });
    expect(ctx.dev.named("listen_stop")).toEqual([]); // the device's own end (the release), not the model's
    expect(sayTexts(ctx.dev)[0]).toBe("Pretty fast!");
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const u = (await ctx.inbox()).find((e) => e.type === "utterance")!;
    expect(u.data).toMatchObject({ text: "what's up, is this fast?", front: { said: "Pretty fast!", waiting: false } });
    // a hands-free listen after it is not held
    await until(() => ctx.box.of("stt.start").length >= 2, 3000);
    expect(ctx.box.of("stt.start")[1].hold).toBeUndefined();
  });

  it("the awaited answer during a hands-free listen nobody spoke into yet: the listen yields to it, the conversation goes on", async () => {
    const ctx = await setup({ chunks: 40, box: { heard: ["what about my build?", "", ""], reply: () => ({ said: "Let me check.", wait: true }), turnEndAfter: 3 } });
    // after "still waiting" Molty listens again; the person never speaks there: the agent's answer comes before no_speech
    await ctx.shake();
    await until(() => ctx.box.of("stt.start").length >= 2, 3000);
    const r = (await ctx.room.command(ctx.token, "say", { text: "By the way, your build passed.", in_reply_to: ctx.dev.named("listen")[0].args.job })) as any;
    expect(r.ok).toBe(true);
    await until(() => sayTexts(ctx.dev).includes("So, By the way, your build passed."));
    const stops = ctx.dev.named("listen_stop").map((c) => c.args.reason);
    expect(stops).toContain("no_speech");
    // not "idle": Molty listens once more after the answer, then ends when nobody speaks
    await until(() => ctx.box.of("front.end").length > 0, 3000);
    expect(ctx.box.of("stt.start").length).toBe(3);
  });
});

describe("voice front: talk and modes", () => {
  it("an agent's talk: it speaks through the front and returns once said; the front does the listen, the person's words come as an utterance", async () => {
    // live 2026-11-27: a talk held its webhook agent through the front's speech and the listen after it (17 s)
    const ctx = await setup({ box: { heard: ["is it raining?"] } });
    const r = (await ctx.room.talk(ctx.token, { say: "Hi, what can I do?", exact: true })) as any;
    expect(r.ok).toBe(true);
    expect(r.result).toMatchObject({ status: "done", said: "Hi, what can I do?", reason: "spoken", spoken: true, how: "said" });
    expect(r.result.hint).toMatch(/listens next/);
    expect(r.result.heard).toBeUndefined();
    expect(ctx.box.of("tts")[0]).toMatchObject({ front: "inner", exact: true });
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    expect(ctx.box.of("stt.start")[0].front).toBe(true);
    const u = (await ctx.inbox()).find((e) => e.type === "utterance")!;
    expect(u.data).toMatchObject({ text: "is it raining?", trigger: "front", front: { said: "Let me check on that.", waiting: true } });
  });

  it("an agent's own listen: its result carries what the front said, as an utterance or a talk does", async () => {
    // a drive (molty-voice run --fake --drive) opens the talk this way: the agent must get the talker's line too
    const ctx = await setup({ box: { heard: ["what is on my calendar today?"] } });
    const r = (await ctx.room.command(ctx.token, "listen", {})) as any;
    expect(r.ok).toBe(true);
    await until(async () => ((await ctx.room.job(ctx.token, r.result.job, 0)) as any).result.status === "done", 3000);
    const job = (await ctx.room.job(ctx.token, r.result.job, 0)) as any;
    expect(job.result.result).toMatchObject({ text: "what is on my calendar today?", front: { said: "Let me check on that.", waiting: true } });
  });

  it("voice mode cloud: no front at all, whatever the switch says", async () => {
    const ctx = await setup();
    await ctx.room.voiceSettings(ctx.owner, { action: "set", mode: "cloud" });
    const v = ((await ctx.room.voiceSettings(ctx.owner, { action: "get" })) as any).result;
    expect(v.front).toMatchObject({ mode: "on", serving: false });
    expect(v.front.reason).toMatch(/voice mode is cloud/);
    const r = (await ctx.room.talk(ctx.token, { say: "Hello." })) as any;
    expect(r.ok).toBe(true);
    expect(ctx.box.of("tts").length + ctx.box.of("stt.start").length).toBe(0);
    expect(ctx.voice.ttsCalls.map((c) => c.text)).toContain("Hello.");
  });
});

describe("voice front: every way out", () => {
  it("the agent ends it; context is passed silently", async () => {
    const ctx = await setup();
    await ctx.shake();
    await until(() => ctx.dev.named("say").length > 0);
    const c = (await ctx.room.command(ctx.token, "front", { context: "The deploy finished at 14:02." })) as any;
    expect(c.result).toMatchObject({ conversation: true, context: true });
    expect(ctx.box.of("front.context").find((m) => !m.name).text).toBe("The deploy finished at 14:02.");
    expect(ctx.box.of("front.context").find((m) => m.name)).toMatchObject({ text: "agent", name: true }); // the talker speaks as the agent
    const e = (await ctx.room.command(ctx.token, "front", { end: true })) as any;
    expect(e.result).toMatchObject({ ended: true });
    expect(ctx.box.of("front.end")[0].reason).toBe("agent");
    expect(((await ctx.room.command(ctx.token, "front", {})) as any).error).toBe("invalid_args");
  });

  it("a persona line set through front {context, persona} is kept per device and given to every box that connects", async () => {
    const ctx = await setup();
    const c = (await ctx.room.command(ctx.token, "front", { context: "You are Dude, a cat lounging on Juan's desk; dry, warm humour.", persona: true })) as any;
    expect(c.result).toMatchObject({ context: true });
    const who = "You are Dude, a cat lounging on Juan's desk; dry, warm humour."; // the agent's own words; its name comes from pairing
    expect(ctx.box.of("front.context").at(-1)).toMatchObject({ text: who, persona: true });
    expect(await ctx.kv.get("front:persona")).toBe(who);
    const f = (await ctx.room.command(ctx.token, "front", { context: "Juan is testing the voice front tonight; he asked for oat milk.", facts: true })) as any;
    expect(f.result).toMatchObject({ context: true });
    expect(ctx.box.of("front.context").at(-1)).toMatchObject({ facts: true });
    await ctx.box.hello(); // the box restarts (or reconnects): it is told both again
    await until(() => ctx.box.of("front.context").filter((m) => m.persona).length === 2 && ctx.box.of("front.context").filter((m) => m.facts).length === 2);
    expect(ctx.box.of("front.context").filter((m) => m.facts).length).toBe(2);
    expect(((await ctx.room.command(ctx.token, "front", { context: "x".repeat(1501), persona: true })) as any).error).toBe("invalid_args");
    expect(((await ctx.room.command(ctx.token, "front", { context: "x", persona: true, facts: true })) as any).error).toBe("invalid_args");
    // once it is set, the utterance's role stops asking for it
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    expect((await ctx.inbox()).find((e) => e.type === "utterance")!.data.front.role).toBe(FRONT_ROLE);
  });

  it("after a front reply the device gets the say's end and the hands-free listen at once, with or without an agent answer in flight", async () => {
    // live 2026-11-27 (turn 4): the reply's say stayed open 12.8 s for 4.5 s of audio; the next listen came 8 s late
    for (const inFlight of [false, true]) {
      const ctx = await setup({ chunks: 30, box: { heard: ["hi molty", ""], reply: () => ({ said: "Hey there, all good here!", wait: false }) } });
      await ctx.shake();
      await until(() => ctx.dev.named("say").length > 0);
      const reply = ctx.dev.named("say")[0].args.job as string;
      const talk = inFlight ? (ctx.room.talk(ctx.token, { say: "Hey Juan! Just lounging on your desk." }) as Promise<any>) : undefined;
      await until(() => ctx.dev.named("listen").length >= 2, 3000);
      const sent = ctx.sock.bins.filter((b) => JSON.parse(new TextDecoder().decode(b.subarray(0, Math.max(0, b.indexOf(10)) || b.length))).s === reply);
      expect(ctx.dev.ends[reply]).toBeDefined();
      expect(sent.length).toBeGreaterThan(0);
      // the end frame within the audio's own length of the say; the listen right after the say.done
      expect(ctx.dev.ends[reply] - ctx.dev.named("say")[0].at).toBeLessThan(400);
      expect(ctx.dev.named("listen")[1].at - ctx.dev.ends[reply]).toBeLessThan(300);
      if (talk) expect((await talk).result).toMatchObject({ how: "absorbed" });
      expect(sayTexts(ctx.dev)).toEqual(["Hey there, all good here!"]);
    }
  });

  it("do not disturb, a tap, the box going away and the device going away all end it", async () => {
    for (const how of ["dnd", "tap", "box", "device"] as const) {
      const ctx = await setup({ box: { reply: () => ({ said: "One moment.", wait: true }) } });
      await ctx.shake();
      await until(() => ctx.dev.named("mood").some((m) => m.args.mood === "thinking"));
      if (how === "dnd") await ctx.room.socketMessage(ctx.sock, JSON.stringify({ t: "evt", name: "dnd", data: { on: true } }));
      if (how === "tap") await ctx.room.socketMessage(ctx.sock, JSON.stringify({ t: "evt", name: "tap", data: {} }));
      if (how === "box") ctx.box.sock.close(1000, "bye");
      if (how === "device") ctx.sock.close(1000, "bye");
      await until(async () => !((await ctx.room.voiceSettings(ctx.owner, { action: "get" })) as any).result.front.conversation);
      expect(((await ctx.room.voiceSettings(ctx.owner, { action: "get" })) as any).result.front.conversation).toBe(false);
      const act = ((await ctx.room.ownerActivity(ctx.owner, { action: "get", query: {} })) as any).result.entries;
      expect(act.find((e: any) => e.ev === "front.end").data.reason).toBe({ dnd: "do_not_disturb", tap: "tap", box: "box_gone", device: "device_offline" }[how]);
      // nothing is spoken for the waiting turn afterwards
      await sleep(250);
      expect(ctx.box.of("tts").filter((t) => t.front === "wait").length).toBe(0);
    }
  });

  it("the box at its daily limit stops offering the front: today's path serves the next turn", async () => {
    const ctx = await setup({ box: { reply: () => ({ said: "Hi!", wait: false }) } });
    await ctx.shake();
    await until(() => ctx.dev.named("say").length > 0);
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "front.session", state: "closed", reason: "daily_cap", s: 60, usage: { audio_in: 600, audio_out: 1200 } }));
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "voice.hello", name: "laptop", version: "0.2.0", voices: [], stt: false, tts: false, engine: "realtime" }));
    const v = ((await ctx.room.voiceSettings(ctx.owner, { action: "get" })) as any).result;
    expect(v.front).toMatchObject({ mode: "on", available: false, serving: false, conversation: false });
    expect(v.serving).toEqual({ tts: "fake", stt: "fake" }); // auto: the cloud
    const act = ((await ctx.room.ownerActivity(ctx.owner, { action: "get", query: {} })) as any).result.entries;
    expect(act.find((e: any) => e.ev === "front.session").data).toMatchObject({ state: "closed", reason: "daily_cap", usage: { audio_in: 600, audio_out: 1200 } });
  });

  it("a front.reply for a listen the relay never ran, or with the front off, is cancelled: nothing plays", async () => {
    const ctx = await setup({ front: "off" });
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "front.reply", id: "rogue", stt: "s-unknown" }));
    expect(ctx.box.of("tts.cancel").map((m) => m.id)).toEqual(["rogue"]);
    expect(ctx.dev.named("say").length).toBe(0);
  });
});

describe("voice front: an agent's answer belongs to the moment (live 2026-11-27)", () => {
  it("a [working] line reaches the box flagged (working: true), from a talk and from a say; a plain line carries no flag", async () => {
    // live 2026-11-28: "Got it: Checking open roles at Black Forest Labs, ... [working]" was read aloud as THE answer
    const ctx = await setup({ box: { absorb: (t: string) => t.startsWith("Checking") || t.startsWith("Still") } });
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id as string;
    await ctx.room.talk(ctx.token, { say: "Checking open roles at Black Forest Labs, Prime Intellect and Fleet. [working]", in_reply_to: t1 });
    await ctx.room.command(ctx.token, "say", { text: "Still looking at Fleet. [working]", in_reply_to: t1 });
    await ctx.room.talk(ctx.token, { say: "Two roles are open at Fleet.", listen: false, in_reply_to: t1 });
    expect(ctx.box.of("tts").map((t) => [t.text, t.working])).toEqual([
      ["Checking open roles at Black Forest Labs, Prime Intellect and Fleet.", true],
      ["Still looking at Fleet.", true],
      ["Two roles are open at Fleet.", undefined],
    ]);
  });

  it("a line the front only kept as context never answers the turn: the same agent's answer after it still reaches the front (live 2026-11-28)", async () => {
    // live: the agent's progress line ("Checking your calendar.") was absorbed by the box, then its answer for that turn came back a repeat
    const ctx = await setup({ box: { absorb: (t: string) => t.startsWith("Checking") } });
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id as string;
    const w = (await ctx.room.talk(ctx.token, { say: "Checking your calendar. [working]", in_reply_to: t1 })) as any;
    expect(w.result).toMatchObject({ spoken: false, how: "absorbed" });
    const r = (await ctx.room.talk(ctx.token, { say: "Standup at 10 and a dentist at 3.", listen: false, in_reply_to: t1 })) as any;
    expect(r.result.repeated).toBeUndefined();
    expect(r.result).toMatchObject({ spoken: true, how: "said" });
    expect(ctx.box.of("tts").map((t) => t.text)).toEqual(["Checking your calendar.", "Standup at 10 and a dentist at 3."]);
    // a voiced answer still claims the turn: the same agent's next line for it is a repeat
    const again = (await ctx.room.talk(ctx.token, { say: "Standup at 10 and a dentist at 3.", listen: false, in_reply_to: t1 })) as any;
    expect(again.result.repeated).toBe(true);
  });

  it("the agent sees the conversation so far on every turn: the person's words, Molty's lines, its own lines and their fate (live 2026-11-29)", async () => {
    // live: "Meow, I lost what I offered there": the agent never saw what the front had said before
    const ctx = await setup({ box: { heard: ["hi molty", "and what can we try?", ""], reply: (h) => ({ said: h.includes("try") ? "Maybe a quick game." : "Hey there!", wait: false }) } });
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id as string;
    await ctx.room.talk(ctx.token, { say: "Hey Juan, good to hear you.", in_reply_to: t1 });
    await until(async () => (await ctx.inbox()).filter((e) => e.type === "utterance").length >= 2, 4000);
    const u2 = (await ctx.inbox()).filter((e) => e.type === "utterance")[1];
    expect(u2.data.front.said).toBe("Maybe a quick game."); // the current turn, as before
    expect(u2.data.front.exchange).toEqual([
      { who: "person", text: "hi molty" },
      { who: "molty", text: "Hey there!" },
      { who: "agent", text: "Hey Juan, good to hear you.", note: "kept as background, not said" },
      { who: "person", text: "and what can we try?" },
      { who: "molty", text: "Maybe a quick game." },
    ]);
  });

  it("one voice: the front answered the turn itself, the agent's lines are only context, nothing more is said", async () => {
    // live 2026-11-27: the front greeted; 11 s later the agent's own greeting for that turn was said as a second answer
    const ctx = await setup({ box: { heard: ["hi molty", ""], reply: () => ({ said: "Hey there!", wait: false }) } });
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id as string;
    const g = (await ctx.room.talk(ctx.token, { say: "Hey Juan! Just lounging on your desk like a proper cat.", in_reply_to: t1 })) as any;
    expect(g).toMatchObject({ ok: true, result: { status: "done", spoken: false, as: "inner", how: "absorbed" } });
    expect(g.result.hint).toMatch(/only when it handed the turn to you/);
    // with no in_reply_to while the conversation goes on: context too (the agent speaks up only between conversations)
    const f = (await ctx.room.talk(ctx.token, { say: "By the way, your build passed." })) as any;
    expect(f.result).toMatchObject({ status: "done", spoken: false, as: "inner", how: "absorbed" });
    expect(sayTexts(ctx.dev)).toEqual(["Hey there!"]);
    expect(ctx.box.of("tts").map((t) => t.front)).toEqual(["inner", "inner"]); // never text to speech
    const act = ((await ctx.room.ownerActivity(ctx.owner, { action: "get", query: {} })) as any).result.entries;
    expect(act.find((e: any) => e.kind === "job" && e.job === g.result.job).data).toMatchObject({ status: "done", as: "inner" });
  });

  it("nothing is said while the person speaks: an answer to the turn before waits for their turn, then the front decides", async () => {
    // live: Dude's greeting for turn 1 came while the person spoke turn 2 and played after the front's reply to it
    const ctx = await setup({ chunks: 10, box: { heard: ["hi molty", "tell me something about my screen", ""], reply: () => ({ said: "Hi there!", wait: false }), turnEndAfter: 6 } });
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id as string;
    await until(() => Object.values(ctx.box.listens).filter((l) => l.heard).length >= 2 && Object.values(ctx.box.listens)[1].n >= 2);
    const r = (await ctx.room.talk(ctx.token, { say: "Hey Juan! Purring along nicely.", in_reply_to: t1 })) as any;
    expect(r.result).toMatchObject({ spoken: false, how: "absorbed" });
    const sayAt = ctx.dev.named("say").map((c) => c.at);
    expect(ctx.dev.named("listen_stop").length).toBeGreaterThan(0);
    expect(sayAt.every((at) => at < ctx.dev.named("listen")[1].at || at > ctx.dev.named("listen_stop")[0].at)).toBe(true);
    expect(sayTexts(ctx.dev).some((t) => /Purring/.test(t))).toBe(false);
    const again = (await ctx.room.talk(ctx.token, { say: "Hey Juan! Purring along nicely on your desk.", in_reply_to: t1 })) as any;
    // context only answers nothing (the claim is released): its retry is kept as context again, never said
    expect(again.result).toMatchObject({ spoken: false, how: "absorbed" });
    expect(sayTexts(ctx.dev).some((t) => /Purring/.test(t))).toBe(false);
  });

  it("the same agent answering the same turn again while the first is queued, playing or done: never said twice, the first one's job", async () => {
    // live: Dude retried its talk for one in_reply_to two or three times; the second got audio_busy, a third was said again
    const ctx = await setup({ box: { reply: () => ({ said: "Let me look that up for you right now.", wait: true }) } });
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id as string;
    const first = ctx.room.talk(ctx.token, { say: "Standup at 10.", in_reply_to: t1 }) as Promise<any>;
    await sleep(5);
    const second = (await ctx.room.talk(ctx.token, { say: "Your standup is at 10.", in_reply_to: t1 })) as any;
    const one = await first;
    expect(one.result).toMatchObject({ status: "done", said: "So, Standup at 10." });
    expect(second).toMatchObject({ ok: true, result: { job: one.result.job, status: "done", repeated: true, said: "So, Standup at 10." } });
    const third = (await ctx.room.command(ctx.token, "say", { text: "Standup is at 10 am.", in_reply_to: t1 })) as any;
    expect(third.result).toMatchObject({ job: one.result.job, repeated: true });
    expect(ctx.box.of("tts").filter((t) => t.front === "inner").length).toBe(1);
    expect(sayTexts(ctx.dev).filter((t) => /tandup/.test(t)).length).toBe(1);
  });

  it("after the conversation ended, an answer to a turn the front already answered is only context: nothing said", async () => {
    // live: a retry after the conversation ended idle opened a new provider session to say a stale greeting
    const ctx = await setup({ box: { heard: ["hi molty"], reply: () => ({ said: "Hi there!", wait: false }) } });
    await ctx.shake();
    await until(() => ctx.box.of("front.end").length > 0, 3000);
    const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id as string;
    const r = (await ctx.room.command(ctx.token, "say", { text: "Hey! Going pretty smooth.", in_reply_to: t1 })) as any;
    expect(r.ok).toBe(true);
    const job = (await ctx.room.job(ctx.token, r.result.job, 0)) as any;
    expect(job.result).toMatchObject({ status: "done", result: { spoken: false, as: "inner", how: "absorbed" } });
    // the box was told which turn it answers (the box decides: it never waited for it, so no session, no sound)
    expect(ctx.box.of("tts").at(-1)).toMatchObject({ front: "inner", turn: ctx.box.of("stt.start")[0].id });
    await sleep(50);
    expect(sayTexts(ctx.dev)).toEqual(["Hi there!"]);
  });

  it("the front's model heard the turn: the relay's own voice check never ends the conversation under its reply", async () => {
    // live 2026-11-27 (run 5, turn 3): a short turn the relay judged unvoiced ended the conversation as idle while
    // the front was making its reply; the box closed the session mid reply
    const ctx = await setup({ voiced: () => false, box: { heard: ["um ok", ""], reply: () => ({ said: "Okay!", wait: false }) } });
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    expect((await ctx.inbox()).find((e) => e.type === "utterance")?.data.text).toBe("um ok"); // the agent gets the turn
    expect(sayTexts(ctx.dev)).toEqual(["Okay!"]);
    const ends = ctx.box.of("front.end");
    expect(ends.length === 0 || ctx.box.of("stt.start").length >= 2).toBe(true); // not ended under the reply: it listened again
    await until(() => ctx.box.of("front.end").length > 0, 3000);
    expect(ctx.box.of("stt.start").length).toBe(2);
  });

  it("an answer the front read aloud without its facts is reported to the agent and in the activity log", async () => {
    // live 2026-11-27 (rig run 2): the front said "I can't see your calendar. Sorry." over the agent's answer
    const ctx = await setup({ box: { unfaithful: true } });
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id;
    const r = (await ctx.room.talk(ctx.token, { say: "Standup at ten.", in_reply_to: t1 })) as any;
    expect(r.result).toMatchObject({ spoken: true, how: "said", faithful: false });
    expect(r.result.hint).toMatch(/did NOT say your line/);
    const act = ((await ctx.room.ownerActivity(ctx.owner, { action: "get", query: {} })) as any).result.entries;
    expect(act.find((e: any) => e.kind === "job" && e.job === r.result.job).data).toMatchObject({ how: "said", faithful: false });
  });

  it("a goodbye while the front waits on the agent's answer: the answer still comes, then the conversation ends", async () => {
    // live 2026-11-28 (rig run 2, not_cut): "okay, bye" ended the conversation while a turn was waiting
    const ctx = await setup({ chunks: 10, box: { heard: ["what is on my calendar today?", "okay, bye.", ""], reply: (h) => (h.includes("bye") ? { said: "Bye!", wait: false } : { said: "Okay, your calendar, let me check.", wait: true }), turnEndAfter: 3 }, timings: { frontWaitMs: 2000 } });
    await ctx.shake();
    await until(async () => (await ctx.inbox()).filter((e) => e.type === "utterance").length >= 2, 4000);
    const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id;
    await sleep(200);
    expect(ctx.box.of("front.end")).toEqual([]); // still waiting for the answer
    const r = (await ctx.room.talk(ctx.token, { say: "Standup at ten.", in_reply_to: t1 })) as any;
    expect(r.result).toMatchObject({ how: "said" });
    await until(() => ctx.box.of("front.end").length > 0, 2000);
    expect(ctx.box.of("front.end")[0].reason).toBe("stop_phrase");
  });

  it("an answer to a turn over a minute old is never sent to be said", () => {
    let now = 0;
    const clock = { now: () => now, setTimeout: () => 0, clearTimeout: () => {} } as any;
    const ft = new FrontTalk({ clock, openTurn: () => undefined } as any);
    ft.spoken("t1");
    ft.turnEnded("t1", 0);
    expect(ft.fate("t1", { id: "t1", at: 500 })).toEqual({ speak: true });
    now = 60001;
    expect(ft.fate("t1", { id: "t1", at: 500 })).toEqual({ speak: false, reason: "old_turn" });
  });
});

describe("voice front: every spoken word shown (cap say_text)", () => {
  const LINE = "Hey there! I'm doing well, just here on your desk, chatting and listening. What's on your mind?";
  const run = async (o: { caps?: string[]; sayText?: () => boolean } = {}) => {
    const ctx = await setup({ caps: o.caps ?? [...CAPS, "say_text"], sayText: o.sayText, box: { heard: ["hi molty", ""], reply: () => ({ said: LINE, wait: false }), pieces: true } });
    await ctx.shake();
    await until(() => ctx.dev.named("say").length > 0);
    const job = ctx.dev.named("say")[0].args.job as string;
    await until(() => ctx.dev.ends[job] !== undefined && ctx.dev.named("listen").length >= 2, 4000);
    await sleep(250);
    return { ctx, job, texts: ctx.dev.named("say_text").filter((c) => c.args.job === job) };
  };

  it("a front reply's words go to the device as they come: growing whole-word prefixes, the full text last, none after the say", async () => {
    const { ctx, job, texts } = await run();
    const first = ctx.dev.named("say")[0].args.text as string;
    expect(LINE.startsWith(first) && first.length < LINE.length).toBe(true);
    expect(texts.length).toBeGreaterThan(1);
    let before = first;
    for (const t of texts.map((c) => c.args.text as string)) {
      expect(t.startsWith(before) && /\s/.test(t[before.length])).toBe(true); // continues it, whole words
      expect(LINE.startsWith(t) && (t.length === LINE.length || LINE[t.length] === " ")).toBe(true);
      before = t;
    }
    expect(before).toBe(LINE);
    expect(texts.every((c) => c.at <= ctx.dev.ends[job] + 5)).toBe(true); // nothing after the say's end
    // every word is cued (not only the first words): the device reveals each as it is spoken
    const head = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b.indexOf(10) < 0 ? b : b.subarray(0, b.indexOf(10))));
    const cued = ctx.sock.bins.map(head).filter((h) => h.s === job).flatMap((h) => h.w ?? []).map((c: number[]) => c[0]);
    expect(cued).toEqual(LINE.split(" ").map((_, i) => i));
    // the job's text, the agent's `said`: the whole line
    const r = ((await ctx.room.ownerActivity(ctx.owner, { action: "get", query: {} })) as any).result.entries.find((e: any) => e.job === job);
    expect(r.data.said).toBe(LINE);
  });

  it("the box knows which agent the talker speaks for, from the pairing records, at connect and when it changes", async () => {
    // the owner: "tell the voice who the agent being invoked is: the realtime agent should know"
    const ctx = await setup();
    expect(ctx.box.of("front.context").filter((m) => m.name).map((m) => m.text)).toEqual(["agent"]); // the only agent, at connect
    // a second agent (an operator) sets a persona: the name stays the agent that receives the turns
    const other = (await ctx.room.pair({ device_id: DEVICE, link_code: NEXT[1], agent_name: "operator" })) as any;
    const op = other.result.agent_token as string;
    await ctx.room.command(op, "front", { context: "You are a cat on the desk.", persona: true });
    expect(ctx.box.of("front.context").filter((m) => m.name).at(-1).text).toBe("agent");
    expect(await ctx.kv.get("front:persona")).toBe("You are a cat on the desk."); // no name prefixed by whoever sent it
    // the box reconnects: it is told again
    await ctx.box.hello();
    await until(() => ctx.box.of("front.context").filter((m) => m.name).length >= 2);
    expect(ctx.box.of("front.context").filter((m) => m.name).at(-1).text).toBe("agent");
  });

  it("the box knows the agent's body, the device's creature: at connect, and anew when it changed (MIND.md 1)", async () => {
    const ctx = await setup();
    expect(ctx.box.of("front.context").filter((m) => m.body)).toEqual([]); // no creature reported yet: nothing
    await ctx.kv.put("creature", { id: "cat", name: "cat", about: { look: "an orange tabby", gestures: {}, moods: {} } });
    await ctx.box.hello(); // a box that (re)connects is told
    await until(() => ctx.box.of("front.context").some((m) => m.body));
    expect(ctx.box.of("front.context").filter((m) => m.body).map((m) => m.text)).toEqual(["cat: an orange tabby"]);
    await ctx.kv.put("creature", { id: "duck", name: "duck" });
    await ctx.box.hello();
    await until(() => ctx.box.of("front.context").filter((m) => m.body).length >= 2);
    expect(ctx.box.of("front.context").filter((m) => m.body).at(-1).text).toBe("duck");
  });

  it("talker cards: Molty's first at connect, the agent's skills' when it names them, a skill with no card skipped (MIND.md 3)", async () => {
    const seen: string[] = [];
    const CARD = { molty: "Molty: the agent's voice and face.", "molty-astro": "Astro: the real sky on the screen." } as Record<string, string>;
    const fetch = async (req: Request) => {
      seen.push(req.url);
      if (req.url.endsWith("/packages/index.json")) return Response.json({ astro: { name: "Astro", version: "1", kind: "scenes", path: "packages/astro/astro.json", size: 12, sha256: "a".repeat(64), skills: ["molty-astro"] } });
      const m = /\/skills\/([a-z0-9-]+)\/TALKER\.md$/.exec(req.url);
      return m && CARD[m[1]] ? new Response(CARD[m[1]]) : new Response("no", { status: 404 });
    };
    const ctx = await setup({ fetch });
    await until(() => ctx.box.of("front.context").some((m) => m.cards));
    expect(ctx.box.of("front.context").filter((m) => m.cards).map((m) => m.text)).toEqual([CARD.molty]);
    const r = (await ctx.room.command(ctx.token, "front", { skills: ["molty-astro", "molty-none"] })) as any;
    expect(r.result.cards).toBe(true);
    expect(ctx.box.of("front.context").filter((m) => m.cards).at(-1).text).toBe(`${CARD.molty}\n\n${CARD["molty-astro"]}`);
    expect(await ctx.kv.get("front:skills")).toEqual(["molty-astro", "molty-none"]);
    expect(seen.some((u) => u.endsWith("/skills/molty-none/TALKER.md"))).toBe(false);
    expect(((await ctx.room.command(ctx.token, "front", { skills: ["Not A Skill"] })) as any).ok).toBe(false);
  });

  it("manners: the box's rules are kept per device, given to every box, the new one rides the next utterance; the agent may replace them (MIND.md 2)", async () => {
    const ctx = await setup();
    const rules = ["call me Juan", "stop saying you are a cat unless I ask"];
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "front.manners", rules, added: rules[1] }));
    await until(async () => JSON.stringify(await ctx.kv.get("front:manners")) === JSON.stringify(rules));
    const act = ((await ctx.room.ownerActivity(ctx.owner, { action: "get", query: {} })) as any).result.entries;
    expect(act.find((e: any) => e.ev === "front.manners")?.data).toMatchObject({ added: rules[1], n: 2 });
    // a box that (re)connects gets them
    await ctx.box.hello();
    await until(() => ctx.box.of("front.manners").length > 0);
    expect(ctx.box.of("front.manners").at(-1).rules).toEqual(rules);
    // the new rule rides the next utterance to the agent
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    expect((await ctx.inbox()).find((e) => e.type === "utterance")!.data.front).toMatchObject({ rule: { added: rules[1] } });
    // the agent replaces the list; too many or too long is refused
    expect(((await ctx.room.command(ctx.token, "front", { manners: ["be shorter"] })) as any).ok).toBe(true);
    expect(await ctx.kv.get("front:manners")).toEqual(["be shorter"]);
    expect(ctx.box.of("front.manners").at(-1).rules).toEqual(["be shorter"]);
    expect(((await ctx.room.command(ctx.token, "front", { manners: Array(13).fill("x") })) as any).ok).toBe(false);
    expect(((await ctx.room.command(ctx.token, "front", { manners: ["x".repeat(101)] })) as any).ok).toBe(false);
  });

  it("known: what the box learned about the person is kept per device, given to every box and on every utterance; the agent edits it; never a secret (MIND.md 4)", async () => {
    const ctx = await setup();
    const known = "Birthday: 1990-06-03.";
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "front.known", text: known, added: known }));
    await until(async () => (await ctx.kv.get("front:known")) === known);
    const act = ((await ctx.room.ownerActivity(ctx.owner, { action: "get", query: {} })) as any).result.entries;
    expect(act.find((e: any) => e.ev === "front.known")?.data).toEqual({ added: known, chars: known.length });
    expect(((await ctx.room.voiceSettings(ctx.owner, { action: "get" })) as any).result.front.known).toBe(known);
    // a box that (re)connects gets it
    await ctx.box.hello();
    await until(() => ctx.box.of("front.known").length > 0);
    expect(ctx.box.of("front.known").at(-1).text).toBe(known);
    // every utterance carries it to the agent
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    expect((await ctx.inbox()).find((e) => e.type === "utterance")!.data.front).toMatchObject({ known });
    // the agent edits it; too long, or anything that looks like a key, a token or a password, is refused, by either side
    expect(((await ctx.room.command(ctx.token, "front", { known: "Birthday: 1990-06-04." })) as any).ok).toBe(true);
    expect(ctx.box.of("front.known").at(-1).text).toBe("Birthday: 1990-06-04.");
    for (const bad of ["x".repeat(601), "Wi-Fi password: hunter22", "key sk-abcdef0123456789", "token ghp_abcdefghijklmnopqrstuvwxyz0123"]) {
      expect(((await ctx.room.command(ctx.token, "front", { known: bad })) as any).ok).toBe(false);
      await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "front.known", text: bad }));
    }
    expect(await ctx.kv.get("front:known")).toBe("Birthday: 1990-06-04.");
    expect(((await ctx.room.command(ctx.token, "front", { known: "" })) as any).ok).toBe(true);
    expect(await ctx.kv.get("front:known")).toBeUndefined();
    expect(ctx.box.of("front.known").at(-1).text).toBe("");
  });

  it("front.show: the box's scenes run as the agent's would, the first failure ends them; a missing or older package is the agent's (MIND.md 4)", async () => {
    const INDEX = { astrology: { name: "Astrology", version: "1.7.1", kind: "scenes", layouts: ["chart"], skills: ["molty-astro"], path: "packages/astrology/astrology.json", size: 1, sha256: "a".repeat(64) } };
    const fetch = async (req: Request) => (req.url.endsWith("/packages/index.json") ? new Response(JSON.stringify(INDEX)) : new Response("no", { status: 404 }));
    const show = { t: "front.show", id: "s1", cmds: [{ name: "scene.play", args: { pkg: "astrology", layout: "chart", params: { bodies: [] }, ttl_s: 60 } }, { name: "scene.queue", args: { pkg: "astrology", layout: "chart", params: {}, ttl_s: 5 } }] };
    const run = async (packages: Array<{ id: string; version: string }>, frame: Record<string, unknown> = show) => {
      const ctx = await setup({ fetch, caps: [...CAPS, "pkg", "scene"], packages });
      await ctx.room.socketMessage(ctx.box.sock, JSON.stringify(frame));
      await until(() => ctx.box.of("front.shown").length > 0);
      return ctx;
    };
    const ok = await run([{ id: "astrology", version: "1.7.1" }]);
    expect(ok.box.of("front.shown")).toEqual([{ t: "front.shown", id: "s1", ok: true }]);
    expect(ok.dev.cmds.filter((c) => c.name.startsWith("scene.")).map((c) => [c.name, c.args.layout])).toEqual([["scene.play", "chart"], ["scene.queue", "chart"]]);
    const act = ((await ok.room.ownerActivity(ok.owner, { action: "get", query: {} })) as any).result.entries;
    expect(act.find((e: any) => e.ev === "front.show")?.data).toEqual({ layouts: ["chart", "chart"], ok: true });
    // not on this Molty, or older than the catalog's: nothing plays, the box hands the turn to the agent
    for (const [have, error] of [[[], "not_installed"], [[{ id: "astrology", version: "1.0.0" }], "update"]] as const) {
      const ctx = await run([...have]);
      expect(ctx.box.of("front.shown")).toEqual([{ t: "front.shown", id: "s1", ok: false, error }]);
      expect(ctx.dev.cmds.some((c) => c.name.startsWith("scene."))).toBe(false);
    }
    // only scene.play then scene.queue, never anything else the box might send
    const odd = await run([{ id: "astrology", version: "1.7.1" }], { ...show, cmds: [{ name: "pkg.remove", args: { pkg: "astrology", id: "astrology" } }] });
    expect(odd.box.of("front.shown")).toEqual([{ t: "front.shown", id: "s1", ok: false, error: "invalid_args" }]);
    expect(odd.dev.cmds.some((c) => c.name === "pkg.remove")).toBe(false);
  });

  it("a long read-aloud answer streams to its end: every frame, the end flag within one frame of the last audio, text never holding audio", async () => {
    // live 2026-11-28 (run 7, the real device): two 23 to 28 word answers stalled at their end (the device never got the end)
    const LONG = "Got it, give the quick voice a short who is Dude prompt plus a few fresh memories, good idea, I will note it for the setup tonight and tell you when it is done.";
    const ctx = await setup({ caps: [...CAPS, "say_text"], sayTextMs: 400, timings: { sayChunkSamples: 5120, sayLeadFrames: 1 },
      box: { heard: ["what do you think about it?", "", ""], reply: () => ({ said: "Hmm, let me look.", wait: true }), pieces: true } });
    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id;
    const r = (await ctx.room.talk(ctx.token, { say: LONG, in_reply_to: t1, exact: true })) as any;
    expect(r.result).toMatchObject({ status: "done", how: "said" });
    const job = r.result.job as string;
    const fr = ctx.dev.frames[job];
    const audio = fr.reduce((n, f) => n + f.samples, 0);
    expect(audio).toBe(LONG.split(" ").length * 3200); // every sample of it reached the device
    const last = fr.filter((f) => f.samples > 0).at(-1)!;
    const end = fr.find((f) => f.end)!;
    expect(end).toBeDefined();
    expect(end.at - last.at).toBeLessThanOrEqual(320 + 60); // the end within one frame of the last audio
    const gaps = fr.slice(1).map((f, i) => f.at - fr[i].at);
    expect(Math.max(...gaps)).toBeLessThan(450); // paced, never held back (the device answered each say_text 400 ms late)
    expect(ctx.dev.named("say_text").filter((c) => c.args.job === job).length).toBeLessThanOrEqual(LONG.split(" ").length / 2);
  }, 20000);

  for (const seconds of [8.2, 9.7]) {
    it(`a ${seconds} s read-aloud made in under a second streams every sample and its end, in about its length`, async () => {
      // live 2026-11-28 (run 7): the device got 22 of 24.4 and 26 of 29.7 frames of two long answers, and no end
      const LONG = "Right: Yeah, mostly: queue a message into the shared multi-owner folder chat so the cloud agent picks it up there. Is that right?";
      const ctx = await setup({ caps: [...CAPS, "say_text"], sayTextMs: 5, timings: { sayChunkSamples: 5120, sayLeadFrames: 1 },
        box: { heard: ["does it make sense what i'm saying?", "", ""], reply: () => ({ said: "Let me see.", wait: true }), burst: { seconds } } });
      await ctx.shake();
      await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
      const t1 = (await ctx.inbox()).find((e) => e.type === "utterance")!.data.turn_id;
      const t0 = Date.now();
      const r = (await ctx.room.talk(ctx.token, { say: LONG, in_reply_to: t1 })) as any;
      expect(r.result).toMatchObject({ status: "done", how: "said" });
      const fr = ctx.dev.frames[r.result.job];
      expect(fr.reduce((n, f) => n + f.samples, 0)).toBe(Math.round(seconds * 16000)); // the tail too
      expect(fr.at(-1)!.end).toBe(true);
      const span = fr.at(-1)!.at - fr[0].at;
      expect(span).toBeGreaterThan(seconds * 1000 - 2 * 320 - 100); // paced: about its length less the lead
      expect(span).toBeLessThan(seconds * 1000);
      expect(Date.now() - t0).toBeLessThan(seconds * 1000 + 2500);
    }, 25000);
  }

  it("a line known before its first sound shows whole on the device, every word cued, with or without say_text", async () => {
    // live 2026-11-28 (run 8, the device): with the opener the say's text was only "Mm," and nothing of the line followed
    const LINE2 = "Mm, your calendar, let me check.";
    for (const caps of [CAPS, [...CAPS, "say_text"]]) {
      const ctx = await setup({ caps, box: { heard: ["what is on my calendar today?", ""], reply: () => ({ said: LINE2, wait: true }), plan: true, pieces: true } });
      await ctx.shake();
      await until(() => ctx.dev.named("say").length > 0);
      const say = ctx.dev.named("say")[0];
      expect(say.args.text).toBe(LINE2);
      await until(() => ctx.dev.ends[say.args.job] !== undefined, 3000);
      const head = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b.indexOf(10) < 0 ? b : b.subarray(0, b.indexOf(10))));
      const cued = ctx.sock.bins.map(head).filter((h) => h.s === say.args.job).flatMap((h) => h.w ?? []).map((c: number[]) => c[0]);
      expect(cued).toEqual(LINE2.split(" ").map((_, i) => i));
    }
  });

  it("with say_text, a talker's line that comes well after the opener still grows on the device from Mm, to its end (live 2026-11-28)", async () => {
    // live and in the rig: the line's words came 0.5 s after "Mm,", the text pump took "" (Mm, less its last word) for a
    // diverging text and stopped: the device showed "Mm," through a 6.6 s reply
    const LINE = "Mm, okay, I hear you. I can't see other chats, just mine.";
    const ctx = await setup({ caps: [...CAPS, "say_text"], box: { heard: ["what is on my calendar today?", ""], reply: () => ({ said: LINE, wait: false }), openerFirst: true, generatedAfterMs: 500 } });
    await ctx.shake();
    await until(() => ctx.dev.named("say").length > 0);
    const say = ctx.dev.named("say")[0];
    await until(() => ctx.dev.ends[say.args.job] !== undefined, 4000);
    expect(say.args.text).toBe("Mm,");
    const st = ctx.dev.named("say_text").filter((c) => c.args.job === say.args.job).map((c) => c.args.text);
    expect(st.at(-1)).toBe(LINE);
    for (let i = 1; i < st.length; i++) expect(st[i].startsWith(st[i - 1])).toBe(true); // each continues the one before
  });

  it("with say_text, an opener's say shows Mm, and the line's text goes before the line's audio", async () => {
    const LINE4 = "Mm, your calendar, let me check.";
    const ctx = await setup({ caps: [...CAPS, "say_text"], box: { heard: ["what is on my calendar today?", ""], reply: () => ({ said: LINE4, wait: true }), openerFirst: true } });
    await ctx.shake();
    await until(() => ctx.dev.named("say").length > 0);
    const say = ctx.dev.named("say")[0];
    await until(() => ctx.dev.ends[say.args.job] !== undefined, 3000);
    expect(say.args.text).toBe("Mm,");
    const st = ctx.dev.named("say_text").filter((c) => c.args.job === say.args.job);
    expect(st.at(-1)!.args.text).toBe(LINE4);
    const full = st.find((c) => c.args.text === LINE4)!;
    const fr = ctx.dev.frames[say.args.job];
    // the opener's frame may go first; every frame carrying the line's audio comes after its text
    let at = 0;
    const after = fr.filter((f) => ((at += f.samples), at > 3200 && f.samples > 0));
    expect(after.length).toBeGreaterThan(0);
    for (const f of after) expect(f.n).toBeGreaterThan(full.n);
  });

  it("a word the box places again reaches the device with its new place, in a later frame", async () => {
    // the device keeps a word's latest cue (link_audio.c: s_cue[word] = sample per frame header)
    const LINE3 = "Mm, your calendar, let me check.";
    const ctx = await setup({ box: { heard: ["what is on my calendar today?", ""], reply: () => ({ said: LINE3, wait: true }), plan: true, pieces: true, recue: true } });
    await ctx.shake();
    await until(() => ctx.dev.named("say").length > 0);
    const job = ctx.dev.named("say")[0].args.job;
    await until(() => ctx.dev.ends[job] !== undefined, 3000);
    const head = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b.indexOf(10) < 0 ? b : b.subarray(0, b.indexOf(10))));
    const latest = new Map<number, number>();
    for (const h of ctx.sock.bins.map(head).filter((h) => h.s === job)) for (const [w, at] of h.w ?? []) latest.set(w, at);
    const n = LINE3.split(" ").length;
    expect([...latest.keys()].sort((a, b) => a - b)).toEqual([...Array(n).keys()]);
    for (let w = 0; w < n - 1; w++) expect(latest.get(w)).toBe(Math.round((0.2 * w + 0.05) * 16000));
  });

  it("no say_text to a device without the cap", async () => {
    const old = await run({ caps: CAPS });
    expect(old.ctx.dev.named("say_text")).toEqual([]);
    // as before: cues only for the words its cmd say showed
    const head = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b.indexOf(10) < 0 ? b : b.subarray(0, b.indexOf(10))));
    const cued = old.ctx.sock.bins.map(head).filter((h) => h.s === old.job).flatMap((h) => h.w ?? []).map((c: number[]) => c[0]);
    expect(Math.max(...cued)).toBeLessThan((old.ctx.dev.named("say")[0].args.text as string).split(" ").length);
  });

  it("none after the device said taken:false", async () => {
    const off = await run({ sayText: () => false });
    expect(off.texts.length).toBe(1);
  });
});

describe("voice front: helpers", () => {
  it("a front say's first text waits for its sentence only on a device that cannot take the rest later (cap say_text)", async () => {
    // live 2026-11-28 (rig run 4): every reply's first audio waited the whole 150 ms text hold
    const sp = { final: false, feed: { done: false }, said: "Got", changed: () => new Promise(() => {}) } as any;
    // a manual clock (no real timer on a slow runner): time moves only when a timer it holds is fired
    let now = 0;
    const timers: Array<{ at: number; fn: () => void }> = [];
    const clock = { now: () => now, setTimeout: (fn: () => void, ms: number) => timers.push({ at: now + ms, fn }), clearTimeout: () => {} };
    expect(await frontText(sp, clock, 0, ["say", "say_text"])).toBe("Got");
    expect(timers).toEqual([]); // the first word is enough: no wait at all
    let done = false;
    const p = frontText(sp, clock, 0, ["say"]).then(() => (done = true));
    for (let i = 0; i < 10 && !done; i++) {
      await Promise.resolve();
      const t = timers.shift();
      if (t) (now = t.at), t.fn();
      await new Promise((r) => setImmediate(r));
    }
    await p;
    expect(now).toBe(FRONT.textHoldMs); // it waited the whole hold for its sentence, and no longer
  });

  it("stop phrases are only the whole utterance", () => {
    for (const t of ["bye", "Bye bye, Molty!", "that's all", "Okay, stop.", "thanks, bye"]) expect(stopPhrase(t)).toBe(true);
    for (const t of ["stop the build", "say bye to Ana", "what's all this"]) expect(stopPhrase(t)).toBe(false);
  });

  it("the turn's line", () => {
    const s = frontTurnSummary({ endAt: 1000, replyAt: 1250, boxMs: 210, replyOut: 1480, utteranceAt: 1600, waiting: true, agentAt: 5000, agentOut: 5400 });
    expect(s.ms).toEqual({ reply: 250, box: 210, reply_first_audio: 480, utterance: 600, agent_answer: 4000, agent_first_audio: 4400 });
    expect(s.line).toBe("front turn: Molty answered 0.48 s after the person stopped (model 0.21 s), utterance 0.60 s, handed to the agent, agent answered 4.00 s, spoken 4.40 s");
    // live: a turn with no utterance (a talk's listen) printed "utterance -"
    expect(frontTurnSummary({ endAt: 1000, replyAt: 1001, replyOut: 2059 }).line).toBe("front turn: Molty answered 1.06 s after the person stopped");
  });
});

describe("voice front: staged wait and talker gestures", () => {
  it("forwards validated tts.marks on the front's own lines and drops unknown or working cues", async () => {
    const ctx = await setup({ box: { heard: ["hi molty", ""], reply: () => ({ said: "Doing great!", wait: false }) } });
    // Intercept front.reply from box and inject tts.marks before audio
    const orig = ctx.room.socketMessage.bind(ctx.room);
    ctx.room.socketMessage = (sock, msg) => {
      if (typeof msg === "string") {
        const f = JSON.parse(msg);
        if (f.t === "front.reply") {
          const r = orig(sock, msg);
          void orig(sock, JSON.stringify({ t: "tts.marks", id: f.id, marks: [[0, "nod"], [1, "bogus"], [1, "working"], [1, "inspect"], [1, "happy"]] }));
          return r;
        }
      }
      return orig(sock, msg);
    };
    await ctx.shake();
    await until(() => ctx.dev.named("say").length > 0);
    const say = ctx.dev.named("say")[0];
    // CAPS lacks "working" cap so "inspect" is dropped; "bogus" and "working" are always dropped
    expect(say.args.marks).toEqual([[0, "nod"], [1, "happy"]]);
  });

  it("front v2 gets stall:true, plays front.say with ask:true, and tags the person's answer with front.adds_to", async () => {
    const ctx = await setup({ box: { heard: ["check my calendar", "the work one", ""], reply: (h) => ({ said: h.includes("work") ? "Got it, thanks." : "Checking your calendar.", wait: true }) } });
    // Re-hello as front: 2
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "voice.hello", name: "box", stt: true, tts: true, front: 2, engine: "haru" }));
    const welcomes = ctx.box.got.filter((m: any) => m.t === "voice.welcome");
    expect(welcomes.at(-1).stall).toBe(true);

    await ctx.shake();
    await until(async () => (await ctx.inbox()).some((e) => e.type === "utterance"));
    const firstUtt = (await ctx.inbox()).find((e) => e.type === "utterance")!;
    const firstTurnId = firstUtt.data.turn_id as string;
    const firstSid = ctx.box.got.find((m: any) => m.t === "stt.start")!.id as string;

    // Wait for holding line to finish playing; relay's own 150ms frontWaitMs must NOT fire a tts wait
    await until(() => ctx.dev.named("say").length === 1);
    await until(() => ctx.dev.ends[ctx.dev.named("say")[0].args.job] !== undefined);
    await new Promise((r) => setTimeout(r, 220));
    expect(ctx.box.got.filter((m: any) => m.t === "tts" && m.front === "wait")).toEqual([]);

    // Box sends a staged-wait question (front.say ask:true) with a gesture mark
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "front.say", id: "fs1", turn: firstSid, ask: true }));
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "tts.marks", id: "fs1", marks: [[0, "glance_left"]] }));
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "tts.text", id: "fs1", text: "Work or personal?", final: true }));
    await ctx.room.socketMessage(ctx.box.sock, encodeAudioFrame({ s: "fs1", seq: 0, kind: "pcm16", rate: 16000, end: false }, new Uint8Array(new Int16Array(3200).fill(700).buffer)));
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "tts.end", id: "fs1" }));

    // Relay plays the stall question with its gesture, then opens a listen for the answer
    await until(() => ctx.dev.named("say").length >= 2);
    expect(ctx.dev.named("say")[1].args.marks).toEqual([[0, "glance_left"]]);
    await until(async () => (await ctx.inbox()).filter((e) => e.type === "utterance").length >= 2, 3000);
    const secondUtt = (await ctx.inbox()).filter((e) => e.type === "utterance")[1];
    expect((secondUtt.data.front as any)?.adds_to).toBe(firstTurnId);
  });

  it("non-ask front.say stays waiting (survives DO hibernation via socket meta) and backchannel hint nods", async () => {
    const ctx = await setup({ box: { heard: ["check my calendar", ""], reply: () => ({ said: "Checking your calendar.", wait: true }) } });
    // Simulate DO hibernation: socket meta already has stall:true without boxed() running again
    const m = ctx.box.sock.getMeta()!;
    ctx.box.sock.setMeta({ ...m, box: { ...m.box!, stall: true } });

    await ctx.shake();
    await until(() => ctx.box.got.some((x: any) => x.t === "stt.start"));
    const sid = ctx.box.got.find((x: any) => x.t === "stt.start")!.id as string;
    // Backchannel hint while listening fires a silent nod gesture
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "stt.hint", id: sid, k: "backchannel", text: "mhm" }));
    await until(() => ctx.dev.named("act").some((c) => c.args.action === "nod"));

    await until(() => ctx.dev.named("say").length === 1);
    await until(() => ctx.dev.ends[ctx.dev.named("say")[0].args.job] !== undefined);
    await new Promise((r) => setTimeout(r, 30)); // let say.done clear the audio lock
    const listensBefore = ctx.dev.named("listen").length;

    // Non-ask staged-wait remark plays, then MUST stay waiting (no extra listen opened)
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "front.say", id: "fs2", turn: sid }));
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "tts.text", id: "fs2", text: "Still thinking about that.", final: true }));
    await ctx.room.socketMessage(ctx.box.sock, encodeAudioFrame({ s: "fs2", seq: 0, kind: "pcm16", rate: 16000, end: false }, new Uint8Array(new Int16Array(3200).fill(700).buffer)));
    await ctx.room.socketMessage(ctx.box.sock, JSON.stringify({ t: "tts.end", id: "fs2" }));

    await until(() => ctx.dev.named("say").length >= 2);
    await until(() => ctx.dev.ends[ctx.dev.named("say")[1].args.job] !== undefined);
    await new Promise((r) => setTimeout(r, 120));
    expect(ctx.dev.named("listen").length).toBe(listensBefore);
  });
});
