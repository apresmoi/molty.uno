import type { ActivityDraft } from "./activity.js";
import type { Outcome, PairRequest, PairResult } from "./api.js";
import { b64urlEncode, randomBytes, randomDigits, safeEqual, sha256Hex } from "./crypto.js";
import { LINK_CODE_RE } from "./protocol.js";
import type { Clock, KV } from "./store.js";
import { API_VERSION } from "./version.js";

const INVITE_TTL_MS = 15 * 60 * 1000;
const MAX_AGENTS = 8;
const fail = (error: string, message?: string) => ({ ok: false as const, error, ...(message ? { message } : {}) });
const voiceLabel = (name: string) => /^voice box\b/i.test(name) ? name : `voice box · ${name}`;

export const PAIR_KEYS = {
  link: "link",
  pairCurrent: "paircur",
  pair: (id: string) => `pair:${id}`,
  token: (hash: string) => `tok:${hash}`,
  cur: (hash: string) => `cur:${hash}`,
  evSeq: "evseq",
};

interface PairingDeps {
  deviceId: string;
  kv: KV;
  clock: Clock;
  textOnly: boolean;
  windowMs: number;
  prompt(): ((frame: { t: "pair.request"; req: string; agent_name: string; code: string }) => void) | undefined;
  record(draft: ActivityDraft): Promise<void>;
  wait(id: string, ms: number): Promise<void>;
  notify(id: string): void;
  withPoll(id: string, ms: number, run: () => Promise<Outcome<PairResult>>): Promise<Outcome<PairResult>>;
  schedule(): Promise<void>;
  unpairBox(): Promise<number>;
  expireBox(hash: string): void;
}

interface PairRecord {
  id: string;
  req: string;
  code: string;
  invite?: string;
  agent_name: string;
  /** A voice box pairing (absent = agent). */
  role?: "voice";
  created: number;
  expires: number;
  status: "pending" | "approved" | "rejected" | "timeout";
  token?: string;
}

const K = PAIR_KEYS;

export class Pairing {
  private chain = Promise.resolve();

  constructor(private readonly deps: PairingDeps) {}

  announce(code: unknown): Promise<void> {
    return this.exclusive(() => this.saveCode(code));
  }

  purge(): Promise<void> {
    return this.exclusive(() => this.purgePairs());
  }

  async pending(): Promise<boolean> {
    const id = await this.deps.kv.get<string>(K.pairCurrent);
    const rec = id && await this.deps.kv.get<PairRecord>(K.pair(id));
    return !!rec && rec.status === "pending" && this.deps.clock.now() < rec.expires;
  }

  async nextExpiry(): Promise<number> {
    let next = Infinity;
    for (const rec of (await this.deps.kv.list<PairRecord>("pair:")).values()) next = Math.min(next, rec.expires);
    return next;
  }

  async uncollected(token: string): Promise<boolean> {
    const legacy = await this.deps.kv.list<PairRecord>("pair:");
    return [...legacy.values()].some((p) => p.token && safeEqual(p.token, token));
  }

  private async saveCode(code: unknown) {
    if (typeof code !== "string" || !LINK_CODE_RE.test(code)) return;
    await this.deps.kv.update<{ code: string; at: number }, void>(K.link, (cur) => ({
      next: cur?.code === code ? undefined : { code, at: this.deps.clock.now() },
      result: undefined,
    }));
  }

  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const work = this.chain.then(fn);
    this.chain = work.then(() => {}, () => {});
    return work;
  }

  async pair(req: PairRequest): Promise<Outcome<PairResult>> {
    const waitMs = Math.max(0, Math.min(req.wait_ms ?? this.deps.windowMs, this.deps.windowMs));
    if (req.pair_id !== undefined) {
      if (typeof req.pair_id !== "string" || !/^p_[A-Za-z0-9_-]{22}$/.test(req.pair_id)) return fail("invalid_args", "bad pair_id");
      return this.awaitPair(req.pair_id, waitMs);
    }
    const started = await this.exclusive(() => this.beginPair(req));
    if (typeof started !== "string") return started;
    return this.awaitPair(started, waitMs);
  }

  private async beginPair(req: PairRequest): Promise<Outcome<PairResult> | string> {
    const name = req.agent_name;
    if (typeof name !== "string" || name.trim().length === 0 || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
      return fail("invalid_args", "agent_name must be 1..64 printable characters");
    }
    if (req.role !== undefined && req.role !== "agent" && req.role !== "voice") return fail("invalid_args", 'role must be "agent" or "voice"');
    const voice = req.role === "voice";
    if (voice && this.deps.textOnly) return fail("voice_off");
    if (typeof req.link_code !== "string" || !LINK_CODE_RE.test(req.link_code)) return fail("bad_link_code");
    const prompt = this.deps.prompt();
    if (!prompt) return fail("device_offline");
    const now = this.deps.clock.now();
    const link = await this.deps.kv.get<{ code: string; at: number; used?: boolean }>(K.link);
    if (!link || link.used || !Number.isFinite(link.at) || now - link.at >= INVITE_TTL_MS || !safeEqual(link.code, req.link_code)) return fail("bad_link_code");
    await this.purgePairs();
    if (await this.deps.kv.get<string>(K.pairCurrent)) return fail("pair_busy");
    const pairs = await this.deps.kv.list<PairRecord>("pair:");
    if (pairs.size >= MAX_AGENTS + 1) return fail("pair_busy");
    if (!voice) {
      const agents = [...(await this.deps.kv.list<{ role?: string }>("tok:")).values()].filter((t) => !t.role);
      const reserved = [...pairs.values()].filter((p) => p.status === "approved" && !p.role && !p.token);
      if (agents.length + reserved.length >= MAX_AGENTS) return fail("pair_busy", "8 agents are already paired or approved. Revoke a token or use Forget link on Molty.");
    }
    const rec: PairRecord = {
      id: `p_${b64urlEncode(randomBytes(16))}`,
      req: b64urlEncode(randomBytes(6)),
      code: randomDigits(4),
      invite: link.code,
      agent_name: name.trim(),
      ...(voice ? { role: "voice" as const } : {}),
      created: now,
      expires: now + this.deps.windowMs,
      status: "pending",
    };
    await this.deps.kv.write({ [K.pair(rec.id)]: rec, [K.pairCurrent]: rec.id }, []);
    await this.deps.schedule();
    const shown = voice ? voiceLabel(rec.agent_name) : rec.agent_name;
    try {
      prompt({ t: "pair.request", req: rec.req, agent_name: shown, code: rec.code });
    } catch {
      await this.discardPair(rec);
      return fail("device_offline");
    }
    return rec.id;
  }

  private async discardPair(rec: PairRecord) {
    const keys = [K.pair(rec.id)];
    if ((await this.deps.kv.get<string>(K.pairCurrent)) === rec.id) keys.push(K.pairCurrent);
    // Migrate approvals made before tokens were minted at pickup.
    const hash = rec.token ? await sha256Hex(rec.token) : undefined;
    if (hash) keys.push(K.token(hash), K.cur(hash));
    await this.deps.kv.write({}, keys);
    if (hash) this.deps.expireBox(hash);
    this.deps.notify(rec.id);
  }

  private async purgePairs() {
    const now = this.deps.clock.now();
    for (const rec of (await this.deps.kv.list<PairRecord>("pair:")).values()) {
      if (now >= rec.expires) await this.discardPair(rec);
    }
    const current = await this.deps.kv.get<string>(K.pairCurrent);
    if (current && !(await this.deps.kv.get(K.pair(current)))) await this.deps.kv.delete(K.pairCurrent);
  }

  private async takePair(id: string): Promise<Outcome<PairResult> | PairRecord> {
    const rec = await this.deps.kv.get<PairRecord>(K.pair(id));
    if (!rec) return fail("not_found", "unknown or already-claimed pair_id");
    if (this.deps.clock.now() >= rec.expires || (this.deps.textOnly && rec.role === "voice")) {
      await this.discardPair(rec);
      return fail(this.deps.textOnly && rec.role === "voice" ? "voice_off" : "timeout");
    }
    if (rec.status === "pending") return rec;
    if (rec.status !== "approved") {
      await this.discardPair(rec);
      return fail(rec.status === "rejected" ? "rejected" : "timeout");
    }
    const token = rec.token ?? `${this.deps.deviceId}.${b64urlEncode(randomBytes(32))}`;
    const hash = await sha256Hex(token);
    if (this.deps.clock.now() >= rec.expires) {
      await this.discardPair(rec);
      return fail("timeout");
    }
    if (!rec.token) {
      if (rec.role === "voice") await this.deps.unpairBox();
      const agent = { agent_name: rec.agent_name, created: this.deps.clock.now(), claimed: true as const, ...(rec.role ? { role: rec.role } : {}) };
      const puts: Record<string, unknown> = { [K.token(hash)]: agent };
      if (!rec.role) puts[K.cur(hash)] = (await this.deps.kv.get<number>(K.evSeq)) ?? 0;
      await this.deps.kv.write(puts, [K.pair(id)]);
    } else await this.deps.kv.delete(K.pair(id));
    // The pickup and token write already committed. A failed activity write must not hide the token.
    await this.deps.record({ ts: this.deps.clock.now(), kind: "pair", ev: "approved", who: hash.slice(0, 16), agent: rec.agent_name, ...(rec.role ? { data: { role: rec.role } } : {}) }).catch(() => {});
    return { ok: true, result: { status: "approved", agent_token: token, device_id: this.deps.deviceId, agent_name: rec.agent_name, code: rec.code, api_version: API_VERSION, ...(rec.role ? { role: rec.role } : {}) } };
  }

  private async awaitPair(id: string, waitMs: number): Promise<Outcome<PairResult>> {
    const out = await this.deps.withPoll(id, waitMs, async () => {
      const deadline = this.deps.clock.now() + waitMs;
      for (;;) {
        const step = await this.exclusive<Outcome<PairResult> | { wake: Promise<void> }>(async () => {
          const rec = await this.takePair(id);
          if ("ok" in rec) return rec;
          const now = this.deps.clock.now();
          const remaining = Math.min(deadline, rec.expires) - now;
          if (remaining > 0) return { wake: this.deps.wait(id, remaining) };
          if (now >= rec.expires) {
            await this.discardPair(rec);
            return fail("timeout");
          }
          return { ok: true, result: { status: "pending", pair_id: rec.id, code: rec.code, expires_in_s: Math.ceil((rec.expires - now) / 1000) } } as const;
        });
        if ("wake" in step) await step.wake;
        else return step;
      }
    });
    return !out.ok && out.error === "too_many_polls" ? this.awaitPair(id, 0) : out;
  }

  async decide(frame: Record<string, unknown>) {
    return this.exclusive(async () => {
      const id = await this.deps.kv.get<string>(K.pairCurrent);
      if (!id) return;
      const rec = await this.deps.kv.get<PairRecord>(K.pair(id));
      if (!rec || rec.status !== "pending" || typeof frame.req !== "string" || !safeEqual(rec.req, frame.req)) return;
      if (this.deps.clock.now() >= rec.expires) rec.status = "timeout";
      else if (frame.ok === true) rec.status = "approved";
      else rec.status = frame.reason === "timeout" ? "timeout" : "rejected";
      const puts: Record<string, unknown> = { [K.pair(id)]: rec };
      if (rec.status === "approved") {
        const invite = await this.deps.kv.get<{ code: string; at: number }>(K.link);
        if (invite) {
          const code = frame.link_code;
          // Consuming an invitation and recording approval commit together.
          const used = rec.invite ?? invite.code;
          if (typeof code === "string" && LINK_CODE_RE.test(code) && code !== used && code !== invite.code) {
            puts[K.link] = { code, at: this.deps.clock.now() };
          } else if (invite.code === used) puts[K.link] = { ...invite, used: true };
        }
      }
      await this.deps.kv.write(puts, [K.pairCurrent]);
      if (rec.status !== "approved") {
        await this.saveCode(frame.link_code);
        await this.deps.record({ ts: this.deps.clock.now(), kind: "pair", ev: rec.status, agent: rec.agent_name, ...(rec.role ? { data: { role: "voice" } } : {}) });
      }
      this.deps.notify(id);
    });
  }
}
