import { DeviceRoom, type DeviceSocket, type RoomDeps, type RoomTimings, type SocketMeta } from "../src/core/room.js";
import { MemoryKV, realClock } from "../src/core/store.js";
import { b64Encode } from "../src/core/crypto.js";
import type { VoiceProvider } from "../src/voice/types.js";
import { BUILTIN_PHRASES } from "../src/core/phrases.js";

/** Texts of the built-in quick phrases: the relay warms the next auto filler's audio during a listen (core/phrases.ts). */
export const FILLER_TEXTS: ReadonlySet<string> = new Set(BUILTIN_PHRASES.map((p) => p.text));
/** TTS texts other than the filler warm-up. */
export const spoken = (texts: string[]) => texts.filter((t) => !FILLER_TEXTS.has(t));

export const DEVICE = "molty-k7m2q9xa4c";
export const KEY = b64Encode(new Uint8Array(32).fill(7));
export const OWNER = "0123456789abcdef0123456789abcdef";
export const LINK = "ABCD2345";

export class FakeSocket implements DeviceSocket {
  meta: SocketMeta | undefined;
  texts: string[] = [];
  bins: Uint8Array[] = [];
  closed: { code: number; reason: string } | undefined;
  constructor(private readonly host: FakeHost) {}
  sendText(t: string) {
    if (this.closed) throw new Error("closed");
    this.texts.push(t);
  }
  sendBinary(b: Uint8Array) {
    if (this.closed) throw new Error("closed");
    this.bins.push(b);
  }
  close(code: number, reason: string) {
    if (this.closed) return;
    this.closed = { code, reason };
    this.host.onClose?.(this);
  }
  getMeta() {
    return this.meta;
  }
  setMeta(m: SocketMeta) {
    this.meta = structuredClone(m);
  }
  same(o: DeviceSocket): boolean {
    return o === this;
  }
  frames() {
    return this.texts.map((t) => JSON.parse(t));
  }
  last(t: string) {
    return this.frames().filter((f) => f.t === t).at(-1);
  }
}

export class FakeHost {
  list: FakeSocket[] = [];
  onClose?: (s: FakeSocket) => void;
  /** Keep listing closed sockets, as Cloudflare's getWebSockets() may still list CLOSING ones. */
  keepClosing = false;
  sockets() {
    return this.keepClosing ? [...this.list] : this.list.filter((s) => !s.closed);
  }
  open() {
    const s = new FakeSocket(this);
    this.list.push(s);
    return s;
  }
}

export class FakeVoice implements VoiceProvider {
  name = "fake";
  ttsCalls: Array<{ text: string; voice?: string }> = [];
  sttCalls: Int16Array[] = [];
  ttsSamples = 16000; // 1 s
  sttText = "hello molty";
  async tts(text: string, opts: { voice?: string }) {
    this.ttsCalls.push({ text, voice: opts.voice });
    return new Int16Array(this.ttsSamples).fill(1000);
  }
  async stt(pcm: Int16Array) {
    this.sttCalls.push(pcm);
    return this.sttText;
  }
}

/** The skill's CHANGES.md on GitHub: tests that don't pass `skillChanges` never see the room read it. */
const CHANGES_RE = /\/skills\/molty\/CHANGES\.md$/;

export function makeRoom(opts: { kv?: MemoryKV; deviceId?: string; host?: FakeHost; voice?: FakeVoice; timings?: Partial<RoomTimings>; skillChanges?: string } & Partial<Pick<RoomDeps, "github" | "enroll" | "requireBoundId" | "admitDevice" | "webhooksEnabled" | "e2eMode" | "clock" | "scheduler" | "fetch" | "resolveHost" | "log" | "releases" | "classifier" | "reflexKeys" | "packagesRef" | "voiced" | "defaultFirstWords">> = {}) {
  const kv = opts.kv ?? new MemoryKV();
  const host = opts.host ?? new FakeHost();
  const voice = opts.voice ?? new FakeVoice();
  const room = new DeviceRoom({
    deviceId: opts.deviceId ?? DEVICE,
    kv,
    clock: opts.clock ?? realClock,
    voice,
    host,
    timings: opts.timings,
    scheduler: opts.scheduler,
    enroll: opts.enroll,
    requireBoundId: opts.requireBoundId,
    defaultFirstWords: opts.defaultFirstWords,
    admitDevice: opts.admitDevice,
    webhooksEnabled: opts.webhooksEnabled,
    e2eMode: opts.e2eMode,
    github: opts.github,
    fetch: async (req: Request) => {
      if (CHANGES_RE.test(req.url)) return opts.skillChanges ? new Response(opts.skillChanges) : new Response("offline in tests", { status: 503 });
      return opts.fetch ? opts.fetch(req) : new Response("offline in tests", { status: 503 });
    },
    resolveHost: opts.resolveHost,
    log: opts.log,
    releases: opts.releases,
    packagesRef: opts.packagesRef,
    reflexKeys: opts.reflexKeys,
    classifier: opts.classifier,
    // the fixtures' clips are flat tones, not voices: every listen counts as voiced unless a test
    // passes its own check (`voiced: undefined` in opts: the real one, core/voiced.ts)
    voiced: "voiced" in opts ? opts.voiced : () => true,
  });
  host.onClose = (s) => room.socketClose(s, s.closed?.code);
  return { room, kv, host, voice };
}

export async function connect(room: DeviceRoom, host: FakeHost, key = KEY, link: string | null = LINK, hello: Record<string, unknown> = {}) {
  const s = host.open();
  room.socketOpen(s);
  await room.socketMessage(s, JSON.stringify({ t: "hello", id: room.deviceId, key, fw: "test-fw", owner_key: OWNER, caps: ["say", "listen"], ...(link ? { link_code: link } : {}), ...hello }));
  return s;
}

/** Let queued microtasks (KV awaits) run. */
export const flush = async (n = 20) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
