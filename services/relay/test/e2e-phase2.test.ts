import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { handleRest } from "../src/surfaces/rest.js";
import { handleMcp } from "../src/surfaces/mcp.js";
import type { RelayBackend } from "../src/core/api.js";
import { findMisplacedInvite } from "../src/core/protocol.js";
import { b64Decode, b64urlEncode as relayB64urlEncode } from "../src/core/crypto.js";
import { DEVICE, FakeSocket, KEY, LINK, OWNER, makeRoom } from "./helpers.js";
import {
  b64urlDecode,
  b64urlEncode,
  createReplayWindow,
  deriveInviteId,
  formatInvite,
  openRequest,
  responderAccept,
  responderReceipt,
  responderVerifyConfirm,
  scAnswer,
  sealReply,
} from "../../../skills/molty/scripts/lib/seal.mjs";
import {
  ClientError,
  createPrivateClient,
  legacyPair,
  linkFilePath,
  privatePair,
  relayJson,
  resolvePrivateLink,
  resolveTarget,
  savePrivateLink,
  stateFilePath,
  tokenFilePath,
} from "../../../skills/molty/scripts/lib/client.mjs";

interface StoredSlot {
  kid: string;
  root: string;
  name: string;
  device_id: string;
}

class FakePrivateDevice {
  readonly deviceId: string;
  mode: "legacy" | "private" = "legacy";
  inviteBytes: Uint8Array;
  invite: string;
  inviteId: string;
  scBytes: Uint8Array;
  sc: string;
  replay: ReturnType<typeof createReplayWindow>;
  slots = new Map<string, StoredSlot>();
  pendingPair: {
    req: string;
    state: ReturnType<typeof responderAccept>["state"];
    agentName: string;
    confirmed: boolean;
  } | null = null;
  pendingAsk: {
    kid: string;
    rid: string;
    job: string;
    options: string[];
    title: string;
  } | null = null;
  showCount = 0;
  askCount = 0;
  lastShownText = "";
  lastShownMarks: unknown[] = [];
  burnedInvites: string[] = [];
  autoApprovePair = true;
  autoAnswerIndex: number | null = null;
  ws: FakeSocket | null = null;

  constructor(
    private readonly room: ReturnType<typeof makeRoom>["room"],
    private readonly host: ReturnType<typeof makeRoom>["host"],
    deviceId = DEVICE,
  ) {
    this.deviceId = deviceId;
    this.inviteBytes = randomBytes(32);
    this.invite = formatInvite(this.inviteBytes);
    this.inviteId = Buffer.from(deriveInviteId(this.inviteBytes)).toString("hex");
    this.scBytes = randomBytes(16);
    this.sc = b64urlEncode(this.scBytes);
    this.replay = createReplayWindow(this.scBytes);
  }

  rotateInvite() {
    this.inviteBytes = randomBytes(32);
    this.invite = formatInvite(this.inviteBytes);
    this.inviteId = Buffer.from(deriveInviteId(this.inviteBytes)).toString("hex");
    if (this.ws && !this.ws.closed) {
      void this.room.socketMessage(this.ws, JSON.stringify({ t: "invite_id", invite_id: this.inviteId }));
    }
  }

  rollSession() {
    this.scBytes = randomBytes(16);
    this.sc = b64urlEncode(this.scBytes);
    this.replay.roll(this.scBytes);
  }

  async restart() {
    // Close old socket, draw brand-new boot sc, reset replay sets, keep persisted mode + slots.
    if (this.ws && !this.ws.closed) {
      this.ws.close(1000, "restart");
    }
    this.pendingPair = null;
    this.pendingAsk = null;
    this.scBytes = randomBytes(16);
    this.sc = b64urlEncode(this.scBytes);
    this.replay = createReplayWindow(this.scBytes);
    this.inviteBytes = randomBytes(32);
    this.invite = formatInvite(this.inviteBytes);
    this.inviteId = Buffer.from(deriveInviteId(this.inviteBytes)).toString("hex");
    await this.connect();
  }

  async connect(opts: { legacyOnlyNoE2eCap?: boolean } = {}) {
    const ws = this.host.open();
    this.ws = ws;
    this.room.socketOpen(ws);
    const origSend = ws.sendText.bind(ws);
    ws.sendText = (text: string) => {
      origSend(text);
      const frame = JSON.parse(text);
      queueMicrotask(() => {
        void this.onRelayFrame(ws, frame);
      });
    };
    const caps = opts.legacyOnlyNoE2eCap
      ? ["fluid", "show", "ask"]
      : ["fluid", "e2e", "show", "ask", "mood", "act", "progress", "scene"];
    const hello: Record<string, unknown> = {
      t: "hello",
      id: this.deviceId,
      key: KEY,
      fw: "0.2.0",
      caps,
      mode: this.mode,
      invite_id: this.inviteId,
      owner_key: OWNER,
    };
    if (this.mode === "legacy") hello.link_code = LINK;
    await this.room.socketMessage(ws, JSON.stringify(hello));
  }

  async tapApprovePair(approve: boolean) {
    if (!this.pendingPair || !this.pendingPair.confirmed || !this.ws) return;
    const p = this.pendingPair;
    this.pendingPair = null;
    const receipt = responderReceipt(p.state, approve);
    if (approve) {
      this.slots.set(p.state.kidHex, {
        kid: p.state.kidHex,
        root: b64urlEncode(p.state.root),
        name: p.agentName,
        device_id: this.deviceId,
      });
      this.mode = "private";
      this.rotateInvite();
    }
    await this.room.socketMessage(
      this.ws,
      JSON.stringify({
        t: "pair.result",
        req: p.req,
        ok: approve,
        kid: approve ? p.state.kidHex : undefined,
        receipt,
        reason: approve ? undefined : "rejected",
      }),
    );
  }

  async tapAnswer(index: number) {
    if (!this.pendingAsk || !this.ws) return;
    const ask = this.pendingAsk;
    this.pendingAsk = null;
    const slot = this.slots.get(ask.kid);
    if (!slot) return; // revoked silently
    const link = {
      v: 1,
      device_id: this.deviceId,
      kid: slot.kid,
      root: slot.root,
      relay: "http://relay.test",
      name: slot.name,
      paired_at: "2026-12-06T00:00:00Z",
    };
    const { blob } = sealReply(link, this.sc, "final", "answer", ask.rid, {
      index,
      label: ask.options[index],
    });
    await this.room.socketMessage(
      this.ws,
      JSON.stringify({
        t: "evt",
        name: "answer",
        kid: ask.kid,
        job: ask.job,
        sealed: blob,
      }),
    );
  }

  private async onRelayFrame(ws: FakeSocket, frame: Record<string, any>) {
    if (ws !== this.ws || ws.closed) return;
    if (frame.t === "pair.burn") {
      if (typeof frame.invite_id === "string" && frame.invite_id === this.inviteId) {
        this.burnedInvites.push(frame.invite_id);
        this.rotateInvite();
      }
      return;
    }
    if (frame.t === "pair.request") {
      // Legacy pairing
      if (typeof frame.m1 !== "string") {
        if (this.mode === "private") {
          await this.room.socketMessage(ws, JSON.stringify({ t: "pair.result", req: frame.req, ok: false, reason: "private_mode" }));
          return;
        }
        await this.room.socketMessage(ws, JSON.stringify({ t: "pair.result", req: frame.req, ok: true, link_code: "EFGH6789" }));
        return;
      }
      // Private NNpsk0 pairing
      if (frame.invite_id && frame.invite_id !== this.inviteId) {
        await this.room.socketMessage(ws, JSON.stringify({ t: "pair.offer", req: frame.req, ok: false, error: "invite_used" }));
        return;
      }
      try {
        const accepted = responderAccept(this.invite, this.deviceId, frame.m1, this.scBytes);
        this.pendingPair = { req: frame.req, state: accepted.state, agentName: accepted.name, confirmed: false };
        await this.room.socketMessage(ws, JSON.stringify({ t: "pair.offer", req: frame.req, ok: true, m2: accepted.m2 }));
      } catch {
        await this.room.socketMessage(ws, JSON.stringify({ t: "pair.offer", req: frame.req, ok: false, error: "bad_invite" }));
      }
      return;
    }
    if (frame.t === "pair.confirm") {
      if (!this.pendingPair || this.pendingPair.req !== frame.req || this.pendingPair.confirmed) return;
      try {
        responderVerifyConfirm(this.pendingPair.state, frame.confirm);
        this.pendingPair.confirmed = true;
        if (this.autoApprovePair) {
          await this.tapApprovePair(true);
        }
      } catch {
        // Bad confirm is silently ignored; board stays waiting.
      }
      return;
    }
    if (frame.t === "cmd") {
      await this.handleCmd(ws, frame);
    }
  }

  private async handleCmd(ws: FakeSocket, frame: Record<string, any>) {
    const id = frame.id as string;
    const name = frame.name as string;
    const args = (frame.args || {}) as Record<string, any>;

    if (name === "sc.get") {
      const slot = this.slots.get(args.kid);
      if (!slot) {
        await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: false, error: "unknown_key" }));
        return;
      }
      const link = {
        v: 1,
        device_id: this.deviceId,
        kid: slot.kid,
        root: slot.root,
        relay: "http://relay.test",
        name: slot.name,
        paired_at: "2026-12-06T00:00:00Z",
      };
      const ans = scAnswer(link, args.q, this.scBytes);
      await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: true, result: ans }));
      return;
    }

    const sealedBlob = typeof frame.sealed === "string" ? frame.sealed : typeof args.sealed === "string" ? args.sealed : undefined;
    if (typeof sealedBlob === "string") {
      const raw = b64urlDecode(sealedBlob);
      const kid = Buffer.from(raw.subarray(2, 10)).toString("hex");
      const slot = this.slots.get(kid);
      if (!slot) {
        await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: false, error: "unknown_key" }));
        return;
      }
      const link = {
        v: 1,
        device_id: this.deviceId,
        kid: slot.kid,
        root: slot.root,
        relay: "http://relay.test",
        name: slot.name,
        paired_at: "2026-12-06T00:00:00Z",
      };
      let opened;
      try {
        opened = openRequest(link, name, sealedBlob);
      } catch {
        await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: false, error: "bad_seal" }));
        return;
      }
      try {
        this.replay.checkAndReserve(opened.sc, opened.rid);
      } catch (err: any) {
        const code = err?.code || "bad_seal";
        if (code === "replay") {
          const { blob } = sealReply(link, this.sc, "result", name, opened.rid, { ok: false, error: "replay" });
          await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: true, sealed: blob }));
          return;
        }
        await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: false, error: code }));
        return;
      }
      if (name === "show") {
        this.showCount++;
        this.lastShownText = String(opened.args.text || "");
        this.lastShownMarks = Array.isArray(opened.args.marks) ? opened.args.marks : [];
        const { blob } = sealReply(link, this.sc, "result", "show", opened.rid, { ok: true });
        await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: true, sealed: blob }));
        return;
      }
      if (name === "ask") {
        // Real firmware receives a relay-assigned job from POST /v1/devices/:id/ask. Never manufacture one here.
        if (typeof frame.job !== "string" || frame.job.length === 0) {
          const { blob } = sealReply(link, this.sc, "result", "ask", opened.rid, { ok: false, error: "invalid_args" });
          await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: true, sealed: blob }));
          return;
        }
        this.askCount++;
        const opts = (opened.args.options as any[]).map((o) => (typeof o === "string" ? o : o.label));
        const job = frame.job;
        this.pendingAsk = {
          kid,
          rid: opened.rid,
          job,
          options: opts,
          title: String(opened.args.title || ""),
        };
        const { blob } = sealReply(link, this.sc, "ack", "ask", opened.rid, { ok: true });
        await this.room.socketMessage(
          ws,
          JSON.stringify({ t: "res", id, ok: true, pending: true, sealed: blob }),
        );
        if (this.autoAnswerIndex !== null) {
          const idx = this.autoAnswerIndex;
          queueMicrotask(() => {
            void this.tapAnswer(idx);
          });
        }
        return;
      }
      await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: false, error: "private_mode" }));
      return;
    }

    // Unsealed command
    if (this.mode === "private") {
      if (name === "status") {
        await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: true, result: { fw: "0.2.0", mode: "private" } }));
        return;
      }
      await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: false, error: "private_mode" }));
      return;
    }
    // Legacy unsealed show/ask
    if (name === "show") {
      this.showCount++;
      this.lastShownText = String(args.text || "");
      await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: true, result: {} }));
      return;
    }
    await this.room.socketMessage(ws, JSON.stringify({ t: "res", id, ok: true, result: {} }));
  }
}

function makeBackend(room: ReturnType<typeof makeRoom>["room"]): RelayBackend {
  return {
    device: () => room,
  };
}

function makeRestFetch(backend: RelayBackend, tamper?: (req: Request, next: (r: Request) => Promise<Response>) => Promise<Response>) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const run = (r: Request) => handleRest(r, backend);
    return tamper ? tamper(req, run) : run(req);
  };
}

describe("Phase 2 E2E acceptance (local relay + fake device + tampering)", () => {
  it("two agents + tampering relay across session roll and board restart: one authenticated answer, one action, zero canary leak", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "molty-e2e-p2-"));
    try {
      const envA = { MOLTY_CONFIG_DIR: join(tmp, "agent-a") };
      const envB = { MOLTY_CONFIG_DIR: join(tmp, "agent-b") };
      const { room, kv, host } = makeRoom({ e2eMode: "optional" });
      const backend = makeBackend(room);
      const dev = new FakePrivateDevice(room, host, DEVICE);
      await dev.connect();

      // --- 1. Tampering during pairing: bad m1, bad m2, bad confirm, forged receipt ---
      const tamperState = {
        corruptM1: false,
        corruptM2: false,
        corruptConfirm: false,
        corruptReceipt: false,
        dropShowReplyAndLieStale: false,
        duplicateAckAndUnsealedCancel: false,
        crossDeliverToB: false,
      };

      let capturedShowBlob = "";
      let capturedAskBlob = "";
      const relayFetch = makeRestFetch(backend, async (req, next) => {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/v1/pair") {
          const body = (await req.clone().json()) as Record<string, any>;
          if (tamperState.corruptM1 && typeof body.m1 === "string") {
            const raw = b64urlDecode(body.m1);
            raw[raw.length - 1] ^= 0xff;
            body.m1 = b64urlEncode(raw);
            req = new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(body) });
          }
          if (tamperState.corruptConfirm && typeof body.confirm === "string") {
            const raw = b64urlDecode(body.confirm);
            raw[raw.length - 1] ^= 0xff;
            body.confirm = b64urlEncode(raw);
            req = new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(body) });
          }
          const res = await next(req);
          const json = (await res.clone().json()) as Record<string, any>;
          if (tamperState.corruptM2 && typeof json.m2 === "string") {
            const raw = b64urlDecode(json.m2);
            raw[raw.length - 1] ^= 0xff;
            json.m2 = b64urlEncode(raw);
            return new Response(JSON.stringify(json), { status: res.status, headers: res.headers });
          }
          if (tamperState.corruptReceipt && typeof json.receipt === "string") {
            const raw = b64urlDecode(json.receipt);
            raw[raw.length - 1] ^= 0xff;
            json.receipt = b64urlEncode(raw);
            return new Response(JSON.stringify(json), { status: res.status, headers: res.headers });
          }
          return res;
        }
        if (req.method === "POST" && url.pathname === `/v1/devices/${DEVICE}/cmd`) {
          const body = (await req.clone().json()) as Record<string, any>;
          if (body.name === "show" && typeof body.args?.sealed === "string") {
            capturedShowBlob = body.args.sealed;
            if (tamperState.dropShowReplyAndLieStale) {
              // Forward to board so board executes show ONCE, then drop reply and lie stale_session!
              await next(req);
              return new Response(JSON.stringify({ ok: false, error: "stale_session" }), {
                status: 409,
                headers: { "content-type": "application/json" },
              });
            }
          }
        }
        if (req.method === "POST" && url.pathname === `/v1/devices/${DEVICE}/ask`) {
          const body = (await req.clone().json()) as Record<string, any>;
          if (typeof body.sealed === "string") {
            capturedAskBlob = body.sealed;
          }
        }
        return next(req);
      });

      // 1a. Corrupt m1 -> refused, no slot saved
      tamperState.corruptM1 = true;
      await expect(
        privatePair({ invite: dev.invite, deviceId: DEVICE, name: "agent-a", relay: "http://relay.test", env: envA, fetchImpl: relayFetch, pollDelayMs: 5 }),
      ).rejects.toThrow();
      expect(dev.slots.size).toBe(0);
      tamperState.corruptM1 = false;

      // 1b. Corrupt m2 -> agent refuses (bad_invite); single-use invite is now spent!
      tamperState.corruptM2 = true;
      await expect(
        privatePair({ invite: dev.invite, deviceId: DEVICE, name: "agent-a", relay: "http://relay.test", env: envA, fetchImpl: relayFetch, pollDelayMs: 5 }),
      ).rejects.toThrow();
      expect(dev.slots.size).toBe(0);
      tamperState.corruptM2 = false;
      // Reusing the burned invite must return invite_used:
      await expect(
        privatePair({ invite: dev.invite, deviceId: DEVICE, name: "agent-a", relay: "http://relay.test", env: envA, fetchImpl: relayFetch, pollDelayMs: 5 }),
      ).rejects.toMatchObject({ code: "invite_used" });
      // Abandoned m2 times out on the board and releases the pairing slot:
      if (dev.pendingPair && dev.ws) {
        const reqId = dev.pendingPair.req;
        dev.pendingPair = null;
        await room.socketMessage(dev.ws, JSON.stringify({ t: "pair.result", req: reqId, ok: false, reason: "timeout" }));
      }
      dev.rotateInvite();
      await new Promise((r) => setTimeout(r, 5));

      // 1c. Corrupt receipt -> agent refuses (not_confirmed), link file NOT written
      tamperState.corruptReceipt = true;
      await expect(
        privatePair({ invite: dev.invite, deviceId: DEVICE, name: "agent-a", relay: "http://relay.test", env: envA, fetchImpl: relayFetch, pollDelayMs: 5 }),
      ).rejects.toMatchObject({ code: "not_confirmed" });
      expect(resolvePrivateLink({ deviceId: DEVICE, env: envA })).toBeNull();
      tamperState.corruptReceipt = false;
      // Clear that test slot and rotate invite so A and B start fresh
      dev.slots.clear();
      dev.rotateInvite();
      await new Promise((r) => setTimeout(r, 5));

      // --- 2. Honest pairing of Agent A and Agent B ---
      const pairA = await privatePair({
        invite: dev.invite,
        deviceId: DEVICE,
        name: "agent-a",
        relay: "http://relay.test",
        env: envA,
        fetchImpl: relayFetch,
        pollDelayMs: 5,
      });
      expect(pairA.ok).toBe(true);
      expect(pairA.private).toBe(true);
      expect(dev.mode).toBe("private");
      const savedA = resolvePrivateLink({ deviceId: DEVICE, env: envA });
      expect(savedA).not.toBeNull();
      expect(savedA!.link.kid).toBe(pairA.kid);

      // Pair Agent B with the freshly rotated invite
      const pairB = await privatePair({
        invite: dev.invite,
        deviceId: DEVICE,
        name: "agent-b",
        relay: "http://relay.test",
        env: envB,
        fetchImpl: relayFetch,
        pollDelayMs: 5,
      });
      expect(pairB.kid).not.toBe(pairA.kid);

      const clientA = createPrivateClient({ link: pairA.link, token: pairA.token, env: envA, fetchImpl: relayFetch, pollDelayMs: 5, eventsWaitS: 1 });
      const clientB = createPrivateClient({ link: pairB.link, token: pairB.token, env: envB, fetchImpl: relayFetch, pollDelayMs: 5, eventsWaitS: 1 });

      // --- 3. Canary test: sealed show + sealed ask, zero canary in KV, activity log, or B's inbox ---
      const canary = "CANARY-" + randomBytes(12).toString("hex");
      const showRes = await clientA.show(`[happy] secret ${canary}`, { wpm: 300 });
      expect(showRes.ok).toBe(true);
      expect(dev.showCount).toBe(1);
      expect(dev.lastShownText).toContain(canary);

      dev.autoAnswerIndex = 0;
      const askRes1 = await clientA.ask({
        title: `Pick ${canary.slice(0, 12)}`,
        options: ["ship", "hold"],
        timeoutMs: 10_000,
      });
      expect(askRes1.ok).toBe(true);
      expect(askRes1.index).toBe(0);
      expect(askRes1.label).toBe("ship");
      expect(dev.askCount).toBe(1);

      // Verify Agent B saw ZERO events from Agent A's ask
      const evB = await relayFetch(`http://relay.test/v1/devices/${DEVICE}/events?wait_s=0`, {
        headers: { authorization: `Bearer ${pairB.token}` },
      });
      const evBJson = (await evB.json()) as { events: unknown[] };
      expect(evBJson.events).toHaveLength(0);

      // Dump EVERY key/value in DO KV storage -> zero canary, zero root, zero invite!
      const kvDump = JSON.stringify(Object.fromEntries(kv.data.entries()));
      expect(kvDump).not.toContain(canary);
      expect(kvDump).not.toContain(pairA.link.root);
      expect(kvDump).not.toContain(pairB.link.root);
      expect(kvDump).not.toContain("mi1.");

      // --- 4. Drop show reply + relay lies stale_session -> agent NEVER reseals, board action count stays 1 more ---
      const beforeDropCount = dev.showCount;
      tamperState.dropShowReplyAndLieStale = true;
      await expect(clientA.show("once-only mutation")).rejects.toMatchObject({ code: "outcome_unknown" });
      expect(dev.showCount).toBe(beforeDropCount + 1); // Executed once, NEVER resealed/re-executed!
      tamperState.dropShowReplyAndLieStale = false;

      // --- 5. Session roll (sc1 -> sc2): replay of previous sc1 blob caught across roll ---
      dev.rollSession();
      const replayRes = await relayFetch(`http://relay.test/v1/devices/${DEVICE}/cmd`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${pairA.token}` },
        body: JSON.stringify({ name: "show", args: { sealed: capturedShowBlob } }),
      });
      const replayJson = (await replayRes.json()) as any;
      expect(replayJson.ok).toBe(true);
      expect(dev.showCount).toBe(beforeDropCount + 1); // Still unchanged! Replay did NOT execute!
      expect(typeof replayJson.result?.sealed).toBe("string");

      // Fresh sc.get after roll -> new ask succeeds with one authenticated answer
      await clientA.fetchSc();
      dev.autoAnswerIndex = 1;
      const askRes2 = await clientA.ask({ title: "After roll?", options: ["alpha", "beta"], timeoutMs: 10_000 });
      expect(askRes2.index).toBe(1);
      expect(askRes2.label).toBe("beta");
      expect(dev.askCount).toBe(2);

      // --- 6. Board restart: pre-restart blob gets stale_session; fresh sc.get + ask works ---
      await dev.restart();
      const staleAfterBoot = await relayFetch(`http://relay.test/v1/devices/${DEVICE}/cmd`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${pairA.token}` },
        body: JSON.stringify({ name: "ask", args: { sealed: capturedAskBlob } }),
      });
      const staleJson = (await staleAfterBoot.json()) as any;
      expect(staleJson.ok).toBe(false);
      expect(staleJson.error).toBe("stale_session");
      expect(dev.askCount).toBe(2); // Pre-restart ask did NOT run!

      // Refresh sc after restart and ask again
      clientA.invalidateSc();
      dev.autoAnswerIndex = 0;
      const askRes3 = await clientA.ask({ title: "After reboot?", options: ["ok", "nope"], timeoutMs: 10_000 });
      expect(askRes3.index).toBe(0);
      expect(askRes3.label).toBe("ok");
      expect(dev.askCount).toBe(3);

      // Agent B also works independently after restart and receives only its own answer
      clientB.invalidateSc();
      dev.autoAnswerIndex = 1;
      const askResB = await clientB.ask({ title: "B question", options: ["one", "two"], timeoutMs: 10_000 });
      expect(askResB.index).toBe(1);
      expect(askResB.label).toBe("two");
      expect(dev.askCount).toBe(4);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("tampered ask routing: ignores unsealed cancelled, duplicate acks, and foreign rid answer until authentic final arrives", async () => {
    const { room, host } = makeRoom({ e2eMode: "optional", timings: { talkBudgetMs: 30 } });
    const backend = makeBackend(room);
    const dev = new FakePrivateDevice(room, host, DEVICE);
    await dev.connect();
    const baseFetch = makeRestFetch(backend);

    const pairA = await privatePair({
      invite: dev.invite,
      deviceId: DEVICE,
      name: "agent-a",
      relay: "http://relay.test",
      save: false,
      fetchImpl: baseFetch,
      pollDelayMs: 5,
    });

    // Build a tampering fetch that injects:
    // 1. unsealed cancelled job completion on GET /v1/jobs/<job>
    // 2. unsealed cancelled event + duplicate ack + sealed answer bound to a DIFFERENT rid on GET /events
    // before delivering the authentic sealed answer!
    let injected = false;
    let firstAckBlob = "";
    const tamperFetch = makeRestFetch(backend, async (req, next) => {
      const url = new URL(req.url);
      const res = await next(req);
      if (req.method === "POST" && url.pathname === `/v1/devices/${DEVICE}/ask`) {
        const j = (await res.clone().json()) as any;
        if (typeof j.result?.ack === "string") firstAckBlob = j.result.ack;
      }
      if (req.method === "GET" && url.pathname.startsWith("/v1/jobs/")) {
        const j = (await res.clone().json()) as any;
        // Tamper the job result to an unsealed cancelled completion so client must keep waiting on events_since!
        return new Response(
          JSON.stringify({
            job: j.job,
            status: "done",
            result: { ack: firstAckBlob, reason: "cancelled" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (req.method === "GET" && url.pathname === `/v1/devices/${DEVICE}/events`) {
        const j = (await res.clone().json()) as any;
        if (!injected) {
          injected = true;
          const foreignRid = b64urlEncode(randomBytes(16));
          const { blob: wrongRidAnswer } = sealReply(pairA.link, dev.sc, "final", "answer", foreignRid, {
            index: 1,
            label: "reject",
          });
          // Schedule authentic tap AFTER the tampered batch is returned!
          setTimeout(() => {
            void dev.tapAnswer(0);
          }, 15);
          return new Response(
            JSON.stringify({
              ok: true,
              next: j.next || "",
              events: [
                { id: "fake-1", type: "answer", data: { reason: "cancelled" } },
                { id: "fake-2", type: "ask", data: { sealed: firstAckBlob } },
                { id: "fake-3", type: "answer", data: { sealed: wrongRidAnswer } },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return res;
    });

    const clientA = createPrivateClient({
      link: pairA.link,
      token: pairA.token,
      persistState: false,
      fetchImpl: tamperFetch,
      pollDelayMs: 5,
      eventsWaitS: 1,
    });
    dev.autoAnswerIndex = null; // manual tap scheduled above
    const ans = await clientA.ask({ title: "Approve?", options: ["approve", "reject"], timeoutMs: 10_000 });
    expect(ans.index).toBe(0);
    expect(ans.label).toBe("approve");
  });

  it("E2E modes (off, optional, required) and legacy compatibility", async () => {
    // E2E=off: legacy pairing & legacy show work
    {
      const { room, host } = makeRoom({ e2eMode: "off" });
      const dev = new FakePrivateDevice(room, host, DEVICE);
      await dev.connect();
      const f = makeRestFetch(makeBackend(room));
      const warns: string[] = [];
      const p = await legacyPair({ code: LINK, deviceId: DEVICE, name: "legacy-1", relay: "http://relay.test", fetchImpl: f, warn: (m) => warns.push(m), pollDelayMs: 5 });
      expect(p.ok).toBe(true);
      expect(warns).toContain("this Molty is not private");
      const show = await f(`http://relay.test/v1/devices/${DEVICE}/cmd`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${p.agent_token}` },
        body: JSON.stringify({ name: "show", args: { text: "legacy hi" } }),
      });
      expect(show.status).toBe(200);
      expect(dev.lastShownText).toBe("legacy hi");
    }

    // E2E=optional: legacy works before private pairing; once board goes private, legacy pairing & unsealed show are refused
    {
      const { room, host } = makeRoom({ e2eMode: "optional" });
      const dev = new FakePrivateDevice(room, host, DEVICE);
      await dev.connect();
      const f = makeRestFetch(makeBackend(room));
      const leg = await legacyPair({ code: LINK, deviceId: DEVICE, name: "old-agent", relay: "http://relay.test", fetchImpl: f, warn: () => {}, pollDelayMs: 5 });
      expect(leg.ok).toBe(true);

      // Now pair privately -> board turns private!
      const priv = await privatePair({ invite: dev.invite, deviceId: DEVICE, name: "priv-agent", relay: "http://relay.test", save: false, fetchImpl: f, pollDelayMs: 5 });
      expect(priv.ok).toBe(true);
      // Re-hello in private mode (as board reports mode="private")
      await dev.restart();

      // Legacy agent's unsealed show is now refused private_mode
      const blocked = await f(`http://relay.test/v1/devices/${DEVICE}/cmd`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${leg.agent_token}` },
        body: JSON.stringify({ name: "show", args: { text: "blocked" } }),
      });
      const blockedJson = (await blocked.json()) as any;
      expect(blockedJson.ok).toBe(false);
      expect(blockedJson.error).toBe("private_mode");
    }

    // E2E=required: legacy pairing refused e2e_required; old firmware without e2e cap refused firmware_too_old
    {
      const { room, host } = makeRoom({ e2eMode: "required" });
      const dev = new FakePrivateDevice(room, host, DEVICE);
      await dev.connect();
      const f = makeRestFetch(makeBackend(room));
      await expect(
        legacyPair({ code: LINK, deviceId: DEVICE, name: "old", relay: "http://relay.test", fetchImpl: f, warn: () => {}, pollDelayMs: 5 }),
      ).rejects.toMatchObject({ code: "e2e_required" });

      // Old firmware (no "e2e" cap) -> firmware_too_old
      const r2 = makeRoom({ e2eMode: "required" });
      const oldDev = new FakePrivateDevice(r2.room, r2.host, DEVICE);
      await oldDev.connect({ legacyOnlyNoE2eCap: true });
      const f2 = makeRestFetch(makeBackend(r2.room));
      await expect(
        legacyPair({ code: LINK, deviceId: DEVICE, name: "old", relay: "http://relay.test", fetchImpl: f2, warn: () => {}, pollDelayMs: 5 }),
      ).rejects.toMatchObject({ code: "firmware_too_old" });
    }
  });

  it("misplaced mi1. invite in REST and MCP is refused, absent from storage/logs, and sends pair.burn", async () => {
    const { room, kv, host } = makeRoom({ e2eMode: "optional" });
    const backend = makeBackend(room);
    const dev = new FakePrivateDevice(room, host, DEVICE);
    await dev.connect();
    const f = makeRestFetch(backend);

    const leakedInvite = dev.invite;
    const leakedInviteId = dev.inviteId;

    // 1. REST POST /v1/pair with mi1. placed in link_code
    const resRest = await f("http://relay.test/v1/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id: DEVICE, link_code: leakedInvite, agent_name: "oops" }),
    });
    expect(resRest.status).toBe(403);
    const restJson = (await resRest.json()) as any;
    expect(restJson.error).toBe("bad_invite");
    // Allow microtask for pair.burn to reach fake device
    await new Promise((r) => setTimeout(r, 10));
    expect(dev.burnedInvites).toContain(leakedInviteId);
    expect(dev.inviteId).not.toBe(leakedInviteId);

    // 2. MCP tools/call with mi1. in arguments
    const leg = await legacyPair({ code: LINK, deviceId: DEVICE, name: "mcp-agent", relay: "http://relay.test", fetchImpl: f, warn: () => {}, pollDelayMs: 5 });
    const secondInvite = dev.invite;
    const secondInviteId = dev.inviteId;
    const mcpReq = new Request(`http://relay.test/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${leg.agent_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "molty_show", arguments: { text: `oops ${secondInvite}` } },
      }),
    });
    const mcpRes = await handleMcp(mcpReq, backend);
    const mcpJson = (await mcpRes.json()) as any;
    expect(mcpJson.result?.isError || mcpJson.error).toBeTruthy();
    await new Promise((r) => setTimeout(r, 10));
    expect(dev.burnedInvites).toContain(secondInviteId);

    // 3. REST PUT /v1/notes (value & key), GET /v1/notes?key=, PUT /v1/webhook, POST /phrases, POST /update
    const surfaces: Array<{ name: string; req: () => Promise<Response> }> = [
      {
        name: "PUT /v1/notes (value)",
        req: () =>
          f("http://relay.test/v1/notes", {
            method: "PUT",
            headers: { "content-type": "application/json", authorization: `Bearer ${leg.agent_token}` },
            body: JSON.stringify({ key: "secret", value: { leaked: dev.invite } }),
          }),
      },
      {
        name: "PUT /v1/notes (key)",
        req: () =>
          f("http://relay.test/v1/notes", {
            method: "PUT",
            headers: { "content-type": "application/json", authorization: `Bearer ${leg.agent_token}` },
            body: JSON.stringify({ key: dev.invite, value: "ok" }),
          }),
      },
      {
        name: "GET /v1/notes?key=",
        req: () =>
          f(`http://relay.test/v1/notes?key=${encodeURIComponent(dev.invite)}`, {
            method: "GET",
            headers: { authorization: `Bearer ${leg.agent_token}` },
          }),
      },
      {
        name: "PUT /v1/webhook",
        req: () =>
          f("http://relay.test/v1/webhook", {
            method: "PUT",
            headers: { "content-type": "application/json", authorization: `Bearer ${leg.agent_token}` },
            body: JSON.stringify({ url: `https://example.com/${dev.invite}` }),
          }),
      },
      {
        name: "POST /phrases",
        req: () =>
          f(`http://relay.test/v1/devices/${DEVICE}/phrases`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${leg.agent_token}` },
            body: JSON.stringify({ phrases: [{ id: "p1", text: dev.invite }] }),
          }),
      },
      {
        name: "POST /update",
        req: () =>
          f(`http://relay.test/v1/devices/${DEVICE}/update`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${leg.agent_token}` },
            body: JSON.stringify({ note: dev.invite }),
          }),
      },
    ];
    const leakedList = [leakedInvite, secondInvite];
    for (const s of surfaces) {
      const inv = dev.invite;
      const invId = dev.inviteId;
      leakedList.push(inv);
      const r = await s.req();
      expect(r.status, s.name).toBe(403);
      const rj = (await r.json()) as any;
      expect(rj.error, s.name).toBe("bad_invite");
      await new Promise((res) => setTimeout(res, 10));
      expect(dev.burnedInvites, s.name).toContain(invId);
    }

    // Verify persistence: GET /v1/notes is empty AND no invite secret appears anywhere in KV storage!
    const notesListRes = await f("http://relay.test/v1/notes", {
      method: "GET",
      headers: { authorization: `Bearer ${leg.agent_token}` },
    });
    const notesList = (await notesListRes.json()) as any;
    expect(notesList.result?.notes ?? []).toHaveLength(0);

    const kvDump = JSON.stringify(Object.fromEntries(kv.data.entries()));
    for (const inv of leakedList) {
      expect(kvDump).not.toContain(inv);
    }
    expect(kvDump).not.toContain("mi1.");

    // P2: Invite matcher uses base64url boundaries and canonical 32-byte base64url encoding.
    // Exhaustive check across all 64 base64url chars in position 42:
    const B64URL_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const prefix42 = "A".repeat(42);
    for (const ch of B64URL_ALPHA) {
      const payload = prefix42 + ch;
      const decoded = b64Decode(payload);
      const isCanonical = decoded !== undefined && decoded.byteLength === 32 && relayB64urlEncode(decoded) === payload;
      const hit = findMisplacedInvite(`mi1.${payload}`);
      expect(Boolean(hit), `char ${ch}`).toBe(isCanonical);
    }

    // Ordinary application identifiers sharing the mi1. prefix MUST pass PUT /v1/notes without burning:
    const valid43 = dev.invite.slice(4);
    const nonCanonical43 = `${"A".repeat(42)}B`; // low 2 bits nonzero -> not a canonical 32-byte secret
    const benignNotes: Array<[string, string]> = [
      ["hyphen_ext", `mi1.${valid43}-release-2026`],
      ["underscore_ext", `mi1.${valid43}_suffix`],
      ["longer_token", `mi1.${valid43}extra`],
      ["prefixed_hyphen", `app-mi1.${valid43}`],
      ["prefixed_word", `xmi1.${valid43}`],
      ["non_canonical", `mi1.${nonCanonical43}`],
    ];
    const burnsBeforeBenign = dev.burnedInvites.length;
    for (const [k, v] of benignNotes) {
      const putRes = await f("http://relay.test/v1/notes", {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: `Bearer ${leg.agent_token}` },
        body: JSON.stringify({ key: k, value: v }),
      });
      expect(putRes.status, k).toBe(200);
    }
    expect(dev.burnedInvites.length).toBe(burnsBeforeBenign);

    // Real invite text in prose (trailing period) and after a benign non-canonical token MUST still be rejected & burned:
    const realInv = dev.invite;
    const realInvId = dev.inviteId;
    const mixedRes = await f("http://relay.test/v1/notes", {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${leg.agent_token}` },
      body: JSON.stringify({ key: "mixed", value: `ref=mi1.${nonCanonical43}-ok secret=${realInv}.` }),
    });
    expect(mixedRes.status).toBe(403);
    await new Promise((r) => setTimeout(r, 10));
    expect(dev.burnedInvites).toContain(realInvId);
  });

  it("Node private ask with wait=false never reports completion without a verified terminal sealed reply", async () => {
    const { room, host } = makeRoom({ e2eMode: "optional", timings: { talkBudgetMs: 30 } });
    const backend = makeBackend(room);
    const dev = new FakePrivateDevice(room, host, DEVICE);
    await dev.connect();
    const baseFetch = makeRestFetch(backend);

    const pairA = await privatePair({
      invite: dev.invite,
      deviceId: DEVICE,
      name: "agent-nowait",
      relay: "http://relay.test",
      save: false,
      fetchImpl: baseFetch,
      pollDelayMs: 5,
    });

    // 1. Normal async pending job: wait=false returns pending: true (never false), with verified ack.
    dev.autoAnswerIndex = null;
    const clientNormal = createPrivateClient({
      link: pairA.link,
      token: pairA.token,
      persistState: false,
      fetchImpl: baseFetch,
      pollDelayMs: 5,
    });
    const pendingRes = await clientNormal.ask({
      title: "Async?",
      options: ["yes", "no"],
      timeoutMs: 10_000,
      wait: false,
    });
    expect(pendingRes.ok).toBe(true);
    expect(pendingRes.private).toBe(true);
    expect(pendingRes.pending).toBe(true);
    expect(pendingRes.acked).toBe(true);
    expect(typeof pendingRes.job).toBe("string");
    expect(pendingRes.job.length).toBeGreaterThan(0);
    await dev.tapAnswer(0);

    // 2. Relay claims completion (status: "done"/"completed"/"failed"/"cancelled") or omits job
    //    with ONLY a verified ack (no terminal sealed reply) -> MUST throw outcome_unknown!
    for (const mode of ["done", "completed", "failed", "cancelled", "no_job"] as const) {
      const tamperFetch = makeRestFetch(backend, async (req, next) => {
        const res = await next(req);
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === `/v1/devices/${DEVICE}/ask`) {
          const j = (await res.clone().json()) as any;
          const result = { ...(j.result || {}) };
          if (mode === "no_job") {
            delete result.job;
            result.status = "pending";
          } else {
            result.status = mode;
          }
          return new Response(JSON.stringify({ ok: true, result }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return res;
      });
      const cTamper = createPrivateClient({
        link: pairA.link,
        token: pairA.token,
        persistState: false,
        fetchImpl: tamperFetch,
        pollDelayMs: 5,
      });
      await expect(
        cTamper.ask({ title: `Mode ${mode}`, options: ["a", "b"], timeoutMs: 10_000, wait: false }),
      ).rejects.toMatchObject({ code: "outcome_unknown" });
      await dev.tapAnswer(0);
    }

    // 3. If the POST response DOES include a verified terminal sealed reply, wait=false returns it.
    dev.autoAnswerIndex = 1;
    const fastRes = await clientNormal.ask({
      title: "Fast?",
      options: ["fast-yes", "fast-no"],
      timeoutMs: 10_000,
      wait: false,
    });
    expect(fastRes.ok).toBe(true);
    expect(fastRes.index).toBe(1);
    expect(fastRes.label).toBe("fast-no");
  });

  it("molty.mjs CLI end-to-end over a local HTTP relay: pair, show, and ask", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "molty-cli-p2-"));
    const { room, host } = makeRoom({ e2eMode: "optional", timings: { talkBudgetMs: 30 } });
    const backend = makeBackend(room);
    const dev = new FakePrivateDevice(room, host, DEVICE);
    await dev.connect();

    let holdJobUntilDrained = false;
    let releaseJobResolve: (() => void) | null = null;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const url = `http://127.0.0.1:${port}${req.url || "/"}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
      }
      const webReq = new Request(url, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      });
      if (holdJobUntilDrained && req.method === "GET" && (req.url || "").startsWith("/v1/jobs/")) {
        // Wait until the second process has drained the token-wide inbox, then return a job
        // without the sealed answer so Process A MUST recover it via events_since!
        await new Promise<void>((r) => {
          releaseJobResolve = r;
        });
        const jobRes = await handleRest(webReq, backend);
        const j = (await jobRes.json()) as any;
        const stripped = { job: j.job, status: "done", result: {} };
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(stripped));
        return;
      }
      const webRes = await handleRest(webReq, backend);
      res.statusCode = webRes.status;
      webRes.headers.forEach((v, k) => res.setHeader(k, v));
      res.end(Buffer.from(await webRes.arrayBuffer()));
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const relayUrl = `http://127.0.0.1:${port}`;
    const moltyScript = resolve(import.meta.dirname, "../../../skills/molty/scripts/molty.mjs");
    const env = { ...process.env, MOLTY_CONFIG_DIR: tmp };

    try {
      const pairOut = JSON.parse(
        (await execFileAsync(process.execPath, [
          moltyScript, "pair",
          "--relay", relayUrl,
          "--device", DEVICE,
          "--invite", dev.invite,
          "--name", "cli-agent",
        ], { env, encoding: "utf8" })).stdout,
      );
      expect(pairOut.ok).toBe(true);
      expect(pairOut.private).toBe(true);
      expect(pairOut.saved).toBe(true);

      const showOut = JSON.parse(
        (await execFileAsync(process.execPath, [
          moltyScript, "show", "hello from molty.mjs", "--wpm", "300", "--device", DEVICE,
        ], { env, encoding: "utf8" })).stdout,
      );
      expect(showOut.ok).toBe(true);
      expect(showOut.private).toBe(true);
      expect(dev.lastShownText).toBe("hello from molty.mjs");

      dev.autoAnswerIndex = 1;
      const askOut = JSON.parse(
        (await execFileAsync(process.execPath, [
          moltyScript, "ask",
          "--device", DEVICE,
          "--title", "Deploy?",
          "--option", "ship",
          "--option", "wait",
          "--timeout-ms", "10000",
        ], { env, encoding: "utf8" })).stdout,
      );
      expect(askOut.ok).toBe(true);
      expect(askOut.index).toBe(1);
      expect(askOut.label).toBe("wait");

      // Finding 2 (Node): molty.mjs say converts locally to sealed show with marks, zero plaintext speech.
      const sayOut = JSON.parse(
        (await execFileAsync(process.execPath, [
          moltyScript, "say", "[happy] private spoken words [nod]", "--device", DEVICE,
        ], { env, encoding: "utf8" })).stdout,
      );
      expect(sayOut.ok).toBe(true);
      expect(sayOut.private).toBe(true);
      expect(dev.lastShownText).toBe("private spoken words");
      expect(dev.lastShownMarks).toEqual([[0, "happy"], [3, "nod"]]);

      // Finding 6 + Acceptance gap: real second CLI process drains events & advances the token-wide
      // inbox cursor BEFORE Process A's job poll completes (and job result carries no sealed answer),
      // so Process A MUST recover the authentic answer via the pre-submission events_since cursor!
      dev.autoAnswerIndex = null;
      holdJobUntilDrained = true;
      releaseJobResolve = null;
      const askProc = execFileAsync(process.execPath, [
        moltyScript, "ask",
        "--device", DEVICE,
        "--title", "Concurrent?",
        "--option", "yes",
        "--option", "no",
        "--timeout-ms", "5000",
      ], { env, encoding: "utf8", timeout: 4000 });

      // Wait until POST /ask has returned 202 pending and Process A is polling GET /v1/jobs/*:
      for (let i = 0; i < 200 && !releaseJobResolve; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(releaseJobResolve).not.toBeNull();
      expect(dev.pendingAsk).not.toBeNull();

      // Now human taps answer 0 -> sealed answer lands in room inbox:
      await dev.tapAnswer(0);

      // Real second CLI process (molty.mjs show) runs concurrently using the same saved private link & token:
      const proc2Out = JSON.parse(
        (await execFileAsync(process.execPath, [
          moltyScript, "show", "second process command", "--device", DEVICE,
        ], { env, encoding: "utf8" })).stdout,
      );
      expect(proc2Out.ok).toBe(true);
      // Drain the token-wide inbox cursor via /events (without since) so unread cursor moves past the answer:
      const savedLink = resolvePrivateLink({ deviceId: DEVICE, env })!;
      const drainEv = await fetch(`${relayUrl}/v1/devices/${DEVICE}/events?wait_s=0`, {
        headers: { authorization: `Bearer ${savedLink.token}` },
      });
      expect(drainEv.ok).toBe(true);
      // Confirm an un-cursored /events call now sees 0 events:
      const emptyEv = await (await fetch(`${relayUrl}/v1/devices/${DEVICE}/events?wait_s=0`, {
        headers: { authorization: `Bearer ${savedLink.token}` },
      })).json() as any;
      expect(emptyEv.events).toHaveLength(0);

      // Now release Process A's stripped job result so Process A MUST recover the answer via events_since!
      holdJobUntilDrained = false;
      releaseJobResolve!();

      const concurrentAskOut = JSON.parse((await askProc).stdout);
      expect(concurrentAskOut.ok).toBe(true);
      expect(concurrentAskOut.index).toBe(0);
      expect(concurrentAskOut.label).toBe("yes");

      // Finding 1 + P0 (Node): inconsistent token, relay, orphaned .token/.state.json, missing .token, or corrupt link fails locally.
      expect(() => resolvePrivateLink({ deviceId: DEVICE, token: `${DEVICE}.ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ`, env })).toThrow(ClientError);
      expect(() => resolvePrivateLink({ deviceId: DEVICE, relay: "https://wrong.relay.test", env })).toThrow(ClientError);
      const savedLinkPath = linkFilePath(DEVICE, savedLink.link.kid, env);
      const savedTokenPath = tokenFilePath(DEVICE, savedLink.link.kid, env);
      const savedStatePath = stateFilePath(DEVICE, savedLink.link.kid, env);
      const savedLinkRaw = readFileSync(savedLinkPath);

      // Orphaned .token sidecar (key .json missing alone) MUST throw incomplete_link!
      unlinkSync(savedLinkPath);
      expect(() => resolvePrivateLink({ deviceId: DEVICE, relay: relayUrl, token: savedLink.token, env })).toThrow(
        expect.objectContaining({ code: "incomplete_link" }),
      );
      // Matching token on another device ID also fails locally:
      expect(() => resolvePrivateLink({ deviceId: "molty-otherdev99", token: savedLink.token, env })).toThrow(
        expect.objectContaining({ code: "incomplete_link" }),
      );
      // Unrelated device with different token is unaffected:
      expect(resolvePrivateLink({ deviceId: "molty-otherdev99", token: "molty-otherdev99.YYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYY", env })).toBeNull();
      // Orphaned .state.json alone (both .json and .token missing) also fails locally:
      unlinkSync(savedTokenPath);
      if (existsSync(savedStatePath)) {
        expect(() => resolvePrivateLink({ deviceId: DEVICE, env })).toThrow(
          expect.objectContaining({ code: "incomplete_link" }),
        );
      }
      // Restore key file without .token -> missing .token fails locally:
      writeFileSync(savedLinkPath, savedLinkRaw, { mode: 0o600 });
      expect(() => resolvePrivateLink({ deviceId: DEVICE, env })).toThrow(ClientError);
      writeFileSync(savedLinkPath, "{corrupt", { mode: 0o600 });
      expect(() => resolvePrivateLink({ deviceId: DEVICE, env })).toThrow(ClientError);
    } finally {
      server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Node resolver matches shared table fixture (tools/e2e-fixture/resolver-cases.json)", () => {
    const fixturePath = resolve(import.meta.dirname, "../../../tools/e2e-fixture/resolver-cases.json");
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      version: number;
      cases: Array<{
        name: string;
        legacy_link: { relay: string; device_id: string; agent_token: string } | null;
        private_files: Array<{
          stem: string;
          link?: Record<string, unknown>;
          raw_link?: string;
          token?: string;
          state?: Record<string, unknown>;
        }>;
        env: Record<string, string>;
        flags: { relay?: string; device?: string; token?: string; kid?: string };
        expect: {
          ok: boolean;
          mode?: string;
          relay?: string;
          device?: string;
          token?: string;
          kid?: string;
          error_code?: string;
        };
      }>;
    };
    expect(fixture.cases.length).toBeGreaterThan(0);

    for (const tc of fixture.cases) {
      const cfgDir = mkdtempSync(join(tmpdir(), `molty-res-${tc.name}-`));
      try {
        if (tc.legacy_link) {
          writeFileSync(join(cfgDir, "link.json"), JSON.stringify(tc.legacy_link), { mode: 0o600 });
        }
        if (tc.private_files.length > 0) {
          const lDir = join(cfgDir, "links");
          mkdirSync(lDir, { recursive: true, mode: 0o700 });
          for (const pf of tc.private_files) {
            if (pf.link) {
              writeFileSync(join(lDir, `${pf.stem}.json`), JSON.stringify(pf.link) + "\n", { mode: 0o600 });
            } else if (pf.raw_link !== undefined) {
              writeFileSync(join(lDir, `${pf.stem}.json`), pf.raw_link, { mode: 0o600 });
            }
            if (pf.token !== undefined) {
              writeFileSync(join(lDir, `${pf.stem}.token`), `${pf.token}\n`, { mode: 0o600 });
            }
            if (pf.state) {
              writeFileSync(join(lDir, `${pf.stem}.state.json`), JSON.stringify(pf.state) + "\n", { mode: 0o600 });
            }
          }
        }
        const env: Record<string, string> = { MOLTY_CONFIG_DIR: cfgDir, ...tc.env };
        const opts = {
          relay: tc.flags.relay || "",
          deviceId: tc.flags.device || "",
          token: tc.flags.token || "",
          kid: tc.flags.kid || "",
          env,
        };
        if (!tc.expect.ok) {
          let caught: unknown;
          try {
            resolveTarget(opts);
          } catch (err) {
            caught = err;
          }
          expect(caught, tc.name).toBeInstanceOf(ClientError);
          expect((caught as ClientError).code, tc.name).toBe(tc.expect.error_code);
        } else {
          const got = resolveTarget(opts);
          const wantPrivate = tc.expect.mode === "private";
          expect(Boolean(got.privateLink), tc.name).toBe(wantPrivate);
          expect(got.relay, tc.name).toBe(tc.expect.relay);
          expect(got.device, tc.name).toBe(tc.expect.device);
          expect(got.token, tc.name).toBe(tc.expect.token);
          expect(got.kid, tc.name).toBe(tc.expect.kid);
        }
      } finally {
        rmSync(cfgDir, { recursive: true, force: true });
      }
    }
  });

  it("Node legacyPair validates 8-char legacy code locally with zero fetches for malformed codes or mi1. invites", async () => {
    const cfgDir = mkdtempSync(join(tmpdir(), "molty-legcode-"));
    const env = { MOLTY_CONFIG_DIR: cfgDir };
    let fetchCalls = 0;
    const mockFetch = (async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    try {
      const syntheticInvite = formatInvite(randomBytes(32));
      for (const badCode of [
        syntheticInvite,
        "abcdefgh",
        "ABCD0123",
        "ABCD234",
        "ABCD23456",
        "",
        "ABCD-234",
      ]) {
        await expect(
          legacyPair({
            code: badCode,
            deviceId: "molty-legtest0001",
            name: "agent-leg",
            relay: "https://relay.example",
            env,
            fetchImpl: mockFetch,
            warn: () => {},
          }),
        ).rejects.toMatchObject({ code: "invalid_args" });
      }
      expect(fetchCalls).toBe(0);
    } finally {
      rmSync(cfgDir, { recursive: true, force: true });
    }
  });

  it("Node plaintext choke point blocks unsealed content and legacy pair codes even when bypassing the resolver", async () => {
    const cfgDir = mkdtempSync(join(tmpdir(), "molty-choke-"));
    const env = { MOLTY_CONFIG_DIR: cfgDir };
    const privDev = "molty-priv222222";
    const otherDev = "molty-other22222";
    const privKid = "0123456789abcdef";
    const privTok = `${privDev}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    const otherTok = `${otherDev}.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB`;

    let fetchCalls = 0;
    const mockFetch = (async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ ok: true, device_id: otherDev, agent_token: otherTok, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      savePrivateLink(
        {
          v: 1,
          relay: "https://relay.example",
          device_id: privDev,
          kid: privKid,
          root: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
          name: "choke-agent",
          paired_at: "2026-12-06T00:00:00Z",
        },
        privTok,
        { sc: "AQEBAQEBAQEBAQEBAQEBAQ", verifiedAt: Date.now() },
        { env },
      );

      const assertGuardBlocksAll = async (label: string, device: string, token: string) => {
        const before = fetchCalls;
        const cases: Array<[string, () => Promise<unknown>]> = [
          [
            "legacy show",
            () =>
              relayJson(mockFetch, "https://relay.example", `/v1/devices/${device}/cmd`, {
                method: "POST",
                token,
                body: { name: "show", args: { text: "secret plaintext" } },
                env,
              }),
          ],
          [
            "legacy say",
            () =>
              relayJson(mockFetch, "https://relay.example", `/v1/devices/${device}/cmd`, {
                method: "POST",
                token,
                body: { name: "say", args: { text: "secret speech" } },
                env,
              }),
          ],
          [
            "legacy ask",
            () =>
              relayJson(mockFetch, "https://relay.example", `/v1/devices/${device}/ask`, {
                method: "POST",
                token,
                body: { title: "Secret?", options: ["yes", "no"] },
                env,
              }),
          ],
          [
            "plaintext notes",
            () =>
              relayJson(mockFetch, "https://relay.example", "/v1/notes", {
                method: "PUT",
                token,
                deviceId: device,
                body: { key: "k", value: "secret note" },
                env,
              }),
          ],
          [
            "legacy pair code",
            () =>
              device === privDev
                ? legacyPair({
                    code: "ABCDEFG2",
                    deviceId: device,
                    name: "legacy-agent",
                    relay: "https://relay.example",
                    env,
                    fetchImpl: mockFetch,
                    warn: () => {},
                  })
                : relayJson(mockFetch, "https://relay.example", "/v1/pair", {
                    method: "POST",
                    token,
                    body: { device_id: device, link_code: "ABCDEFG2", agent_name: "legacy-agent" },
                    env,
                  }),
          ],
        ];
        for (const [opName, run] of cases) {
          await expect(run(), `${label}/${opName}`).rejects.toMatchObject({ code: "private_guard" });
        }
        expect(fetchCalls, `${label} leaked fetches`).toBe(before);
      };

      // Intact private link: same device (different token) AND conflicting device (same token).
      await assertGuardBlocksAll("intact-same-device", privDev, otherTok);
      await assertGuardBlocksAll("intact-conflicting-device-same-token", otherDev, privTok);

      // Unrelated device + unrelated token is NOT blocked.
      const beforeOther = fetchCalls;
      await relayJson(mockFetch, "https://relay.example", `/v1/devices/${otherDev}/cmd`, {
        method: "POST",
        token: otherTok,
        body: { name: "show", args: { text: "unrelated ok" } },
        env,
      });
      expect(fetchCalls).toBe(beforeOther + 1);

      // Orphaned .token sidecar (key .json removed): still blocks both same device and other device with same token.
      unlinkSync(linkFilePath(privDev, privKid, env));
      await assertGuardBlocksAll("orphan-token-same-device", privDev, otherTok);
      await assertGuardBlocksAll("orphan-token-other-device", otherDev, privTok);

      // Orphaned .state.json alone: still blocks same device, never blocks unrelated device.
      unlinkSync(tokenFilePath(privDev, privKid, env));
      await assertGuardBlocksAll("orphan-state-same-device", privDev, otherTok);
      const beforeStillOther = fetchCalls;
      await relayJson(mockFetch, "https://relay.example", `/v1/devices/${otherDev}/cmd`, {
        method: "POST",
        token: otherTok,
        body: { name: "show", args: { text: "still unrelated ok" } },
        env,
      });
      expect(fetchCalls).toBe(beforeStillOther + 1);
    } finally {
      rmSync(cfgDir, { recursive: true, force: true });
    }
  });

  it("Node post-submission relay errors (offline, busy, auth) return outcome_unknown with relayError; pre-submission errors stay ordinary", async () => {
    const { room, host } = makeRoom({ e2eMode: "optional", timings: { talkBudgetMs: 30 } });
    const backend = makeBackend(room);
    const dev = new FakePrivateDevice(room, host, DEVICE);
    await dev.connect();
    const baseFetch = makeRestFetch(backend);

    const pairA = await privatePair({
      invite: dev.invite,
      deviceId: DEVICE,
      name: "agent-uncertain",
      relay: "http://relay.test",
      save: false,
      fetchImpl: baseFetch,
      pollDelayMs: 5,
    });

    // 1. Pre-submission error (sc.get returns offline / busy) stays ordinary (NOT outcome_unknown).
    let preSubmitError: { status: number; code: string } | null = { status: 503, code: "offline" };
    let postSubmitError: { status: number; code: string } | null = null;
    let pollAuthError = false;
    let submitted = 0;

    const faultFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === `/v1/devices/${DEVICE}/cmd`) {
        const body = JSON.parse(await req.clone().text()) as { name?: string };
        if (body.name === "sc.get" && preSubmitError) {
          return new Response(JSON.stringify({ ok: false, error: preSubmitError.code }), {
            status: preSubmitError.status,
            headers: { "content-type": "application/json" },
          });
        }
        if (body.name === "show") {
          submitted++;
          if (postSubmitError) {
            return new Response(JSON.stringify({ ok: false, error: postSubmitError.code }), {
              status: postSubmitError.status,
              headers: { "content-type": "application/json" },
            });
          }
        }
      }
      if (req.method === "POST" && url.pathname === `/v1/devices/${DEVICE}/ask`) {
        submitted++;
        if (postSubmitError) {
          return new Response(JSON.stringify({ ok: false, error: postSubmitError.code }), {
            status: postSubmitError.status,
            headers: { "content-type": "application/json" },
          });
        }
      }
      if (pollAuthError && req.method === "GET" && url.pathname.startsWith("/v1/jobs/")) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return baseFetch(req);
    };

    const client = createPrivateClient({
      link: pairA.link,
      token: pairA.token,
      persistState: false,
      fetchImpl: faultFetch,
      pollDelayMs: 5,
    });

    await expect(client.show("pre-submit")).rejects.toMatchObject({ code: "offline" });
    await expect(client.ask({ title: "Pre?", options: ["a", "b"], timeoutMs: 10_000 })).rejects.toMatchObject({
      code: "offline",
    });
    expect(submitted).toBe(0);

    // 2. Post-submission relay errors on show and ask MUST return outcome_unknown with relayError preserved.
    preSubmitError = null;
    for (const tc of [
      { status: 503, code: "offline" },
      { status: 503, code: "device_offline" },
      { status: 409, code: "busy" },
      { status: 401, code: "unauthorized" },
    ]) {
      postSubmitError = tc;
      await expect(client.show(`show-${tc.code}`)).rejects.toMatchObject({
        code: "outcome_unknown",
        relayError: tc.code,
      });
      await expect(client.ask({ title: `ask-${tc.code}`, options: ["a", "b"], timeoutMs: 10_000 })).rejects.toMatchObject({
        code: "outcome_unknown",
        relayError: tc.code,
      });
    }

    // 3. Post-submission 401 during job polling ALSO returns outcome_unknown with relayError preserved.
    postSubmitError = null;
    pollAuthError = true;
    dev.autoAnswerIndex = null;
    await expect(client.ask({ title: "poll-401", options: ["a", "b"], timeoutMs: 10_000 })).rejects.toMatchObject({
      code: "outcome_unknown",
      relayError: "unauthorized",
    });
  });
});
