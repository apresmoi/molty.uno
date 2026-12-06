// Firmware update orchestration and package install flow extracted from DeviceRoom.

import { type FirmwareNotice, type JobView, type Outcome, TERMINAL } from "./api.js";
import type { ActivityLog, Who } from "./activity.js";
import { PKG_CAP } from "./commands.js";
import type { GithubMetadata } from "./github.js";
import { isRecord, type JsonObject } from "./protocol.js";
import type { ReleaseSource } from "./releases.js";
import type { Clock, KV } from "./store.js";
import { CONSOLE_HINT, type DeviceFacts, firmwareBlock, howToUpdate, installable, updateActions } from "./updates.js";
import { API_VERSION, compareVersions } from "./version.js";
import {
  type DevInfo,
  type DeviceSocket,
  type JobRecord,
  K,
  type RoomTimings,
  type TokenRecord,
  UPDATE_PHASES,
  type UpdateRecord,
  fail,
} from "./room-types.js";

export interface RoomUpdatesDeps {
  kv: KV;
  clock: Clock;
  t: RoomTimings;
  releases: ReleaseSource;
  github: GithubMetadata;
  activity: ActivityLog;
  liveSocket(): DeviceSocket | undefined;
  agentAuth(token: string): Promise<{ rec: TokenRecord; hash: string } | ReturnType<typeof fail>>;
  who(a: { rec: TokenRecord; hash: string }): Who;
  ride<T>(a: { rec: TokenRecord; hash: string }, out: Outcome<T>): Promise<Outcome<T>>;
  sendCmd(name: string, args: JsonObject, timeoutMs?: number): Promise<Outcome<JsonObject>>;
  startJob(kind: "update", args: JsonObject, audio: boolean, by: Who | undefined): Promise<Outcome>;
  runJob(jobId: string, waitMs: number): Promise<Outcome<JobView>>;
  setJob(id: string, patch: Partial<JobRecord>): Promise<unknown>;
  finishJob(id: string, patch: Partial<JobRecord> & { status: "done" | "failed" }): Promise<unknown>;
  notifyJob(id: string): void;
  enterScreenInFlight(): void;
  leaveScreenInFlight(): void;
  bumpScreenRev(): void;
}

export class RoomUpdates {
  private readonly d: RoomUpdatesDeps;
  private readonly pendingPkgs = new Map<string, { id: string; settle(o: Outcome<JsonObject>): void }>();
  private updTimer: unknown;
  /** The stored update's job and phase: read once a wake, then kept in step with every K.upd write, so device frames cost no storage reads. */
  private updGate?: { job: string; phase: string } | null;

  constructor(deps: RoomUpdatesDeps) {
    this.d = deps;
  }

  resetGate(): void {
    this.updGate = null;
  }

  isPendingPkgTerminal(data: Record<string, unknown>): boolean {
    if (data.state !== "installed" && data.state !== "declined" && data.state !== "failed") return false;
    const job = typeof data.job === "string" ? data.job : [...this.pendingPkgs].find(([, p]) => p.id === data.id)?.[0];
    const p = job ? this.pendingPkgs.get(job) : undefined;
    return !!p && data.id === p.id;
  }

  /** Matches an in-flight update's forward phase transition or terminal outcome from stored state. */
  async isPendingUpdateEvent(data: Record<string, unknown>): Promise<boolean> {
    if (typeof data.job !== "string" || typeof data.state !== "string") return false;
    const terminal = data.state === "declined" || data.state === "failed";
    const nextPhase = UPDATE_PHASES.indexOf(data.state);
    if (!terminal && nextPhase < 0) return false;
    if (this.updGate === undefined) {
      const u = await this.d.kv.get<UpdateRecord>(K.upd);
      if (this.updGate === undefined) this.updGate = u ? { job: u.job, phase: u.phase } : null; // unless a write landed meanwhile
    }
    const u = this.updGate;
    if (!u || data.job !== u.job) return false;
    return terminal || nextPhase > UPDATE_PHASES.indexOf(u.phase);
  }

  /** What the relay knows about the device: the live socket's hello, else the last one stored. */
  async facts(): Promise<DeviceFacts> {
    const meta = this.d.liveSocket()?.getMeta();
    if (meta) return { fw: meta.fw ?? null, board: meta.board ?? null, caps: meta.caps ?? null, online: true };
    const dev = await this.d.kv.get<DevInfo>(K.devinfo);
    return { fw: dev?.fw ?? null, board: dev?.board ?? null, caps: dev?.caps ?? null, online: false };
  }

  /**
   * One-time "newer firmware released" notice, same rules as the events ride-along (success
   * only, marked seen atomically on the current token record), once per token per
   * release. Never waits on GitHub: it uses whatever release answer is cached.
   */
  async withFwNotice<T>(a: { rec: TokenRecord; hash: string }, out: Outcome<T>): Promise<Outcome<T>> {
    if (!out.ok) return out;
    const fw = firmwareBlock(await this.facts(), await this.d.releases.latest("cached"));
    if (!fw.update_available || !fw.latest || !fw.current || !fw.board) return out;
    const latest = fw.latest;
    if (a.rec.fw_seen && (compareVersions(a.rec.fw_seen, latest) ?? -1) >= 0) return out;
    const won = await this.d.kv.update<TokenRecord, boolean>(K.token(a.hash), (cur) => {
      if (!cur || (cur.fw_seen && (compareVersions(cur.fw_seen, latest) ?? -1) >= 0)) return { result: false };
      return { next: { ...cur, fw_seen: latest }, result: true };
    });
    if (!won) return out;
    const fw_notice: FirmwareNotice = { current: fw.current, latest, board: fw.board, notes_url: fw.notes_url ?? "", can_self_update: fw.can_self_update, how: howToUpdate(fw, latest) };
    return { ...out, fw_notice };
  }

  async updatesNow(token: string): Promise<Outcome> {
    const a = await this.d.agentAuth(token);
    if ("ok" in a) return a;
    const fw = firmwareBlock(await this.facts(), await this.d.releases.latest("wait"));
    // Reporting the firmware release counts as telling it (atomically, never resurrecting a revoked token).
    if (fw.update_available && fw.latest) {
      const latest = fw.latest;
      await this.d.kv.update<TokenRecord, void>(K.token(a.hash), (cur) =>
        cur && !(cur.fw_seen && (compareVersions(cur.fw_seen, latest) ?? -1) >= 0) ? { next: { ...cur, fw_seen: latest }, result: undefined } : { result: undefined },
      );
    }
    const result = { api_version: API_VERSION, firmware: fw, actions: updateActions(fw) };
    // Re-read the token so the ride-along does not repeat what this result already says.
    const rec = (await this.d.kv.get<TokenRecord>(K.token(a.hash))) ?? a.rec;
    return this.d.ride({ rec, hash: a.hash }, { ok: true, result: result as unknown as JsonObject });
  }

  async updateNow(token: string, req: unknown): Promise<Outcome> {
    const t0 = this.d.clock.now();
    const a = await this.d.agentAuth(token);
    if ("ok" in a) return a;
    // No arguments: what gets installed is decided here, from the configured repo's latest release.
    if (req !== undefined && req !== null && !(isRecord(req) && Object.keys(req).length === 0)) {
      return fail("invalid_args", "molty_update takes no arguments: it installs the latest official release");
    }
    const live = this.d.liveSocket();
    if (!live) return fail("device_offline");
    const dev = await this.facts();
    const lookup = await this.d.releases.latest("wait");
    const fw = firmwareBlock(dev, lookup);
    if (!fw.can_self_update) {
      return fail("unsupported", `this firmware (${dev.fw ?? "unknown"}) can't update itself (no \`update\` in its caps)`, {
        current: dev.fw,
        latest: fw.latest,
        how: `tell your human to ${CONSOLE_HINT}, which shows the latest firmware and installs it`,
      });
    }
    const busy = await this.d.kv.get<UpdateRecord>(K.upd);
    if (busy) {
      const v = await this.d.runJob(busy.job, 0);
      if (v.ok && !TERMINAL.includes(v.result.status)) return this.d.ride(a, { ok: true, result: this.pendingUpdate(v.result) });
    }
    if (lookup.state === "unavailable") return fail("release_unavailable", "couldn't reach the release list just now; try again in a minute");
    if (fw.status === "unknown") return fail("unknown_version", `Molty runs ${dev.fw ?? "an unknown firmware"}, which can't be compared with releases: update it by hand (${CONSOLE_HINT})`);
    if (fw.status === "current" || fw.status === "no_release") {
      return this.d.ride(a, { ok: true, result: { status: "up_to_date", current: fw.current, latest: fw.latest } });
    }
    if (fw.status === "no_build_for_board") return fail("no_build", `release ${fw.latest} has no firmware image for this board (${fw.board})`);
    const asset = installable(lookup.release, dev.board);
    if (!asset) return fail("no_checksum", `release ${fw.latest} publishes no sha256 for this board's image, so Molty can't verify it: update by hand (${CONSOLE_HINT})`);
    const args: JsonObject = { version: fw.latest!, url: asset.url, sha256: asset.sha256!, size: asset.size, from: dev.fw! };
    const started = await this.d.startJob("update", args, false, this.d.who(a));
    if (!started.ok) return started;
    const job = started.result.job as string;
    const out = await this.d.runJob(job, Math.max(0, this.d.t.talkBudgetMs - (this.d.clock.now() - t0)));
    if (!out.ok) return out;
    const v = out.result;
    if (v.status === "failed") return fail(v.error ?? "failed", typeof v.detail === "string" ? v.detail : `update job ${job} failed`, { job });
    if (v.status === "done") return this.d.ride(a, { ok: true, result: { ...(v.result ?? {}), job, status: "done" } });
    return this.d.ride(a, { ok: true, result: this.pendingUpdate(v) });
  }

  private pendingUpdate(v: JobView): JsonObject {
    return {
      job: v.job,
      status: "pending",
      state: v.status,
      phase: (v.phase as string | undefined) ?? "confirm",
      hint:
        v.phase === "confirm" || v.phase === undefined
          ? "Molty is asking your human on its screen: call molty_wait {job} (REST: GET /v1/jobs/<job>?wait_s=8) until it is done"
          : "Molty is updating and will restart (about a minute): keep calling molty_wait {job} until it is done",
    };
  }

  /**
   * pkg.install (docs/PACKAGES.md): the device asks its owner and answers the cmd at once ({job, id},
   * or a refusal); the outcome comes later as its `pkg` event. The bytes never pass through here.
   */
  async runPkgInstall(id: string, args: JsonObject) {
    await this.d.setJob(id, { status: "running", phase: "confirm" });
    let settle!: (o: Outcome<JsonObject>) => void;
    let ended: Outcome<JsonObject> | undefined;
    const done = new Promise<Outcome<JsonObject>>((resolve) => (settle = (o) => resolve((ended ??= o))));
    // registered before the cmd goes out: the event may overtake the cmd's `res`
    this.pendingPkgs.set(id, { id: args.id as string, settle });
    const timer = this.d.clock.setTimeout(() => settle(fail("pkg_timeout", "Molty did not report the install in time: nobody tapped its question, or the download stalled; pkg.list shows whether it landed")), this.d.t.pkgInstallMs);
    try {
      const res = await this.d.sendCmd("pkg.install", { ...args, job: id, timeout_ms: this.d.t.pkgConfirmMs });
      // a refusal comes in the res; a lost ack (device_timeout) may still be followed by the event
      if (!res.ok && res.error !== "device_timeout") settle(res);
      const out = await done;
      await this.d.finishJob(id, out.ok ? { status: "done", result: out.result } : { status: "failed", error: out.error, ...(out.message ? { detail: out.message } : {}) });
    } finally {
      this.d.clock.clearTimeout(timer);
      this.pendingPkgs.delete(id);
    }
  }

  /**
   * pkg.available: the repo's catalog (needs no device), each entry marked with what this Molty has when
   * it is online with packages: `installed` (its version or null) and `update` (the catalog's is newer).
   */
  async available(): Promise<Outcome> {
    const cat = await this.d.github.packages();
    if (!cat.ok) return cat;
    const live = this.d.liveSocket();
    const device = !live ? "offline" : live.getMeta()?.caps?.includes(PKG_CAP) ? "online" : "unsupported";
    const list = device === "online" ? await this.d.sendCmd("pkg.list", {}) : undefined;
    const have = new Map<string, string>();
    if (list?.ok && Array.isArray(list.result.packages)) for (const p of list.result.packages) if (isRecord(p) && typeof p.id === "string") have.set(p.id, String(p.version ?? ""));
    const packages = cat.result.packages.map((e) => {
      if (!list?.ok) return e;
      const v = have.get(e.id);
      return { ...e, installed: v ?? null, ...(v !== undefined && (compareVersions(e.version, v) ?? 0) > 0 ? { update: true } : {}) };
    });
    return { ok: true, result: { ref: cat.result.ref, device: list && !list.ok ? "unknown" : device, packages } };
  }

  /** Device `pkg {job?, id, state: installed|declined|failed, version?, reason?, error?}`: ends its pkg.install job, once. */
  async onPkgEvent(data: Record<string, unknown>) {
    const short = (v: unknown) => (typeof v === "string" && /^[\x20-\x7e]{1,64}$/.test(v) ? v : undefined);
    const job = typeof data.job === "string" ? data.job : [...this.pendingPkgs].find(([, p]) => p.id === data.id)?.[0];
    const p = job ? this.pendingPkgs.get(job) : undefined;
    if (!p || data.id !== p.id) return;
    const reason = short(data.reason), error = short(data.error), version = short(data.version);
    if (data.state === "installed") {
      this.pendingPkgs.delete(job!);
      p.settle({ ok: true, result: { installed: p.id, ...(version ? { version } : {}) } });
    } else if (data.state === "declined") {
      this.pendingPkgs.delete(job!);
      p.settle(fail("declined", reason === "timeout" ? "nobody tapped Molty's install question in time" : reason === "cancelled" ? "Molty's install question was cancelled" : "your human said no on Molty"));
    } else if (data.state === "failed") {
      this.pendingPkgs.delete(job!);
      p.settle(fail(error && /^[a-z0-9_]+$/.test(error) ? error : "install_failed", `Molty could not install ${p.id}${error ? ` (${error})` : ""}`));
    } else return;
    await this.d.activity.device("pkg", { job: job!, id: p.id, state: data.state as string, ...(reason ? { reason } : {}), ...(error ? { error } : {}), ...(version ? { version } : {}) });
  }

  /** Sends `cmd update` and arms the deadline; the rest is driven by device events and the next hello. */
  async runUpdate(id: string, args: JsonObject) {
    const now = this.d.clock.now();
    await this.d.setJob(id, { status: "running", phase: "confirm" });
    await this.d.kv.put<UpdateRecord>(K.upd, { job: id, from: args.from as string, to: args.version as string, phase: "confirm", deadline: now + this.d.t.updateConfirmMs + this.d.t.askGraceMs });
    this.updGate = { job: id, phase: "confirm" };
    this.armUpdateTimer(this.d.t.updateConfirmMs + this.d.t.askGraceMs);
    const { from: _from, ...wire } = args;
    // The confirmation takes the screen like an ask: no automatic mood (an older listen's) may cancel it.
    this.d.enterScreenInFlight();
    let res: Outcome<JsonObject>;
    try {
      res = await this.d.sendCmd("update", { job: id, ...wire, timeout_ms: this.d.t.updateConfirmMs });
    } finally {
      this.d.leaveScreenInFlight();
    }
    // Device events already in for this job (accepted / downloading, or a settled decline / failure)
    // prove the cmd landed: a lost ack must not discard them (the device keeps installing).
    const u = await this.d.kv.get<UpdateRecord>(K.upd);
    const evidenced = !u || u.job !== id || u.phase !== "confirm";
    if (res.ok || res.error === "device_timeout" || evidenced) this.d.bumpScreenRev();
    if (res.ok || evidenced) return;
    // A missing ack is "delivery unknown", not a refusal: the question may well be on screen and
    // the human can still tap it. Keep tracking through the confirmation deadline (already armed);
    // a later `accepted` / progress event, a decline, or the next hello settles it, else update_timeout.
    if (res.error === "device_timeout") {
      await this.d.kv.update<UpdateRecord, void>(K.upd, (cur) => (cur && cur.job === id && cur.phase === "confirm" ? { next: { ...cur, acked: false }, result: undefined } : { result: undefined }));
      return;
    }
    await this.endUpdate(id, { status: "failed", error: res.error });
  }

  private armUpdateTimer(ms: number) {
    if (this.updTimer !== undefined) this.d.clock.clearTimeout(this.updTimer);
    this.updTimer = this.d.clock.setTimeout(() => {
      this.updTimer = undefined;
      void this.checkUpdateDeadline();
    }, Math.max(0, ms));
  }

  /** Fails the update job once its deadline passed (also checked lazily, after an eviction). */
  async checkUpdateDeadline(): Promise<void> {
    const u = await this.d.kv.get<UpdateRecord>(K.upd);
    if (!u) return;
    // A timer may fire a little before the clock reaches the deadline: re-arm for the rest
    // instead of returning, or the update would never time out (the caller waits its whole budget).
    if (this.d.clock.now() < u.deadline) return this.armUpdateTimer(u.deadline - this.d.clock.now());
    const detail =
      u.phase === "confirm"
        ? u.acked === false
          ? "Molty never confirmed it showed the update question, and nobody answered it"
          : "nobody answered Molty's update question"
        : `Molty did not come back on firmware ${u.to} in time (last step: ${u.phase})`;
    await this.endUpdate(u.job, { status: "failed", error: "update_timeout", detail });
  }

  private async endUpdate(job: string, patch: Partial<JobRecord> & { status: "done" | "failed" }) {
    await this.d.kv.update<UpdateRecord, void>(K.upd, (cur) => (cur && cur.job === job ? { next: null, result: undefined } : { result: undefined }));
    if (this.updGate?.job === job) this.updGate = null;
    if (this.updTimer !== undefined) {
      this.d.clock.clearTimeout(this.updTimer);
      this.updTimer = undefined;
    }
    await this.d.finishJob(job, patch);
  }

  /** Device `update {job, state, reason?, error?}` for the update in flight. */
  async onUpdateEvent(data: Record<string, unknown>) {
    const u = await this.d.kv.get<UpdateRecord>(K.upd);
    if (!u || data.job !== u.job || typeof data.state !== "string") return;
    const state = data.state;
    const short = (v: unknown) => (typeof v === "string" ? v.replace(/[^\x20-\x7e]/g, "").slice(0, 80) : undefined);
    if (state === "declined") {
      const reason = data.reason === "timeout" || data.reason === "cancelled" ? data.reason : undefined;
      return this.endUpdate(u.job, { status: "done", result: { outcome: "declined", ...(reason ? { reason } : {}), current: u.from, latest: u.to } });
    }
    if (state === "failed") {
      const err = short(data.error);
      return this.endUpdate(u.job, { status: "failed", error: "update_failed", detail: `Molty could not install ${u.to}${err ? `: ${err}` : ""}; it still runs ${u.from}` });
    }
    if (!UPDATE_PHASES.includes(state)) return;
    // From the accept on, the device has updateMs to come back on the new firmware.
    const deadline = u.phase === "confirm" ? this.d.clock.now() + this.d.t.updateMs : u.deadline;
    if (u.phase === "confirm") this.armUpdateTimer(this.d.t.updateMs);
    await this.d.kv.put<UpdateRecord>(K.upd, { ...u, phase: state, deadline });
    this.updGate = { job: u.job, phase: state };
    await this.d.setJob(u.job, { phase: state });
    this.d.notifyJob(u.job);
  }

  /**
   * On every hello: the new firmware = done. The old one after `rebooting` = the new
   * image did not stick (rolled back). Any other phase: a reconnect mid-download, keep
   * waiting for the deadline.
   */
  async settleUpdate(fw: string | null) {
    const u = await this.d.kv.get<UpdateRecord>(K.upd);
    if (!u) return;
    if (fw !== null && compareVersions(fw, u.to) === 0) {
      return this.endUpdate(u.job, { status: "done", result: { outcome: "updated", from: u.from, to: u.to } });
    }
    if (u.phase === "rebooting") {
      return this.endUpdate(u.job, { status: "failed", error: "rolled_back", detail: `Molty restarted but came back on ${fw ?? "an unknown firmware"}, not ${u.to}: the update did not stick` });
    }
    if (this.d.clock.now() >= u.deadline) return this.checkUpdateDeadline();
    this.armUpdateTimer(u.deadline - this.d.clock.now());
  }
}
