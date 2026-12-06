// Agent events inbox, webhook registration/delivery, and alarm scheduling extracted from DeviceRoom.

import type { EventsRequest, Outcome, WebhookRequest } from "./api.js";
import type { ActivityLog, ValidatedActivityArgs } from "./activity.js";
import { legacyActivityArgs } from "./activity.js";
import type { AudioKeep } from "./audio-keep.js";
import { type AgentEvent, DEFAULT_WEBHOOK_EVENTS, INBOX_LIMITS, SAMPLE_EVENTS, UTTERANCE_EVENT, eventId, webhookWants } from "./events.js";
import type { Pairing } from "./pairing.js";
import { isRecord, type JsonObject } from "./protocol.js";
import type { Clock, KV } from "./store.js";
import {
  type DeliveryError,
  type GuardResult,
  type RenderedRequest,
  type Resolver,
  WEBHOOK_LIMITS,
  WebhookFailure,
  type WebhookRecord,
  categorize,
  guardWebhookUrl,
  newWebhookSecret,
  parseWebhookSpec,
  redactRendered,
  redactUrl,
  redactWebhook,
  renderRequest,
  signatureHeader,
} from "./webhook.js";
import { type Delivery, K, type RateRecord, type RoomDeps, type TokenRecord, type WebhookWrite, fail, publicEvent } from "./room-types.js";

export interface RoomEventBusDeps {
  deviceId: string;
  kv: KV;
  clock: Clock;
  log: NonNullable<RoomDeps["log"]>;
  scheduler: RoomDeps["scheduler"];
  fetcher: NonNullable<RoomDeps["fetch"]>;
  resolveHost: RoomDeps["resolveHost"];
  webhooksEnabled: boolean;
  activity: ActivityLog;
  pairing: Pairing;
  audioKeep: AudioKeep;
  notifyInbox(): void;
  waitInbox(ms: number, signal?: AbortSignal): Promise<void>;
  withPoll<T>(key: string, waitMs: number, run: () => Promise<Outcome<T>>): Promise<Outcome<T>>;
  agentAuth(token: string): Promise<{ rec: TokenRecord; hash: string } | ReturnType<typeof fail>>;
  ride<T>(a: { rec: TokenRecord; hash: string }, out: Outcome<T>): Promise<Outcome<T>>;
  withFwNotice<T>(a: { rec: TokenRecord; hash: string }, out: Outcome<T>): Promise<Outcome<T>>;
}

export class RoomEventBus {
  private readonly d: RoomEventBusDeps;
  private alarmChain = Promise.resolve();
  private droppedEvents = 0;
  private evChain: Promise<void> = Promise.resolve();

  constructor(deps: RoomEventBusDeps) {
    this.d = deps;
  }

  /**
   * Serialized so concurrent frames cannot race the sequence counter. `relay`: relay-generated, not
   * rate-limited. `to`: one agent's token hash (only that agent reads it and only its webhook gets it).
   */
  appendEvent(type: string, data: JsonObject, relay = false, to?: string): Promise<void> {
    const run = this.evChain.then(() => this.doAppend(type, data, relay, to));
    this.evChain = run.catch(() => {});
    return run;
  }

  private async doAppend(type: string, data: JsonObject, relay: boolean, to?: string) {
    const now = this.d.clock.now();
    if (!relay) {
      const rate = (await this.d.kv.get<RateRecord>(K.evRate)) ?? { start: now, n: 0, dropped: 0 };
      if (now - rate.start >= 60000) {
        Object.assign(rate, { start: now, n: 0, dropped: rate.dropped + this.droppedEvents });
        this.droppedEvents = 0;
      }
      if (rate.n >= INBOX_LIMITS.perMinute) {
        this.droppedEvents++;
        return;
      }
      rate.n++;
      await this.d.kv.put(K.evRate, rate);
    }
    const seq = ((await this.d.kv.get<number>(K.evSeq)) ?? 0) + 1;
    await this.d.kv.put(K.evSeq, seq);
    const ev: AgentEvent = { id: eventId(seq), type, ts: now, data, ...(to ? { to } : {}) };
    await this.d.kv.put(K.ev(seq), ev);
    for (const [key, old] of await this.d.kv.list<AgentEvent>("ev:")) {
      const oldSeq = Number(key.slice(3));
      if (oldSeq <= seq - INBOX_LIMITS.keep || now - old.ts > INBOX_LIMITS.maxAgeMs) await this.d.kv.delete(key);
    }
    this.d.notifyInbox();
    if (!this.d.webhooksEnabled) return;
    let queued = false;
    for (const [key, tok] of await this.d.kv.list<TokenRecord>("tok:")) {
      const hash = key.slice(4);
      if (!tok.webhook || tok.webhook.disabled || !webhookWants(tok.webhook.events, type) || (to && to !== hash)) continue;
      await this.d.kv.put<Delivery>(K.whq(hash, seq), { tok: hash, seq, attempt: 0, due: now });
      queued = true;
    }
    if (queued) await this.scheduleAlarm();
  }

  /** Unread events after `since` (default: the agent's cursor), oldest first, at most `limit`. */
  async readInbox(hash: string, since: number | undefined, limit: number) {
    const head = (await this.d.kv.get<number>(K.evSeq)) ?? 0;
    let cursor = await this.d.kv.get<number>(K.cur(hash));
    if (cursor === undefined) {
      cursor = head; // tokens minted before the inbox existed start at the head
      await this.d.kv.put(K.cur(hash), cursor);
    }
    const from = Math.min(since ?? cursor, head);
    if (from >= head) return { events: [] as AgentEvent[], next: from, more: false, cursor };
    const now = this.d.clock.now();
    const unread = [...(await this.d.kv.list<AgentEvent>("ev:")).entries()]
      .map(([key, ev]) => ({ seq: Number(key.slice(3)), ev }))
      .filter((e) => e.seq > from && now - e.ev.ts <= INBOX_LIMITS.maxAgeMs && (!e.ev.to || e.ev.to === hash));
    const page = unread.slice(0, limit);
    return { events: page.map((e) => publicEvent(e.ev)), next: page.length ? page[page.length - 1].seq : from, more: unread.length > page.length, cursor };
  }

  async advance(hash: string, cursor: number, next: number) {
    if (next > cursor) await this.d.kv.put(K.cur(hash), next);
  }

  /**
   * Ride-along: attach this agent's unread events to a SUCCESSFUL outcome and
   * mark them read. Errors carry nothing and move nothing.
   */
  async withInbox<T>(hash: string, out: Outcome<T>): Promise<Outcome<T>> {
    if (!out.ok) return out;
    const r = await this.readInbox(hash, undefined, INBOX_LIMITS.piggyback);
    if (r.events.length === 0) return out;
    await this.advance(hash, r.cursor, r.next);
    return { ...out, inbox: { events: r.events, more: r.more, now: this.d.clock.now() } };
  }

  async eventsNow(token: string, req: EventsRequest): Promise<Outcome> {
    const a = await this.d.agentAuth(token);
    if ("ok" in a) return a;
    if (req.since !== undefined && (!Number.isInteger(req.since) || req.since < 0)) return fail("invalid_args", "since must be an event id like e42");
    const waitMs = Math.max(0, Math.min(req.wait_ms, INBOX_LIMITS.restWaitS * 1000));
    return this.d.withPoll(a.hash, waitMs, async () => {
      const deadline = this.d.clock.now() + waitMs;
      for (;;) {
        const r = await this.readInbox(a.hash, req.since, INBOX_LIMITS.page);
        const remaining = deadline - this.d.clock.now();
        if (r.events.length > 0 || remaining <= 0 || req.signal?.aborted) {
          if (req.signal?.aborted) return fail("cancelled"); // nobody is listening: hand over nothing
          await this.advance(a.hash, r.cursor, r.next);
          return this.d.withFwNotice(a, { ok: true, result: { events: r.events as unknown as JsonObject[], next: eventId(r.next), more: r.more } });
        }
        await this.d.waitInbox(remaining, req.signal);
      }
    });
  }

  async webhookNow(token: string, req: WebhookRequest, setLoggedArgs: (a: ValidatedActivityArgs | undefined) => void): Promise<Outcome> {
    const a = await this.d.agentAuth(token);
    if ("ok" in a) return a;
    const key = K.token(a.hash);
    if (req.action === "get") {
      setLoggedArgs(legacyActivityArgs({ action: "get" }));
      return this.d.ride(a, { ok: true, result: { webhook: a.rec.webhook ? (redactWebhook(a.rec.webhook) as JsonObject) : null } });
    }
    if (req.action === "delete") {
      setLoggedArgs(legacyActivityArgs({ action: "delete" }));
      const had = await this.d.kv.update<TokenRecord, boolean | undefined>(key, (cur) => {
        if (!cur) return { result: undefined };
        const { webhook, ...rest } = cur;
        return { next: { ...rest, wh_rev: (cur.wh_rev ?? 0) + 1 }, result: !!webhook };
      });
      if (had === undefined) return fail("unauthorized");
      await this.dropDeliveries(a.hash);
      return this.d.ride(a, { ok: true, result: { removed: had } });
    }
    const parsed = parseWebhookSpec(req.spec);
    if (!parsed.ok) return fail("invalid_args", parsed.message);
    const loggedSpec: JsonObject = {
      url: parsed.value.url,
      ...(isRecord(req.spec) && typeof req.spec.method === "string" ? { method: parsed.value.method } : {}),
      ...(parsed.value.headers ? { headers: parsed.value.headers } : {}),
      ...(parsed.value.body !== undefined ? { body: parsed.value.body } : {}),
      ...(parsed.value.events ? { events: parsed.value.events } : {}),
    };
    setLoggedArgs(legacyActivityArgs({ action: "set", spec: loggedSpec }));
    // Revision this registration was based on; compared atomically when writing.
    const revision = a.rec.wh_rev ?? 0;
    // Dry run against every event type the webhook will receive, to URLs that pass the guard.
    const types = parsed.value.events ?? DEFAULT_WEBHOOK_EVENTS;
    const rendered: RenderedRequest[] = [];
    for (const type of types) {
      try {
        rendered.push(renderRequest(parsed.value, this.d.deviceId, SAMPLE_EVENTS[type]));
      } catch (e) {
        return fail("invalid_args", `for a ${type} event: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // One deadline over the whole validation; each host resolved once.
    const resolve = this.d.resolveHost;
    const cache = new Map<string, Promise<string[]>>();
    const cached: Resolver | undefined = resolve && ((host, signal) => {
      if (!cache.has(host)) cache.set(host, resolve(host, signal));
      return cache.get(host)!;
    });
    const refused = await this.withDeadline(async (signal): Promise<GuardResult | undefined> => {
      for (const url of new Set(rendered.map((r) => r.url))) {
        const g = await guardWebhookUrl(url, cached, signal);
        if (!g.ok) return g;
      }
      return undefined;
    }).catch((): GuardResult => ({ ok: false, message: "url host did not resolve in time", category: "timeout" }));
    if (refused && !refused.ok) return fail("invalid_args", refused.message);
    // Atomic compare-and-write on the revision: a revoke (record gone), another
    // registration or a delete since `revision` was read makes this one lose.
    const secret = newWebhookSecret();
    const webhook: WebhookRecord = { ...parsed.value, secret, created: this.d.clock.now(), fails: 0 };
    const outcome = await this.d.kv.update<TokenRecord, WebhookWrite>(key, (cur) => {
      if (!cur) return { result: "gone" };
      if ((cur.wh_rev ?? 0) !== revision) return { result: "conflict" };
      return { next: { ...cur, webhook, wh_rev: revision + 1 }, result: "ok" };
    });
    if (outcome === "gone") return fail("unauthorized");
    if (outcome === "conflict") return fail("conflict", "the webhook changed while this registration was being validated; read it and retry");
    await this.dropDeliveries(a.hash);
    return this.d.ride(a, {
      ok: true,
      result: {
        webhook: redactWebhook(webhook) as JsonObject,
        secret,
        secret_note: "Shown once. Verify Molty-Signature: t=<unix ms>,v2=hex(hmac_sha256(secret, t + '\\n' + METHOD + '\\n' + path?query + '\\n' + body)).",
        dry_run: redactRendered(rendered[0]) as unknown as JsonObject,
      },
    });
  }

  async dropDeliveries(hash: string) {
    for (const key of (await this.d.kv.list(`whq:${hash}:`)).keys()) await this.d.kv.delete(key);
  }

  async scheduleAlarm() {
    const scheduler = this.d.scheduler;
    if (!scheduler) return;
    const run = this.alarmChain.then(async () => {
      let next = Infinity;
      if (this.d.webhooksEnabled) {
        for (const d of (await this.d.kv.list<Delivery>("whq:")).values()) next = Math.min(next, d.due);
      }
      next = Math.min(next, await this.d.pairing.nextExpiry());
      next = Math.min(next, (await this.d.audioKeep.nextExpiry()) ?? Infinity);
      if (next !== Infinity) await scheduler.setAlarm(Math.max(next, this.d.clock.now()));
    });
    this.alarmChain = run.catch(() => {});
    await run;
  }

  /** One alarm handles pairing expiry, kept audio and enabled webhook deliveries. */
  async alarm(): Promise<void> {
    await this.d.pairing.purge();
    await this.d.audioKeep.purge();
    if (!this.d.webhooksEnabled) {
      for (const key of (await this.d.kv.list("whq:")).keys()) await this.d.kv.delete(key);
      await this.scheduleAlarm();
      return;
    }
    const now = this.d.clock.now();
    const byToken = new Map<string, Array<[string, Delivery]>>();
    for (const [key, d] of await this.d.kv.list<Delivery>("whq:")) {
      if (d.due > now) continue;
      const list = byToken.get(d.tok) ?? [];
      if (list.length < 10) list.push([key, d]);
      byToken.set(d.tok, list);
    }
    // One agent's deliveries in order (they share a failure counter); agents in parallel.
    await Promise.all([...byToken.values()].map(async (list) => {
      for (const [key, d] of list) await this.deliver(key, d);
    }));
    await this.scheduleAlarm();
  }

  /**
   * One delivery attempt. Webhook acks are separate from the read cursor: a
   * delivered event stays readable by pull/ride-along (the inbox is the source
   * of truth; agents dedupe by id), so an event that exhausts its retries is
   * never lost to the agent.
   */
  private async deliver(key: string, d: Delivery) {
    const tokKey = K.token(d.tok);
    const before = await this.d.kv.get<TokenRecord>(tokKey);
    const stored = await this.d.kv.get<AgentEvent>(K.ev(d.seq));
    if (!before?.webhook || before.webhook.disabled || !stored || !webhookWants(before.webhook.events, stored.type) || (stored.to && stored.to !== d.tok)) return this.d.kv.delete(key);
    const ev = publicEvent(stored);
    const hook = before.webhook;
    let error: DeliveryError | undefined;
    let status: number | null = null;
    const tSend = this.d.clock.now();
    try {
      // One deadline over DNS, signing and the request itself.
      await this.withDeadline(async (signal) => {
        let r;
        try {
          r = renderRequest(hook, this.d.deviceId, ev);
        } catch {
          throw new WebhookFailure("render_failed");
        }
        const guard = await guardWebhookUrl(r.url, this.d.resolveHost, signal);
        if (!guard.ok) throw new WebhookFailure(guard.category);
        const headers = { ...r.headers, "molty-signature": await signatureHeader(hook.secret, r.method, r.url, r.body, this.d.clock.now()) };
        const res = await this.d.fetcher(new Request(r.url, { method: r.method, headers, body: r.method === "GET" ? undefined : r.body, redirect: "manual", signal }));
        try {
          await res.body?.cancel();
        } catch {
          /* ignore */
        }
        status = res.status;
        if (res.status < 200 || res.status > 299) throw new WebhookFailure(`http_${res.status}`);
      });
    } catch (e) {
      error = categorize(e);
    }
    // Delivery stats are written atomically onto the CURRENT record, and only if
    // it still holds this webhook: never resurrect or overwrite a newer config.
    const now = this.d.clock.now();
    // an utterance's delivery is part of its turn's trace (core/trace.ts): status, latency, attempt
    if (ev.type === UTTERANCE_EVENT && typeof ev.data.turn_id === "string") {
      await this.d.activity.record({
        ts: now,
        kind: "trace",
        ev: "webhook",
        job: ev.data.turn_id,
        agent: before.agent_name,
        who: d.tok.slice(0, 16),
        ok: !error,
        data: { status, ms: now - tSend, attempt: d.attempt + 1, after_ms: now - ev.ts, ...(error ? { error } : {}) },
      });
    }
    const w = await this.d.kv.update<TokenRecord, WebhookRecord | undefined>(tokKey, (cur) => {
      if (!cur?.webhook || cur.webhook.secret !== hook.secret) return { result: undefined };
      const next = { ...cur.webhook };
      if (!error) {
        next.fails = 0;
        next.last_ok = now;
        delete next.last_error;
      } else {
        next.fails++;
        next.last_error = error;
        if (next.fails >= WEBHOOK_LIMITS.maxFails) next.disabled = `disabled after ${next.fails} consecutive failed deliveries; register it again to re-enable`;
      }
      return { next: { ...cur, webhook: next }, result: next };
    });
    if (!w || !error) return this.d.kv.delete(key); // removed/replaced meanwhile, or delivered
    this.d.log("webhook delivery failed", { device: this.d.deviceId, url: redactUrl(w.url), error, fails: w.fails });
    if (w.disabled) await this.dropDeliveries(d.tok);
    else if (d.attempt < WEBHOOK_LIMITS.retryMs.length) await this.d.kv.put<Delivery>(key, { ...d, attempt: d.attempt + 1, due: now + WEBHOOK_LIMITS.retryMs[d.attempt] });
    else await this.d.kv.delete(key);
  }

  /** Runs `fn` under one deadline: on expiry its signal aborts and the call fails as `timeout`. */
  private withDeadline<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ctl = new AbortController();
    return new Promise<T>((resolve, reject) => {
      const timer = this.d.clock.setTimeout(() => {
        ctl.abort();
        reject(new WebhookFailure("timeout"));
      }, WEBHOOK_LIMITS.timeoutMs);
      fn(ctl.signal).then(
        (v) => {
          this.d.clock.clearTimeout(timer);
          resolve(v);
        },
        (e: unknown) => {
          this.d.clock.clearTimeout(timer);
          reject(e);
        },
      );
    });
  }
}
