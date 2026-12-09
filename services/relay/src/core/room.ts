// DeviceRoom: one per device_id. Owns TOFU device auth, pairing, agent tokens,
// command routing and say/listen jobs. Host-neutral: the host supplies
// sockets, storage, a clock and a voice provider.
//
// Hibernation rule: nothing that decides
// admission lives in instance fields. Which socket is the authenticated
// device is read from each socket's own metadata (the DO's serialized
// attachment); device key, link code, tokens, pairings and jobs live in KV.
// Instance fields below only hold work that is in flight -- and in-flight
// work (an open agent request, a pending timer, an incoming frame) keeps
// the host awake. If the host is evicted anyway, jobs left "running" with
// no in-memory task are reported as failed:"interrupted" instead of hanging.
//
// Agent events (shake/tap/button, and one `answer` per ended ask) are storage-backed: an `ev:` ring, a
// per-token read cursor `cur:<token hash>` and a webhook delivery queue
// `whq:` driven by the host's alarm. All survive hibernation.
//
// The agent skill is not the relay's: it ships as the molty plugin (skills/molty/).
// Agents read the contract they talk to from `api_version` (core/version.ts).
//
// Voice box (voice/remote.ts, docs/AGENT-LINK.md "Voice box"): an owner's own STT/TTS
// machine pairs like an agent (role "voice", same tap) and dials the voice socket. Its
// socket is marked stage "voice" in its own metadata (never "live": no device code path
// sees it); settings (`voicecfg`), the box's hello (`vbox`) and its last latencies
// (`vstat`) live in KV. Each say/listen picks a provider by `voice_mode` (pickVoice).
//
// Shake to talk (core/turns.ts, docs/AGENT-LINK.md "Shake to talk"): a device shake event
// naming a listen the device began by itself is adopted as a listen job (normal voice path);
// heard speech becomes ONE `utterance` event and the latest turn (`turn` in KV), which the
// first agent to say / talk claims. Section "Shake to talk" below; hooks in onEvt, command,
// talk, runSay, runTalk, runListen.
//
// Firmware updates (core/updates.ts, core/releases.ts): the last hello's fw /
// board / caps are kept (`devinfo`) so molty_updates answers while offline. A
// token gets one `fw_notice` per newer release (`fw_seen`). molty_update is a
// storage-driven job (`upd`): device `update` events move its phase, and the
// device's next hello settles it (new fw = done), so it survives eviction and
// the device's own reboot.

import {
  type AgentApi,
  type AgentOwnerRequest,
  type EventsRequest,
  type JobView,
  type Outcome,
  type OwnerApi,
  type PairRequest,
  type PairResult,
  type TokenInfo,
  TERMINAL,
  VOICE_MODES,
  type VoiceMode,
  type VoiceOwnerRequest,
  type WebhookRequest,
  type ActivityOwnerRequest,
} from "./api.js";
import { durationMs, bytesToPcm16, fadeOut, levels, pcm16ToBytes } from "./audio.js";
import { hasVoice, junkTranscript } from "./voiced.js";
import { ASK_TITLE_CAP, ATLAS_CAP, HAPTIC_CAP, RHYTHM_CAP, WAVE_CAP, LEGACY_ASK_LABEL, CREATURES_CAP, DND_CAP, PROGRESS_CAP, DEFAULT_WPM, PKG_CAP, SCENE_CAP, MAX_SCENE_TTL_S, WORKING_ACTIONS, WORKING_CAP, WORKING_MOOD, isWorking, ACK_CAP, ACK_MODES, GESTURES_CAP, RESUME_CAP, RESUME_FEATURE, type AskArgs, type SayMarks, COMMANDS, BOX_NO_SPEECH_MS, CommandError, LEGACY_MAX_LISTEN_MS, LISTEN_CEILING_MS, LISTEN_WINDOW_CAP, type TalkArgs, validateAsk, validateCommand, validateTalk, MAX_DRAFTS_PER_TURN, MAX_KEEP_WORDS, REACT_CAP, REACT_MIN_GAP_MS, validateDraft, validateReact } from "./commands.js";
import { FIRST_WORDS_MODES, type FirstWordsMode, type LineState, OPENER, lineCut, linePlay, type OpenerMessage, clauseEnd, guardOpener, hangs, planReply, pushHistory } from "./opener.js";
import { PcmFeed, estimateSpeechMs, speechWords, splitSpeech, synthesize } from "./speech.js";
import { DRAFT_DROPPED_EVENT, DRAFT_USED_EVENT, type DropReason, PARTIAL_EVENT, PartialChunker, PauseTracker, judgeDraft, words } from "./partials.js";
import { CALIBRATION, type DraftOutcome, type SpeechStats, addOutcome, addTurn, emptyStats, markMisfire, policyFor, speechSummary } from "./calibration.js";
import { NOTE_KEY_RE, NOTES_PREFIX, type NotesRequest, notesKey, notesOp } from "./notes.js";
import { b64Decode, b64urlEncode, randomBytes, safeEqual, sha256Hex } from "./crypto.js";
import {
  B64URL_RE,
  CLOSE_FORGOTTEN,
  CLOSE_PROTOCOL,
  CLOSE_REPLACED,
  CLOSE_UNAUTHORIZED,
  DEVICE_ID_PATTERN,
  type E2EMode,
  INVITE_ID_RE,
  KID_RE,
  OWNER_KEY_RE,
  LINK_CODE_RE,
  MAX_LISTEN_BYTES,
  MAX_SEALED_B64,
  PONG_TEXT,
  SAMPLE_RATE,
  type DecodedAudio,
  decodeAudioFrame,
  encodeAudioFrame,
  isRecord,
  parseHello,
  parseTextFrame,
  BOUND_DEVICE_ID_HEX,
  type JsonObject,
} from "./protocol.js";
import { type Clock, type KV, sleep } from "./store.js";
import { CREATURE_EVENT, DND_EVENT, type DeviceCreature, INBOX_LIMITS, SCENE_EVENT, UTTERANCE_EVENT, agentEventData, creatureData, eventId } from "./events.js";
import { type Play, SCREEN, type Screen, deviceSaid, held, played, queued, reconnected, sceneChanged, sceneContext, tapped } from "./screen.js";
import { LISTEN_ADOPT_FEATURE, LOCAL_LISTEN_RE, type TurnClaim, type TurnRecord, claimTurn, turnTimings, utteranceData } from "./turns.js";
import { API_VERSION, FEATURES } from "./version.js";
import {
  REST_ROUTE_POLICY,
  type SurfaceClass,
  classifyAsk,
  classifyCommand,
  classifyUpdate,
  isPrivateTokenRecord,
  privateSurfaceRefusal,
  validatePrivateMetadataCommand,
  validateSealedAsk,
  validateSealedCommand,
} from "./private-policy.js";
import type { ReleaseSource } from "./releases.js";
import { githubMetadata, type GithubMetadata } from "./github.js";
import { Pairing } from "./pairing.js";
import { firmwareBlock, tooOld } from "./updates.js";
import { redactWebhook } from "./webhook.js";
import type { VoiceProvider } from "../voice/types.js";
import {
  ACTIVITY_LIMITS,
  ACTIVITY_PREFIX,
  ActivityLog,
  type ValidatedActivityArgs,
  type Who,
  jobDraft,
  legacyActivityArgs,
  metadataActivityArgs,
  parseActivityQuery,
  sealedActivityArgs,
} from "./activity.js";
import { BOX_OFFLINE, RemoteVoiceProvider } from "../voice/remote.js";
import { FRONT, FRONT_MODES, type FrontMode, FrontTalk, frontText, frontWhyNot, voiced, absorbedOr, frontFollow, SAY_TEXT_CAP } from "./front.js";
import {
  type AgentPhrases,
  BUILTIN_PHRASES,
  builtinFillers,
  FILL_SKIP_MS,
  PHRASE_LIMITS,
  PHRASE_PREFIXES,
  type Phrase,
  type PhraseAudio,
  PhraseCache,
  builtin,
  fillerMs,
  mergePhrases,
  pickFiller,
  validatePhrasesRequest,
  CLASSIFY_BUDGET_MS,
  type UtteranceClassifier,
} from "./phrases.js";
import { ListenTrace, SeqOrder, TRACE_LIMITS, capTrace, turnEndTiming } from "./trace.js";
import { AUDIO_KEEP, AUDIO_PREFIX, AudioKeep, wav } from "./audio-keep.js";
import { DEFAULT_LIVELINESS, EngineBench, LIVELINESS, REFLEX, REFLEX_MODES, REFLEX_SHOW, REFLEX_SOFT, type ReflexEngine, isLiveliness, type ReflexMode, type ReflexPick, ReflexSession, UTTERANCE_CATEGORIES, type UtteranceCategory, categoryOf, keywordCategory, parseBoxReflex, resolveEngine } from "./reflex.js";

import { CodedError, errorCode, withTimeout } from "./errors.js";
import {
  DEFAULT_TIMINGS,
  FIRST_FRAME_HOLD_MS,
  FIRST_FRAME_MIN_SAMPLES,
  HUSHED,
  JOB_WAIT_CAP_MS,
  K,
  NO_RELEASES,
  PUBLIC_STATUS_EVENTS,
  RELAY_LEAD,
  SAY_CANCEL_CAP,
  SAY_CUES_CAP,
  SAY_CUES_PER_FRAME,
  SAY_CUE_WORDS,
  SAY_MARKS_CAP,
  TRACE_TAIL_MS,
  VOICE_OFF,
  concat,
  fail,
  listenPcm,
  type AskAnswer,
  type BoxInfo,
  type BoxStats,
  type DevInfo,
  type DeviceRecord,
  type DeviceSocket,
  type FillWatch,
  type HeldDraft,
  type JobKind,
  type JobRecord,
  type JobTrace,
  type LeadPlay,
  type ListenBuffer,
  type ListenResult,
  type OpenTurn,
  type OpenerPlay,
  type PendingAsk,
  type PendingCmd,
  type Prepared,
  type RoomDeps,
  type RoomTimings,
  type SocketHost,
  type SocketMeta,
  type SpeakResult,
  type TokenRecord,
  type UpdateRecord,
  type VoiceCfg,
  type VoicePick,
} from "./room-types.js";
import { RoomEventBus } from "./room-events.js";
import { RoomUpdates } from "./room-updates.js";

export { DEFAULT_TIMINGS, type RoomTimings, type SocketMeta, type DeviceSocket, type SocketHost, type RoomDeps };

export class DeviceRoom implements AgentApi, OwnerApi {
  readonly deviceId: string;
  private readonly kv: KV;
  private readonly clock: Clock;
  private readonly voice: VoiceProvider;
  private readonly host: SocketHost;
  private readonly t: RoomTimings;
  private readonly log: NonNullable<RoomDeps["log"]>;
  private readonly scheduler: RoomDeps["scheduler"];
  private readonly fetcher: NonNullable<RoomDeps["fetch"]>;
  private readonly resolveHost: RoomDeps["resolveHost"];
  private readonly releases: ReleaseSource;
  private readonly github: GithubMetadata;
  /** An override of the filler's classifier (RoomDeps.classifier); absent = Molty's reflex (fillerCategory). */
  private readonly classifier: UtteranceClassifier | undefined;
  private readonly voiced: (pcm: Int16Array) => boolean;
  /** The voice box, spoken to over whichever voice socket is live (in-flight requests only). */
  private readonly box: RemoteVoiceProvider;
  /** The activity log (core/activity.ts): every hook below is one `this.activity.*` call. */
  readonly activity: ActivityLog;

  // ---- in-flight work only (see header comment) ----
  private readonly pendingCmds = new Map<string, PendingCmd>();
  private readonly pairWaiters = new Map<string, Set<() => void>>();
  private readonly jobWaiters = new Map<string, Set<() => void>>();
  private readonly tasks = new Set<string>();
  private readonly sayDone = new Map<string, () => void>();
  /** Says in progress: a device coming back picks these up (its hello's `resume`). */
  private readonly sayActive = new Set<string>();
  /** What the hello said about a say; undefined `next`: the device no longer has it. */
  private readonly sayResumed = new Map<string, { next?: number; done?: boolean }>();
  private readonly sayWake = new Map<string, () => void>();
  /** Asks shown (or being shown) on the device, by job: the device's `answer` resolves them. */
  private readonly pendingAsks = new Map<string, PendingAsk>();
  /** Sealed asks in flight, by job: routed only to the owning kid/token hash. */
  private readonly pendingSealedAsks = new Map<string, { kid: string; ownerHash: string; resolve(a: { sealed?: string; reason?: string }): void }>();
  private listenBuf: ListenBuffer | undefined;
  private audioJob: string | undefined;
  /**
   * Bumped by every command that took the screen after a listen began: an explicit `mood`
   * (any agent) the device accepted, and an `ask` the device showed (or may have: no ack in
   * time). Automatic moods are a listen's own housekeeping: they never overwrite a newer
   * explicit mood, and never cancel a newer question (any mood cancels a pending ask).
   */
  private screenRev = 0;
  /** Explicit `mood` / `ask` commands sent but not yet answered: no automatic mood may overtake one on the wire. */
  private screenInFlight = 0;
  private readonly textOnly: boolean;
  private readonly webhooksEnabled: boolean;
  private readonly e2eMode: E2EMode;
  private readonly requireBoundId: boolean;
  private readonly defaultFirstWords: FirstWordsMode;
  private readonly background?: RoomDeps["background"];
  private heardLanguage?: "en" | "es";
  private recentHolds: Array<{ text: string; at: number }> = [];
  private readonly admitDevice: RoomDeps["admitDevice"];
  private linkAnnouncement?: { sock: DeviceSocket; code: string; pending: boolean };
  private readonly enroll: RoomDeps["enroll"];
  private helloTimer?: unknown;
  private pendingHellos = 0;
  private helloChain = Promise.resolve();
  private readonly pairing: Pairing;
  private readonly lastEvents = new Map<string, { data: unknown; at: number }>();
  private readonly inboxWaiters = new Map<string, Set<() => void>>();
  /** Outstanding long-polls per token hash (admission control). */
  private readonly polls = new Map<string, number>();
  private cmdSeq = 0;
  /** The owner's kept listen audio (core/audio-keep.ts). */
  private readonly audioKeep: AudioKeep;
  /** Shakes whose listen awaits adoption, by the device's local listen id (turn trace). */
  private readonly shakes = new Map<string, { at: number; data: JsonObject }>();
  /** Finished listens' traces by job, until finishJob writes them (core/trace.ts). */
  private readonly jobTraces = new Map<string, JobTrace>();
  /** The last listen that ended before the device's end frame: its late frames' diagnostics (TRACE_TAIL_MS). */
  private traceTail: { buf: ListenBuffer; done: () => void; over: Promise<void> } | undefined;
  /**
   * Bumped FIRST by forget: work that finishes later (a job's delayed activity entry, a trace
   * tail, kept audio) checks it and writes nothing for a forgotten device.
   */
  private roomGen = 0;
  /** Talk jobs that heard the human, until an agent reads the result (or it goes out as an utterance). */
  private readonly uncollected = new Set<string>();
  /** The fallback has claimed these words; its `delivered_as` marker lands when the promise does. */
  private readonly delivering = new Map<string, Promise<void>>();
  /** The human is talking (an adopted shake listen): agents may only draft and react. */
  private openTurn: OpenTurn | undefined;
  /** A queued job waiting for the audio lock of `after` (the owner's follow-up behind its opener). */
  private handoff: { after: string; job: string; go: () => void; lead?: string } | undefined;
  private opener: OpenerPlay | undefined;
  private lastReactAt = 0;
  private reactTimer: unknown;
  /** The reflex's last reaction (core/reflex.ts), and its model engines refused for good. */
  private lastReflexAt = 0;
  /** The reflex's soft curious glance alternates its side. */
  private reflexGlance = 0;
  private readonly reflexBench = new EngineBench();
  private readonly reflexKeys: { jev?: string; openai?: string };
  /** The latest listen's reflex (its categories outlive the listen: the filler asks right after the turn). */
  private lastReflex: ReflexSession | undefined;
  /** Writes to the calibration record are serialized (read-modify-write from several paths). */
  private speechChain: Promise<unknown> = Promise.resolve();
  /** The lead-in playing now (draft opener, quick phrase, filler): its follow-up queues behind it. */
  private lead: LeadPlay | undefined;
  /** Bumped by everything an agent starts or shows (jobs incl. a draft's opener, mood / show / act / state): the auto filler stands down. */
  private agentSeq = 0;
  /** When the human's last words were heard, until Molty answers: a scene's clock waits for that answer (core/screen.ts held). */
  private heardAt: number | undefined;
  private fillWatch: FillWatch | undefined;
  /** The last auto filler: an agent's quick right after it (same turn, nothing else since) is skipped ("filled"). */
  private lastFill: { turn: string; job: string; phrase: string; text: string; at: number; seq: number } | undefined;
  private lastFiller: string | undefined;
  /** The conversation so far for first words (core/opener.ts): in memory only, never with transcripts off. */
  private history: OpenerMessage[] = [];
  /** The first words of the latest turn: the agent takes over at one of its words (core/opener.ts planReply). */
  private line: LineState | undefined;
  /** How fast lines are spoken (words per minute), from the last one played. */
  private lineWpm: number = OPENER.wpm;
  /** First words left mid-sentence: nothing from any agent in time → a short closing. */
  private hangWatch: ReturnType<Clock["setTimeout"]> | undefined;
  /** Phrase syntheses in flight, by voice + text (deduped). */
  private readonly synthing = new Map<string, Promise<PhraseAudio | undefined>>();
  private readonly phraseCache: PhraseCache;
  private readonly ft: FrontTalk;
  private readonly updatesCtl: RoomUpdates;
  private readonly eventBus: RoomEventBus;

  constructor(deps: RoomDeps) {
    this.deviceId = deps.deviceId;
    this.kv = deps.kv;
    this.clock = deps.clock;
    this.voice = deps.voice;
    this.textOnly = deps.voice.name === "none";
    this.webhooksEnabled = deps.webhooksEnabled === true;
    this.e2eMode = deps.e2eMode ?? "optional";
    this.enroll = deps.enroll;
    this.requireBoundId = deps.requireBoundId ?? false;
    this.defaultFirstWords = deps.defaultFirstWords ?? "off";
    this.background = deps.background;
    this.admitDevice = deps.admitDevice;
    this.host = deps.host;
    this.t = { ...DEFAULT_TIMINGS, ...deps.timings };
    this.log = deps.log ?? (() => {});
    this.scheduler = deps.scheduler;
    this.fetcher = deps.fetch ?? ((req) => globalThis.fetch(req));
    this.resolveHost = deps.resolveHost;
    this.releases = deps.releases ?? NO_RELEASES;
    this.github = deps.github ?? githubMetadata(this.fetcher, this.clock, deps.packagesRef);
    this.reflexKeys = this.textOnly ? {} : { ...(deps.reflexKeys?.jev ? { jev: deps.reflexKeys.jev } : {}), ...(deps.reflexKeys?.openai ? { openai: deps.reflexKeys.openai } : {}) };
    this.classifier = deps.classifier;
    this.voiced = deps.voiced ?? ((pcm) => hasVoice(pcm));
    this.box = new RemoteVoiceProvider(() => this.boxSocket(), this.clock);
    this.ft = new FrontTalk({
      clock: this.clock,
      box: this.box,
      timings: () => this.t,
      log: (msg, data) => this.log(msg, { device: this.deviceId, ...data }),
      record: (e) => this.activity.record(e),
      whyNot: async () => {
        const cfg = await this.voiceCfg();
        return frontWhyNot(cfg.front, cfg.mode, this.boxSocket()?.getMeta()?.box);
      },
      play: async (sp, args, takeover) => {
        const pick = await this.pickVoice("tts");
        if (!pick.ok || !pick.box) return fail(pick.ok ? BOX_OFFLINE : pick.error);
        return this.startJob("say", { text: "…", ...args }, true, undefined, undefined, { ...(takeover && this.audioJob === takeover ? { takeover } : {}), prepared: { pick, feed: sp.feed, at: this.clock.now(), front: sp }, lead: RELAY_LEAD });
      },
      listen: () => this.startJob("listen", { trigger: "front" }, true, undefined, undefined, { lead: RELAY_LEAD }),
      kv: this.kv,
      openTurn: () => this.openTurn?.id,
      prepare: async (t, e, turn, working) => {
        const pick = await this.pickVoice("tts");
        if (!this.liveSocket() || !pick.ok || !pick.box) return undefined;
        const sp = this.box.frontSpeak(t, "inner", e, turn, working);
        return { pick, feed: sp.feed, at: this.clock.now(), front: sp };
      },
      latestTurn: () => this.kv.get<TurnRecord>(K.turn),
      scene: (name, args) => this.runCommand({ agent_name: "voice box", created: 0, role: "voice" }, name, args, "", { who: "voice box", agent: "voice box" }),
      pkgReady: async (id) => {
        const a = await this.available(), e = a.ok ? (a.result.packages as JsonObject[]).find((p) => p.id === id) : undefined;
        return !e?.installed ? "not_installed" : e.update ? "update" : null;
      },
      cards: async (skills) => {
        const a = await this.available(); // the skills that play the packages on this Molty, then the agent's
        return this.github.cards([...(a.ok ? (a.result.packages as JsonObject[]) : []).filter((e) => e.installed).flatMap((e) => (e.skills as string[]) ?? []), ...skills]);
      },
      jobStatus: async (job) => (await this.kv.get<JobRecord>(K.job(job)))?.status,
      doneJob: async (kind, by, result) => {
        const now = this.clock.now();
        const rec: JobRecord = { job: this.jobId(), kind, status: "done", created: now, updated: now, result, by };
        await this.kv.put(K.job(rec.job), rec);
        await this.activity.record(jobDraft(rec, by));
        return rec.job;
      },
      busy: () => !!this.audioJob || !!this.handoff,
      online: () => !!this.liveSocket(),
      agentSeq: () => this.agentSeq,
      thinking: () => this.thinking(),
      boxStall: () => !!this.boxSocket()?.getMeta()?.box?.stall,
    });
    this.box.onFrontReply = (stt, sp) => void this.ft.reply(stt, sp);
    this.box.onFrontSay = (t, sp) => void this.ft.say(t, sp);
    this.box.onFrontSession = (f) => void this.ft.session(f);
    this.box.onFrontManners = (f) => void this.ft.manners(f);
    this.box.onFrontKnown = (f) => void this.ft.known(f);
    this.box.onFrontShow = (f) => void this.ft.show(f);
    this.activity = new ActivityLog({ deviceId: this.deviceId, kv: this.kv, clock: this.clock, log: this.log });
    this.audioKeep = new AudioKeep(this.kv, this.clock);
    this.pairing = new Pairing({
      deviceId: this.deviceId,
      kv: this.kv,
      clock: this.clock,
      windowMs: this.t.pairWindowMs,
      textOnly: this.textOnly,
      e2eMode: this.e2eMode,
      deviceState: () => {
        const meta = this.liveSocket()?.getMeta();
        return { mode: meta?.mode, hasE2e: !!meta?.caps?.includes("e2e") };
      },
      prompt: () => {
        const sock = this.liveSocket();
        if (!sock) return undefined;
        return (frame) => {
          const meta = sock.getMeta()!;
          if (meta.retired) throw new Error("device offline");
          sock.setMeta({ ...meta, pairRequest: frame.req });
          sock.sendText(JSON.stringify(frame));
        };
      },
      sendConfirm: () => {
        const sock = this.liveSocket();
        if (!sock) return undefined;
        return (frame) => {
          const meta = sock.getMeta()!;
          if (meta.retired) throw new Error("device offline");
          sock.sendText(JSON.stringify(frame));
        };
      },
      record: (draft) => this.activity.record(draft),
      wait: (id, ms) => this.waitOn(this.pairWaiters, id, ms),
      notify: (id) => this.notify(this.pairWaiters, id),
      withPoll: (id, ms, run) => this.withPoll(id, ms, run),
      schedule: () => this.scheduleAlarm(),
      unpairBox: () => this.unpairBoxes("replaced by a newly paired voice box"),
      expireBox: (hash) => this.closeBoxes((m) => m.tok === hash, CLOSE_UNAUTHORIZED, "pairing expired"),
    });
    this.phraseCache = new PhraseCache(this.kv, () => this.clock.now());
    this.updatesCtl = new RoomUpdates({
      kv: this.kv,
      clock: this.clock,
      t: this.t,
      releases: this.releases,
      github: this.github,
      activity: this.activity,
      liveSocket: () => this.liveSocket(),
      agentAuth: (token) => this.agentAuth(token),
      who: (a) => this.who(a),
      ride: (a, out) => this.ride(a, out),
      sendCmd: (name, args, timeoutMs) => this.sendCmd(name, args, timeoutMs),
      startJob: (kind, args, audio, by) => this.startJob(kind, args, audio, by),
      runJob: (jobId, waitMs) => this.runJob(jobId, waitMs),
      setJob: (id, patch) => this.setJob(id, patch),
      finishJob: (id, patch) => this.finishJob(id, patch),
      notifyJob: (id) => this.notify(this.jobWaiters, id),
      enterScreenInFlight: () => {
        this.screenInFlight++;
      },
      leaveScreenInFlight: () => {
        this.screenInFlight--;
      },
      bumpScreenRev: () => {
        this.screenRev++;
      },
    });
    this.eventBus = new RoomEventBus({
      deviceId: this.deviceId,
      kv: this.kv,
      clock: this.clock,
      log: this.log,
      scheduler: this.scheduler,
      fetcher: this.fetcher,
      resolveHost: this.resolveHost,
      webhooksEnabled: this.webhooksEnabled,
      activity: this.activity,
      pairing: this.pairing,
      audioKeep: this.audioKeep,
      notifyInbox: () => this.notify(this.inboxWaiters, "inbox"),
      waitInbox: (ms, signal) => this.waitOn(this.inboxWaiters, "inbox", ms, signal),
      withPoll: (key, waitMs, run) => this.withPoll(key, waitMs, run),
      agentAuth: (token) => this.agentAuth(token),
      ride: (a, out) => this.ride(a, out),
      withFwNotice: (a, out) => this.withFwNotice(a, out),
    });
  }

  // =====================================================================
  // Device socket side
  // =====================================================================

  socketOpen(sock: DeviceSocket, ipHash?: string): void {
    const now = this.clock.now();
    sock.setMeta({ stage: "hello", opened: now, ...(ipHash ? { ipHash } : {}) });
    // Bound unauthenticated sockets: drop stale ones and keep at most 4 waiting.
    const waiting = this.host
      .sockets()
      .filter((s) => !s.same(sock) && s.getMeta()?.stage === "hello" && !s.getMeta()?.retired)
      .sort((a, b) => (a.getMeta()?.opened ?? 0) - (b.getMeta()?.opened ?? 0));
    for (const [i, s] of waiting.entries()) {
      const stale = now - (s.getMeta()?.opened ?? 0) > this.t.helloTimeoutMs;
      if (stale || waiting.length - i > 3) this.expireHello(s);
    }
    this.armHelloDeadline();
  }

  private expireHello(sock: DeviceSocket) {
    const meta = sock.getMeta();
    if (!meta || meta.retired) return;
    sock.setMeta({ ...meta, retired: true });
    sock.close(CLOSE_PROTOCOL, "hello timeout");
  }

  private armHelloDeadline() {
    this.clock.clearTimeout(this.helloTimer);
    const now = this.clock.now();
    let next = Infinity;
    for (const sock of this.host.sockets()) {
      const meta = sock.getMeta();
      if (meta?.stage !== "hello" || meta.retired) continue;
      const at = meta.opened + this.t.helloTimeoutMs;
      if (at <= now) this.expireHello(sock);
      else next = Math.min(next, at);
    }
    // A short in-memory timer keeps the object awake without writing to storage.
    if (next !== Infinity) this.helloTimer = this.clock.setTimeout(() => this.armHelloDeadline(), next - now);
  }

  async socketMessage(sock: DeviceSocket, data: string | Uint8Array): Promise<void> {
    const meta = sock.getMeta();
    if (!meta) return sock.close(CLOSE_PROTOCOL, "unknown socket");
    if (meta.retired) return;
    if (meta.stage === "voice") {
      if (this.textOnly) return sock.close(CLOSE_UNAUTHORIZED, VOICE_OFF);
      return this.voiceMessage(sock, meta, data);
    }
    if (meta.stage === "hello") {
      if (meta.authenticating) return;
      if (this.pendingHellos >= 4 || this.clock.now() - meta.opened >= this.t.helloTimeoutMs) return this.expireHello(sock);
      const frame = typeof data === "string" ? parseTextFrame(data) : undefined;
      if (!frame || frame.t !== "hello") return sock.close(CLOSE_PROTOCOL, "first frame must be hello");
      sock.setMeta({ ...meta, authenticating: true });
      this.pendingHellos++;
      const work = this.helloChain.then(() => this.onHello(sock, frame));
      this.helloChain = work.catch(() => {});
      try {
        await work;
      } finally {
        this.pendingHellos--;
        this.armHelloDeadline();
      }
      return;
    }
    if (typeof data !== "string") {
      if (meta.mode === "private") return;
      if (!this.textOnly) return this.onAudio(data);
      return;
    }
    const frame = parseTextFrame(data);
    if (!frame) return;
    // Replies consume an existing command or prompt. A forget retires its socket
    // immediately. Link rotations coalesce while a storage write is pending.
    switch (frame.t) {
      case "res":
        return this.onRes(frame);
      case "pair.offer":
        if (!meta.pairRequest || frame.req !== meta.pairRequest) return;
        return this.pairing.offer(frame);
      case "pair.result":
        if (!meta.pairRequest || frame.req !== meta.pairRequest) return;
        sock.setMeta({ ...meta, pairRequest: undefined, ...(frame.ok === true && frame.mode === "private" ? { mode: "private" as const } : {}) });
        if (frame.ok === true && frame.mode === "private") {
          const prevInfo = await this.kv.get<DevInfo>(K.devinfo);
          if (prevInfo) await this.kv.put<DevInfo>(K.devinfo, { ...prevInfo, mode: "private" });
        }
        return this.pairing.decide(frame);
      case "link_code":
        return this.announceLink(sock, frame.link_code);
      case "invite_id":
        return this.announceInvite(sock, frame.invite_id);
      case "slot.revoke":
        return this.revokeByKid(frame.kid);
      case "forget": {
        sock.setMeta({ ...meta, retired: true });
        const work = this.helloChain.then(() => this.pairing.exclusive(() => this.onForget(sock)));
        this.helloChain = work.catch(() => sock.close(1011, "retry revocation"));
        return this.helloChain;
      }
    }
    if (frame.t === "evt" && typeof frame.sealed === "string") {
      return this.onSealedEvt(frame);
    }
    if (frame.t === "evt" && isRecord(frame.data)) {
      if (frame.name === "link_code") return this.announceLink(sock, frame.data.link_code);
      if (this.isPendingTerminalJobEvent(frame.name, frame.data)) return this.onEvt(frame);
      if (frame.name === "update" && (await this.isPendingUpdateEvent(frame.data))) {
        if (sock.getMeta()?.retired) return;
        return this.onEvt(frame);
      }
    }
    if (this.textOnly) {
      const cur = sock.getMeta();
      if (!cur || cur.retired) return;
      const now = this.clock.now();
      const last = cur.frames ?? { at: now, left: 40 };
      const left = Math.min(40, last.left + Math.max(0, now - last.at) / 50);
      if (left < 1) return;
      sock.setMeta({ ...cur, frames: { at: now, left: left - 1 } });
    }
    switch (frame.t) {
      case "ping":
        sock.sendText(PONG_TEXT);
        return;
      case "pong":
        return;
      case "evt":
        return this.onEvt(frame);
      case "log":
        if (sock.getMeta()?.mode === "private") return;
        return this.activity.deviceLog(frame);
      default:
        return;
    }
  }

  /** Matches an in-flight job's terminal device event so a full frame budget never drops it. */
  private isPendingTerminalJobEvent(name: unknown, data: Record<string, unknown>): boolean {
    if (name === "answer") {
      const clean = agentEventData("answer", data);
      if (!clean) return false;
      const p = this.pendingAsks.get(clean.job as string);
      if (!p) return false;
      if (clean.index === null) return true;
      const index = clean.index as number;
      return index < p.options.length && (clean.label === null || clean.label === p.options[index]);
    }
    if (name === "pkg") return this.updatesCtl.isPendingPkgTerminal(data);
    return false;
  }

  /** Matches an in-flight update's forward phase transition or terminal outcome from stored state. */
  private isPendingUpdateEvent(data: Record<string, unknown>): Promise<boolean> {
    return this.updatesCtl.isPendingUpdateEvent(data);
  }

  private takeLinkCodeBudget(sock: DeviceSocket): boolean {
    if (!this.textOnly) return true;
    const meta = sock.getMeta();
    if (!meta || meta.retired) return false;
    const now = this.clock.now();
    const last = meta.linkCodes ?? { at: now, left: 4 };
    const left = Math.min(4, last.left + Math.max(0, now - last.at) / 15_000);
    if (left < 1) return false;
    sock.setMeta({ ...meta, linkCodes: { at: now, left: left - 1 } });
    return true;
  }

  private async announceLink(sock: DeviceSocket, code: unknown) {
    if (typeof code !== "string" || !LINK_CODE_RE.test(code)) return;
    const queued = this.linkAnnouncement;
    if (queued?.sock.same(sock)) {
      queued.code = code;
      queued.pending = true;
      return;
    }
    const latest = { sock, code, pending: true };
    this.linkAnnouncement = latest;
    try {
      while (latest.pending && this.linkAnnouncement === latest && !sock.getMeta()?.retired) {
        latest.pending = false;
        if (!this.takeLinkCodeBudget(sock)) break;
        await this.pairing.announce(latest.code);
      }
    } finally {
      if (this.linkAnnouncement === latest) this.linkAnnouncement = undefined;
    }
  }

  private async announceInvite(sock: DeviceSocket, inviteId: unknown) {
    if (typeof inviteId !== "string" || !INVITE_ID_RE.test(inviteId)) return;
    if (!this.takeLinkCodeBudget(sock)) return;
    await this.pairing.announceInvite(inviteId);
  }

  private async revokeByKid(kid: unknown) {
    if (typeof kid !== "string" || !KID_RE.test(kid)) return;
    const tokens = await this.kv.list<TokenRecord>("tok:");
    for (const [key, rec] of tokens) {
      if (rec.kid === kid) {
        await this.revokeToken({ rec, hash: key.slice(4) });
      }
    }
  }

  async burnInvite(inviteId: string): Promise<void> {
    if (!INVITE_ID_RE.test(inviteId)) return;
    await this.pairing.burnInvite(inviteId);
    const sock = this.liveSocket();
    if (sock) {
      try { sock.sendText(JSON.stringify({ t: "pair.burn", invite_id: inviteId })); }
      catch { /* socket closed */ }
    }
  }

  /** `code`: the WebSocket close code, when the host knows it. */
  socketClose(sock: DeviceSocket, code?: number): void {
    const stage = sock.getMeta()?.stage;
    const closed: JsonObject = code === undefined ? {} : { code };
    if (stage === "live") void this.activity.device("disconnect", closed);
    else if (stage === "voice" && sock.getMeta()?.box) void this.activity.record({ ts: this.clock.now(), kind: "voice_box", ev: "disconnect", data: closed });
    // A voice box that goes away fails its own requests at once (auto mode falls back, box mode fails).
    if (sock.getMeta()?.stage === "voice") {
      this.box.drop(sock);
      if (sock.getMeta()?.box?.front && !this.boxSocket()) void this.ft.end("box_gone");
      if (sock.getMeta()?.box) void this.rewarmPhrases(); // auto mode: the cloud's voice speaks now
      return;
    }
    if (stage !== "live" || sock.getMeta()?.retired) return;
    // The runtime may still list the closing socket; anything else live is a replacement.
    if (this.liveSocket(sock)) return;
    void this.ft.end("device_offline");
    this.dropInFlight("device_offline", !!sock.getMeta()?.caps?.includes(RESUME_CAP));
  }

  private liveSocket(except?: DeviceSocket): DeviceSocket | undefined {
    return this.host.sockets().find((s) => (!except || !s.same(except)) && s.getMeta()?.stage === "live" && !s.getMeta()?.retired);
  }

  private dropInFlight(error: string, resumable = false) {
    // the device is gone: no end frame will come — a trace tail ends now (its entry without tr)
    this.traceTail?.done();
    for (const [id, p] of this.pendingCmds) {
      this.clock.clearTimeout(p.timer);
      this.pendingCmds.delete(id);
      p.resolve(fail(error));
    }
    if (this.listenBuf && !this.listenBuf.ended) {
      if (resumable) this.holdListen(this.listenBuf);
      else this.loseListen(this.listenBuf);
    }
    if (resumable) for (const id of this.sayActive) void this.setJob(id, { status: "reconnecting" });
    // The device that showed the question is gone: nobody can answer it.
    for (const [job, p] of this.pendingAsks) {
      this.pendingAsks.delete(job);
      p.resolve({ index: null, label: null, reason: "offline" });
    }
    for (const [job, p] of this.pendingSealedAsks) {
      this.pendingSealedAsks.delete(job);
      p.resolve({ reason: "offline" });
    }
  }

  private loseListen(buf: ListenBuffer) {
    this.clock.clearTimeout(buf.holdTimer);
    buf.holdTimer = undefined;
    buf.ended = true;
    buf.lost = true; // the device went away mid-listen: an error, never "nobody spoke"
    buf.wake?.();
  }

  /** The device keeps recording through a drop: the listen waits for it to come back and resend. */
  private holdListen(buf: ListenBuffer) {
    this.clock.clearTimeout(buf.holdTimer);
    this.clock.clearTimeout(buf.gapTimer); // what the gap waits for comes after the resume
    buf.extend?.();
    buf.holdTimer = this.clock.setTimeout(() => {
      if (this.listenBuf === buf && !buf.ended) this.loseListen(buf);
    }, this.t.resumeWindowMs);
    void this.setJob(buf.job, { status: "reconnecting" });
  }

  /**
   * A device says hello: what it still holds (`resume`) meets what the relay waits for. Returns the
   * welcome's answer: `ok:false` makes the device drop that job; a listen's `next` is the first
   * frame the relay does not have (the device resends from there, also what died in its TCP buffers).
   */
  private settleResume(raw: unknown): JsonObject | undefined {
    const r = isRecord(raw) && typeof raw.job === "string" ? raw : undefined;
    const buf = this.listenBuf;
    let answer: JsonObject | undefined;
    if (r && r.kind === "listen" && buf && !buf.ended && buf.job === r.job) {
      this.clock.clearTimeout(buf.holdTimer);
      buf.holdTimer = undefined;
      buf.extend?.();
      void this.setJob(buf.job, { status: "running" });
      answer = { job: buf.job, ok: true, next: buf.order.next };
    } else if (r && r.kind === "say" && this.sayActive.has(r.job as string)) {
      const id = r.job as string;
      if (r.done === true) this.sayDone.get(id)?.();
      this.sayResumed.set(id, { next: typeof r.next === "number" ? r.next : undefined, done: r.done === true });
      this.sayWake.get(id)?.();
      void this.setJob(id, { status: "running" });
      answer = { job: id, ok: true };
    } else if (r) answer = { job: r.job as string, ok: false };
    // what the device did not name it no longer has: no need to wait out the window
    if (buf && buf.holdTimer !== undefined && !(answer?.ok && answer.job === buf.job)) this.loseListen(buf);
    for (const id of this.sayActive) {
      if (answer?.ok && answer.job === id) continue;
      this.sayResumed.set(id, {});
      this.sayWake.get(id)?.();
    }
    return answer;
  }

  private async onHello(sock: DeviceSocket, frame: Record<string, unknown>) {
    if (sock.getMeta()?.retired) return;
    const hello = parseHello(frame);
    if (!hello) return sock.close(CLOSE_PROTOCOL, "malformed hello");
    if (hello.id !== this.deviceId) return sock.close(CLOSE_UNAUTHORIZED, "device id mismatch");
    const key = b64Decode(hello.key);
    if (!key || key.byteLength < 16 || key.byteLength > 64) return sock.close(CLOSE_UNAUTHORIZED, "bad device key");
    const hash = await sha256Hex(key);
    const ownerHash = hello.owner_key && await sha256Hex(hello.owner_key);
    const record = await this.kv.get<DeviceRecord>(K.device);
    if (record && !safeEqual(record.key_hash, hash)) return sock.close(CLOSE_UNAUTHORIZED, "device key mismatch");
    if (sock.getMeta()?.retired) return;
    if (record?.forgotten) return sock.close(CLOSE_FORGOTTEN, "forgotten");
    if (!record) {
      const bound = this.deviceId.length === "molty-".length + BOUND_DEVICE_ID_HEX;
      if (!bound && this.requireBoundId) return sock.close(4403, "key-bound device id required");
      if (bound && this.deviceId !== `molty-${hash.slice(0, BOUND_DEVICE_ID_HEX)}`) {
        return sock.close(CLOSE_UNAUTHORIZED, "device id does not match key");
      }
    }
    if (!record && this.enroll && !(await this.enroll(sock.getMeta()?.ipHash ?? "unknown"))) {
      return sock.close(4429, "device enrollment paused");
    }
    if (sock.getMeta()?.retired) return;
    const { owner_hash: _, ...pinned } = record ?? { key_hash: hash, claimed_at: this.clock.now() };
    if (!record || record.owner_hash !== ownerHash) {
      await this.kv.put<DeviceRecord>(K.device, { ...pinned, room_id: this.deviceId, ...(ownerHash ? { owner_hash: ownerHash } : {}) });
    }
    if (!record) this.log("device claimed", { device: this.deviceId });
    const previous = this.liveSocket(sock);
    sock.setMeta({ stage: "live", opened: sock.getMeta()?.opened ?? this.clock.now(), fw: hello.fw, caps: hello.caps, board: hello.board, ...(hello.mode ? { mode: hello.mode } : {}), since: this.clock.now() });
    if (previous) {
      const resumable = !!previous.getMeta()?.caps?.includes(RESUME_CAP);
      previous.setMeta({ ...previous.getMeta()!, retired: true });
      previous.close(CLOSE_REPLACED, "replaced by a newer connection");
      this.dropInFlight("device_offline", resumable);
    }
    const isPrivate = hello.mode === "private";
    const resume = this.textOnly || isPrivate ? undefined : this.settleResume(frame.resume);
    if (hello.link_code && !isPrivate) await this.pairing.announce(hello.link_code);
    if (hello.invite_id) await this.pairing.announceInvite(hello.invite_id);
    await this.screenTo(reconnected); // what the device said while away is lost
    await this.kv.put<DevInfo>(K.devinfo, { fw: hello.fw ?? null, board: hello.board ?? null, caps: hello.caps ?? null, mode: hello.mode ?? null, at: this.clock.now() });
    // features: what this relay does for the device (listen_adopt: shake to talk, core/turns.ts);
    // now: the relay's clock (the device's time sync for log uploads); log: uploads welcome (core/activity.ts)
    sock.sendText(JSON.stringify({
      t: "welcome",
      features: this.textOnly || isPrivate ? [] : [LISTEN_ADOPT_FEATURE, RESUME_FEATURE],
      ...(resume ? { resume } : {}),
      now: this.clock.now(),
      ...(isPrivate ? {} : { log: { max_lines: ACTIVITY_LIMITS.deviceLinesAdvertised } }),
    }));
    await this.activity.device("connect", { fw: hello.fw ?? null, board: hello.board ?? null, ...(typeof frame.rssi === "number" ? { rssi: frame.rssi } : {}) });
    // Back from an update's reboot (or a reconnect during one): settle it by the version it runs.
    await this.settleUpdate(hello.fw ?? null);
    await this.pairing.purge();
    await this.scheduleAlarm();
  }

  private onRes(frame: Record<string, unknown>) {
    if (typeof frame.id !== "string") return;
    const pending = this.pendingCmds.get(frame.id);
    if (!pending) return;
    this.pendingCmds.delete(frame.id);
    this.clock.clearTimeout(pending.timer);
    if (frame.ok === true) {
      if (typeof frame.sealed === "string") {
        pending.resolve({
          ok: true,
          result: {
            sealed: frame.sealed,
            ...(frame.pending === true ? { pending: true } : {}),
          },
        });
        return;
      }
      pending.resolve({ ok: true, result: isRecord(frame.result) ? (frame.result as JsonObject) : {} });
    } else {
      const err = typeof frame.error === "string" && frame.error ? frame.error : "device_error";
      const sc = typeof frame.sc === "string" && B64URL_RE.test(frame.sc) && frame.sc.length === 22 ? frame.sc : undefined;
      pending.resolve(fail(err, undefined, sc ? { sc } : undefined));
    }
  }

  private async onSealedEvt(frame: Record<string, unknown>) {
    if (typeof frame.name !== "string" || frame.name.length === 0 || frame.name.length > 64) return;
    if (typeof frame.sealed !== "string" || frame.sealed.length === 0 || frame.sealed.length > MAX_SEALED_B64 || !B64URL_RE.test(frame.sealed)) return;
    if (typeof frame.kid !== "string" || !KID_RE.test(frame.kid)) return;
    const job = typeof frame.job === "string" && frame.job.length > 0 && frame.job.length <= 128 ? frame.job : undefined;
    // Resolve matching pending sealed ask (if any), verifying kid matches.
    if (frame.name === "answer" && job) {
      const p = this.pendingSealedAsks.get(job);
      if (p && p.kid === frame.kid) {
        this.pendingSealedAsks.delete(job);
        p.resolve({ sealed: frame.sealed });
      }
    }
    // Deliver ONLY to the token(s) matching kid, never to any other slot.
    let targetHash: string | undefined;
    for (const [key, tok] of await this.kv.list<TokenRecord>("tok:")) {
      if (!tok.role && tok.kid === frame.kid) {
        targetHash = key.slice(4);
        break;
      }
    }
    if (!targetHash) return;
    const data: JsonObject = { sealed: frame.sealed, ...(job ? { job } : {}) };
    await this.appendEvent(frame.name, data, true, targetHash);
    await this.activity.device(frame.name, { sealed_bytes: frame.sealed.length });
  }

  private async onEvt(frame: Record<string, unknown>) {
    if (typeof frame.name !== "string" || frame.name.length > 64) return;
    const data = isRecord(frame.data) ? frame.data : {};
    // Only public device events, and only the fields allowed in the inbox.
    if (PUBLIC_STATUS_EVENTS.has(frame.name)) {
      const clean = agentEventData(frame.name, data);
      if (clean) this.lastEvents.set(frame.name, { data: clean, at: this.clock.now() });
    }
    if (frame.name === "say.done" && typeof data.job === "string") {
      this.sayDone.get(data.job)?.();
      this.sayWake.get(data.job)?.(); // it may be late: the wait for a replacement socket ends here too
    }
    if (frame.name === "answer") return this.onAnswer(data); // its inbox event is appended when the ask job ends
    if (frame.name === "update") return this.onUpdateEvent(data); // relay-internal: drives the molty_update job
    if (frame.name === "pkg") return this.onPkgEvent(data); // relay-internal: ends the pkg.install job
    if (frame.name === "shake") return this.onShake(data); // may start the shake's listen job
    if (frame.name === CREATURE_EVENT) return this.onCreature(data); // kept; agents hear of a change
    if (frame.name === DND_EVENT) return this.onDnd(data); // kept; gates unprompted speech
    const clean = agentEventData(frame.name, data);
    // the screen follows the device before the event is counted: the inbox's rate cap never costs it a change
    if (clean && frame.name === SCENE_EVENT) await this.screenTo((s) => sceneChanged(s, clean, this.clock.now()));
    if (clean && frame.name === "tap" && typeof clean.spot === "string") await this.screenTo((s) => tapped(s, clean.spot as string, this.clock.now()));
    // a tap while not listening ends a front conversation
    if (frame.name === "tap" && this.ft.live && !this.listenBuf) await this.ft.end("tap");
    if (clean) await this.appendEvent(frame.name, clean);
    if (clean) await this.activity.device(frame.name, clean);
  }

  /**
   * Device `answer`: resolves the pending ask it names, once. Dropped unless the
   * shape is right (events.ts), the job is an ask still waiting here, the index
   * is within its options and the label (when sent) is exactly options[index].
   */
  private onAnswer(data: Record<string, unknown>) {
    const clean = agentEventData("answer", data);
    if (!clean) return;
    const job = clean.job as string;
    const p = this.pendingAsks.get(job);
    if (!p) return;
    let answer: AskAnswer;
    if (clean.index === null) {
      answer = { index: null, label: null, reason: clean.reason as "timeout" | "cancelled" };
    } else {
      const index = clean.index as number;
      if (index >= p.options.length) return;
      if (clean.label !== null && clean.label !== p.options[index]) return;
      answer = { index, label: p.options[index] };
    }
    this.pendingAsks.delete(job);
    p.resolve(answer);
  }

  /** Device `dnd` (on each welcome and each change): kept for the gate and status; a change is an event. */
  private async onDnd(data: Record<string, unknown>) {
    if (typeof data.on !== "boolean") return;
    if (((await this.kv.get<boolean>(K.dnd)) ?? false) === data.on) return;
    await this.kv.put<boolean>(K.dnd, data.on);
    if (data.on) await this.ft.end("do_not_disturb");
    await this.appendEvent(DND_EVENT, { on: data.on }, true);
  }

  /** Do not disturb is on (a device that reports it, `dnd` in caps): unprompted speech, listens and questions are refused. */
  private async disturbs(inReplyTo: string | undefined): Promise<ReturnType<typeof fail> | undefined> {
    if (inReplyTo !== undefined || !this.liveSocket()?.getMeta()?.caps?.includes(DND_CAP) || !(await this.kv.get<boolean>(K.dnd))) return undefined;
    return fail("do_not_disturb", "the human turned on do not disturb: speak, listen, ask or buzz only in reply to an utterance (in_reply_to)");
  }

  /** Device `creature` (on each welcome and each change): kept for utterances and status; a new one is an event. */
  private async onCreature(data: Record<string, unknown>) {
    const c = creatureData(data);
    if (!c) return;
    const prev = await this.kv.get<DeviceCreature>(K.creature);
    if (prev && JSON.stringify(prev) === JSON.stringify(c)) return;
    await this.kv.put<DeviceCreature>(K.creature, c);
    await this.appendEvent(CREATURE_EVENT, c as JsonObject, true);
  }

  /**
   * The utterance's `device` learns who Molty is now (its creature, when the device said), the skill's newest
   * version, and the scene the human was looking at when they began to speak (`since`), with the spot they last touched.
   */
  private async withDevice(data: JsonObject, since: number): Promise<JsonObject> {
    const c = await this.kv.get<DeviceCreature>(K.creature), skill = (await this.github.skill());
    if (c) (data.device as JsonObject).creature = c as JsonObject;
    if (skill) (data.device as JsonObject).skill = skill;
    const scene = sceneContext(await this.kv.get<Screen>(K.screen), since);
    if (scene) (data.device as JsonObject).scene = scene;
    return data;
  }

  /** The screen's record through one of core/screen.ts's steps; written only when the step changed it. */
  private screenTo(step: (s: Screen | undefined) => Screen | undefined): Promise<void> {
    return this.kv.update<Screen, void>(K.screen, (s) => {
      const next = step(s);
      return { next: next === s ? undefined : (next ?? null), result: undefined };
    });
  }

  /** What a command the device took did to its screen: a scene went up, was queued or cleared; text or another state took the screen. */
  private async screenAfter(name: string, args: JsonObject, result: JsonObject) {
    const now = this.clock.now();
    if (name === "scene.play" || name === "scene.queue") {
      // the ttl the device gave it, when it says
      const ttl = typeof result.ttl_s === "number" && result.ttl_s >= 1 && result.ttl_s <= MAX_SCENE_TTL_S ? result.ttl_s : (args.ttl_s as number);
      const play: Play = { pkg: args.pkg as string, layout: args.layout as string, params: args.params as JsonObject, ttl_s: ttl };
      await this.screenTo((s) => (name === "scene.play" ? played(play, now) : queued(s, play, now)));
    } else if (name === "scene.clear" || name === "show" || (name === "state" && typeof args.state === "string")) {
      await this.screenTo(() => undefined); // the firmware drops a scene when another state takes the screen, without a word
    } else if (name === "status" && this.liveSocket()?.getMeta()?.caps?.includes(SCENE_CAP)) {
      await this.screenTo((s) => deviceSaid(s, result.scene, now));
    }
  }

  /** The device's scene clock waits while Molty listens or speaks: the relay's waits with it. */
  private holdScreen(from: number, to: number) {
    return this.screenTo((s) => held(s, from, to));
  }

  private async onForget(sock: DeviceSocket) {
    // before any await: nothing in flight may write the forgotten device's activity or audio back
    for (const other of this.host.sockets()) {
      if (other.same(sock) || other.getMeta()?.stage !== "live") continue;
      other.setMeta({ ...other.getMeta()!, retired: true });
      other.close(CLOSE_REPLACED, "device being forgotten");
    }
    this.roomGen++;
    this.audioKeep.generation++;
    this.jobTraces.clear(); // (a trace tail ends with dropInFlight below: its entry is then void)
    await this.activity.stop(); // finish queued writes before wiping storage
    const record = await this.kv.get<DeviceRecord>(K.device);
    if (!record) return;
    const { owner_hash: _, ...pin } = record;
    const keys = ["room_id", K.link, K.invite, K.pairCurrent, K.evSeq, K.evRate, K.skillEv, K.origin,
      K.devinfo, K.upd, K.voiceCfg, K.vbox, K.vstat, K.turn, K.speech, K.lastAnswerer, K.creature, K.dnd, K.screen];
    for (const prefix of ["tok:", "pair:", "job:", "ev:", "cur:", "whq:", NOTES_PREFIX, ACTIVITY_PREFIX, AUDIO_PREFIX, ...PHRASE_PREFIXES]) {
      keys.push(...(await this.kv.list(prefix)).keys());
    }
    await this.kv.write({ [K.device]: { ...pin, forgotten: true } }, keys);
    this.updatesCtl.resetGate();
    for (const id of this.pairWaiters.keys()) this.notify(this.pairWaiters, id);
    // Its token is gone with the rest: so is the voice box.
    this.closeBoxes(() => true, CLOSE_UNAUTHORIZED, "device forgotten");
    this.log("device forgotten", { device: this.deviceId });
    this.dropInFlight("device_offline");
    try { sock.sendText(JSON.stringify({ t: "forgotten" })); }
    catch { /* a retry with the pinned key gets the same close code */ }
    sock.close(CLOSE_FORGOTTEN, "forgotten");
  }

  // =====================================================================
  // Device commands
  // =====================================================================

  /** The board's display font accepts ASCII. Fold at the wire so voice keeps its pronunciation. */
  private displayArgs(name: string, args: JsonObject): JsonObject {
    const fold = (text: string) => text.normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
      .replace(/[¿¡]/g, "").replace(/[^\x20-\x7e\n\t]/gu, "");
    if ((name === "show" || name === "say" || name === "say_text") && typeof args.text === "string") {
      return { ...args, text: fold(args.text) };
    }
    if (name === "ask") {
      return {
        ...args,
        ...(typeof args.title === "string" ? { title: fold(args.title) } : {}),
        ...(Array.isArray(args.options) ? { options: args.options.map((o) => typeof o === "string" ? fold(o) : o) } : {}),
      };
    }
    return args;
  }

  private sendCmd(name: string, args: JsonObject, timeoutMs = this.t.cmdTimeoutMs): Promise<Outcome<JsonObject>> {
    return this.sendRawCmd({ name, args: this.displayArgs(name, args) }, timeoutMs);
  }

  private sendRawCmd(payload: Record<string, unknown>, timeoutMs = this.t.cmdTimeoutMs): Promise<Outcome<JsonObject>> {
    const sock = this.liveSocket();
    if (!sock) return Promise.resolve(fail("device_offline"));
    if (this.pendingCmds.size >= 4) return Promise.resolve(fail("rate_limited", "Molty already has four commands in flight"));
    const id = `c${++this.cmdSeq}${b64urlEncode(randomBytes(3))}`;
    return new Promise((resolve) => {
      const timer = this.clock.setTimeout(() => {
        this.pendingCmds.delete(id);
        resolve(fail("device_timeout"));
      }, timeoutMs);
      this.pendingCmds.set(id, { resolve, timer });
      try {
        sock.sendText(JSON.stringify({ t: "cmd", id, ...payload }));
      } catch {
        this.clock.clearTimeout(timer);
        this.pendingCmds.delete(id);
        resolve(fail("device_offline"));
      }
    });
  }

  // =====================================================================
  // Agent API
  // =====================================================================

  private async auth(token: string): Promise<{ rec: TokenRecord; hash: string } | undefined> {
    if (typeof token !== "string" || !token.startsWith(`${this.deviceId}.`)) return undefined;
    const hash = await sha256Hex(token);
    const rec = await this.kv.get<TokenRecord>(K.token(hash));
    if (!rec) return undefined;
    if (!rec.claimed && await this.pairing.uncollected(token)) return undefined;
    return { rec, hash };
  }

  /** An AGENT token: every agent surface (commands, jobs, inbox, webhooks, updates) goes through here. */
  private async agentAuth(token: string): Promise<{ rec: TokenRecord; hash: string } | ReturnType<typeof fail>> {
    const a = await this.auth(token);
    if (!a) return fail("unauthorized");
    if (a.rec.role === "voice") return fail("forbidden", "this is a voice box token: it only opens the voice socket (GET /v1/voice), never agent calls");
    return a;
  }

  /** Activity attribution of an authenticated token. */
  private who(a: { rec: TokenRecord; hash: string }): Who {
    return { who: a.hash.slice(0, 16), agent: a.rec.agent_name, ...(isPrivateTokenRecord(a.rec) ? { private: true } : {}) };
  }

  /** Returns whether the caller token is a private (kid) token without logging or side effects. */
  async tokenInfo(token: string): Promise<TokenInfo | undefined> {
    const a = await this.auth(token);
    if (!a) return undefined;
    const m = this.liveSocket()?.getMeta();
    return {
      private: isPrivateTokenRecord(a.rec),
      ...(a.rec.kid ? { kid: a.rec.kid } : {}),
      ...(a.rec.role ? { role: a.rec.role } : {}),
      boardPrivate: m?.mode === "private",
      e2eMode: this.e2eMode,
      boardHasE2eCap: m?.caps?.includes("e2e"),
    };
  }

  private policyRefusal(agent: TokenRecord, surfaceClass: SurfaceClass, meta?: SocketMeta): ReturnType<typeof fail> | undefined {
    const m = meta ?? this.liveSocket()?.getMeta();
    const err = privateSurfaceRefusal(surfaceClass, {
      privateToken: isPrivateTokenRecord(agent),
      boardPrivate: m?.mode === "private",
      e2eMode: this.e2eMode,
      boardHasE2eCap: m?.caps?.includes("e2e"),
    });
    return err ? fail(err) : undefined;
  }

  /** Runs one agent call and records it in the activity log (agent tokens only; resolved first: a call may revoke it). */
  private async logged<T extends Outcome<any>>(
    token: string,
    op: string,
    validatedArgs: ValidatedActivityArgs | undefined,
    run: (setLoggedArgs: (args: ValidatedActivityArgs | undefined) => void) => Promise<T>,
    surfaceClass: SurfaceClass,
  ): Promise<T> {
    const t0 = this.clock.now();
    const a = await this.auth(token);
    if (!a || a.rec.role) return run(() => {});
    // Refuse private-token plaintext surfaces BEFORE any rate-limit write, logging, or storage.
    const refused = this.policyRefusal(a.rec, surfaceClass);
    if (refused) return refused as T;
    if (this.admitDevice && !(await this.admitDevice("agent"))) return fail("rate_limited") as T;
    if (op !== "wait" && op !== "events" && op !== "notes") {
      const admitted = await this.kv.update<TokenRecord, boolean>(K.token(a.hash), (cur) => {
        if (!cur) return { result: false };
        const last = cur.calls;
        const calls = !last || t0 - last.start >= 60000 ? { start: t0, count: 0 } : last;
        if (calls.count >= 60) return { result: false };
        return { next: { ...cur, claimed: true, calls: { ...calls, count: calls.count + 1 } }, result: true };
      });
      if (!admitted) return fail("rate_limited", "at most 60 commands per agent per minute") as T;
    }
    let loggedArgs: ValidatedActivityArgs | undefined = validatedArgs;
    const setLoggedArgs = (next: ValidatedActivityArgs | undefined) => {
      loggedArgs = next;
    };
    const waits = op === "talk" || op === "ask" || op === "update";
    const out = waits ? await this.withPoll(a.hash, this.t.talkBudgetMs, () => run(setLoggedArgs)) as T : await run(setLoggedArgs);
    if (!out.ok && out.error === "too_many_polls") return out;
    return this.activity.call(this.who(a), op, loggedArgs, t0, out);
  }

  /** Revokes the calling token, agent or voice box (a box's socket closes with it). */
  async revoke(token: string): Promise<Outcome> {
    const a = await this.auth(token);
    if (!a) return fail("unauthorized");
    return this.revokeToken(a);
  }

  private async revokeToken(a: { rec: TokenRecord; hash: string }): Promise<Outcome> {
    await this.activity.record({ ts: this.clock.now(), kind: "pair", ev: "revoked", ...this.who(a), ...(a.rec.role === "voice" ? { data: { role: "voice" } } : {}) });
    await this.kv.delete(K.token(a.hash));
    await this.kv.delete(K.cur(a.hash));
    await this.kv.delete(K.phrases(a.hash));
    await this.kv.delete(notesKey(a.hash));
    await this.dropDeliveries(a.hash);
    // its held draft goes with it (nobody would continue that opener)
    const held = this.openTurn?.drafts.get(a.hash);
    if (held) {
      this.openTurn!.drafts.delete(a.hash);
      held.prepared.feed.end();
    }
    if (a.rec.role === "voice") await this.forgetBox((m) => m.tok === a.hash, "voice box token revoked");
    return { ok: true, result: { revoked: true } };
  }

  async command(token: string, name: string, args: unknown): Promise<Outcome> {
    // the op is a known command name or "unknown_command": a caller-chosen string is never logged as an op
    const op =
      typeof name === "string" && ((COMMANDS as readonly string[]).includes(name) || name === "sc.get" || name === "unpair" || name === "ask")
        ? name
        : "unknown_command";
    const sealed = validateSealedCommand(name, args);
    const meta = sealed ? undefined : validatePrivateMetadataCommand(name, args);
    const surfaceClass: SurfaceClass = sealed ? "sealed" : meta ? "metadata-only" : "plaintext-content";
    const validatedArgs: ValidatedActivityArgs | undefined = sealed
      ? sealedActivityArgs(sealed.sealed.length)
      : meta
        ? metadataActivityArgs(meta)
        : undefined;
    return this.logged(token, op, validatedArgs, (setLoggedArgs) => this.commandNow(token, name, args, setLoggedArgs), surfaceClass);
  }

  private async commandNow(token: string, name: string, args: unknown, setLoggedArgs: (a: ValidatedActivityArgs | undefined) => void): Promise<Outcome> {
    const a = await this.agentAuth(token);
    if ("ok" in a) return a;
    return this.ride(a, await this.runCommand(a.rec, name, args, a.hash, this.who(a), setLoggedArgs));
  }

  private async runCommand(agent: TokenRecord, name: string, args: unknown, hash = "", by?: Who, setLoggedArgs?: (a: ValidatedActivityArgs | undefined) => void): Promise<Outcome> {
    if (isRecord(args) && typeof args.sealed === "string") {
      if (this.e2eMode === "off") return fail("unsupported", "E2E is disabled on this relay");
      if (Object.keys(args).some((k) => k !== "sealed")) {
        return fail("invalid_args", "sealed command accepts only sealed");
      }
      if (typeof name !== "string" || name.length === 0 || name.length > 64 || !/^[\x21-\x7e]+$/.test(name)) {
        return fail("invalid_args", "invalid command name");
      }
      if (args.sealed.length === 0 || args.sealed.length > MAX_SEALED_B64 || !B64URL_RE.test(args.sealed)) {
        return fail("bad_seal", "invalid sealed blob");
      }
      if (!this.liveSocket()) return fail("device_offline");
      return this.sendRawCmd({ name, sealed: args.sealed });
    }
    if (name === "sc.get") {
      if (this.e2eMode === "off") return fail("unsupported", "E2E is disabled on this relay");
      if (!isRecord(args) || Object.keys(args).length !== 2 || typeof args.kid !== "string" || !KID_RE.test(args.kid) ||
          typeof args.q !== "string" || args.q.length !== 22 || !B64URL_RE.test(args.q)) {
        return fail("invalid_args", "sc.get requires {kid, q}");
      }
      if (!this.liveSocket()) return fail("device_offline");
      return this.sendCmd("sc.get", { kid: args.kid, q: args.q });
    }
    const blocked = this.policyRefusal(agent, classifyCommand(name, args), this.liveSocket()?.getMeta());
    if (blocked) return blocked;
    let cmd;
    try {
      cmd = validateCommand(name, name === "say" && isRecord(args) ? await this.continued(args as JsonObject, "text", hash) : args);
    } catch (e) {
      if (e instanceof CommandError) return fail(e.code, e.message);
      throw e;
    }
    if (setLoggedArgs) {
      const wrappedState = cmd.name === "state" && isRecord(args) && Object.keys(args).length === 1 && Object.hasOwn(args, "state");
      const metaValidated = validatePrivateMetadataCommand(cmd.name, cmd.args);
      setLoggedArgs(metaValidated ? metadataActivityArgs(metaValidated) : legacyActivityArgs(wrappedState ? { state: cmd.args } : cmd.args));
    }
    const late = cmd.name === "say" ? await this.ft.lateAnswer("say", hash, by, cmd.in_reply_to, cmd.args.text as string, cmd.args.exact === true, isWorking(cmd.args.marks as SayMarks | undefined)) : undefined;
    if (late?.result.job) return late;
    // the human is talking: nothing that makes a sound or takes the screen (draft / react instead)
    if (HUSHED.includes(cmd.name) || (cmd.name === "state" && Object.keys(cmd.args).length > 0)) {
      const hush = this.humanSpeaking();
      if (hush) return hush;
    }
    if (cmd.name === "say" || cmd.name === "quick" || cmd.name === "listen" || cmd.name === "buzz") {
      const dnd = await this.disturbs(cmd.in_reply_to);
      if (dnd) return dnd;
    }
    if (cmd.name === "pkg.available") return this.available();
    if (cmd.name === "front") return this.ft.command(cmd.args);
    const live = this.liveSocket();
    if (!live) return fail("device_offline");
    if (cmd.name === "act") {
      // A gesture (cap `act`), gated like ask: older firmware is firmware_too_old, a device that
      // lists caps without it is unsupported. It never takes the screen: no screenRev / screenInFlight.
      const caps = live.getMeta()?.caps;
      if (!caps?.includes(FEATURES.act.cap)) {
        const old = await this.outdated("act", "molty_act");
        if (old) return old;
        if (caps) return fail("unsupported", "this Molty has no gestures (no `act` in its caps)");
      }
    }
    if ((cmd.name === "mood" && cmd.args.mood === WORKING_MOOD) || (cmd.name === "act" && WORKING_ACTIONS.includes(cmd.args.action as string))) {
      const caps = live.getMeta()?.caps;
      if (!caps?.includes(WORKING_CAP)) {
        const old = await this.outdated("working", "this");
        if (old) return old;
        return fail("unsupported", "this Molty has no working mood (no `working` in its caps)");
      }
    }
    if (cmd.name === "progress") {
      const caps = live.getMeta()?.caps;
      if (!caps?.includes(PROGRESS_CAP)) {
        const old = await this.outdated("progress", "molty_progress");
        if (old) return old;
        return fail("unsupported", "this Molty has no progress ring (no `progress` in its caps): update it");
      }
    }
    if (cmd.name.startsWith("pkg.") || cmd.name.startsWith("scene.")) {
      // packages and scenes (docs/PACKAGES.md): caps are the truth, a device without them is a clean 409
      const pkg = cmd.name.startsWith("pkg.");
      if (!live.getMeta()?.caps?.includes(pkg ? PKG_CAP : SCENE_CAP)) return fail("unsupported", `this Molty's firmware has no ${pkg ? "packages" : "scenes"} (no \`${pkg ? PKG_CAP : SCENE_CAP}\` in its caps): update it`);
      if (cmd.name === "pkg.install") return this.startJob("pkg", cmd.args, false, by);
    }
    if (cmd.name.startsWith("rhythm.") && !live.getMeta()?.caps?.includes(RHYTHM_CAP)) {
      return fail("unsupported", `this Molty's firmware has no beat player (no \`${RHYTHM_CAP}\` in its caps): update it, or it has no speaker`);
    }
    if (cmd.name.startsWith("wave.") && !live.getMeta()?.caps?.includes(WAVE_CAP)) {
      return fail("unsupported", `this Molty's firmware has no tone player (no \`${WAVE_CAP}\` in its caps): update it, or it has no speaker`);
    }
    if (cmd.name.startsWith("atlas.") && !live.getMeta()?.caps?.includes(ATLAS_CAP)) {
      return fail("unsupported", `this Molty's firmware has no sky atlas (no \`${ATLAS_CAP}\` in its caps): update it`);
    }
    if (cmd.name.startsWith("creature.") && !live.getMeta()?.caps?.includes(CREATURES_CAP)) {
      return fail("unsupported", `this Molty's firmware has no creature packages (no \`${CREATURES_CAP}\` in its caps): update it`);
    }
    if (cmd.name === "buzz" && live.getMeta()?.caps && !live.getMeta()!.caps!.includes(HAPTIC_CAP)) {
      return fail("no_motor", "this Molty has no vibration motor, or its firmware is too old to use it (no `haptic` in its caps)");
    }
    if (cmd.name === "gestures") {
      const caps = live.getMeta()?.caps;
      if (caps && !caps.includes(GESTURES_CAP)) return fail("unsupported", "this Molty's firmware has no gesture settings: update it");
    }
    if (cmd.name === "keep") return this.keep(hash, cmd.args, cmd.in_reply_to);
    if (cmd.name === "quick") {
      if (live.getMeta()?.caps && !live.getMeta()!.caps!.includes("say")) return fail("unsupported", "this device has no speaker");
      if (await this.voiceIsOff()) return { ok: true, result: { skipped: VOICE_OFF } };
      return this.quick(hash, by, cmd.args, cmd.in_reply_to);
    }
    if (cmd.job) {
      // A device that lists its caps and leaves say/listen out has no speaker/mic
      // (device/firmware/boards/): refuse before spending a TTS call. No caps = older firmware.
      const caps = live.getMeta()?.caps;
      if (caps && !caps.includes(cmd.name) && !this.textOnly) {
        return fail("unsupported", `this device has no ${cmd.name === "say" ? "speaker" : "microphone"}`);
      }
      if (cmd.name === "listen") {
        if (await this.voiceIsOff()) return fail(VOICE_OFF, "voice is off: Molty is text only and does not listen");
        const w = this.listenWindow(cmd.args.ms as number | undefined);
        if (!w.ok) return w;
      }
      if (cmd.name === "say") {
        // a human turn is open: the first answer claims it, other agents get turn_claimed (not audio_busy);
        // the claim is taken only once the say holds the audio lock (a refused say claims nothing)
        const pre = await this.claimCheck(hash, cmd.in_reply_to);
        if (!pre.ok) return pre;
        const called = this.clock.now();
        const sayArgs = cmd.client_timing ? { ...cmd.args, client_timing: cmd.client_timing } : cmd.args;
        // its own opener is playing: this say queues behind it and starts the moment it ends
        const after = this.followUpOf(hash);
        const started = await this.startJob("say", sayArgs, true, by, () => this.claimFor(hash, cmd.in_reply_to, called), { after, prepared: late?.prepared as Prepared });
        if (!started.ok) late?.prepared?.front?.cancel();
        if (started.ok && after) this.noteFollow(after, started.result.job as string);
        if (started.ok) this.ft.answerOf(hash, cmd.in_reply_to, started.result.job as string);
        return started;
      }
      return this.startJob(cmd.name as "say" | "listen", cmd.args, true, by);
    }
    let res: Outcome<JsonObject>;
    if (cmd.name === "mood" || cmd.name === "progress" || cmd.name === "scene.play") {
      // Counted only once the device took it: a refused mood (pairing prompt up, bad
      // state) must not silence the automatic thinking/idle that follows.
      this.screenInFlight++;
      try {
        res = await this.sendCmd(cmd.name, cmd.args);
      } finally {
        this.screenInFlight--;
      }
      if (res.ok) this.screenRev++;
    } else res = await this.sendCmd(cmd.name, cmd.args);
    if (res.ok) await this.screenAfter(cmd.name, cmd.args, res.result);
    // the agent is on it (a feeling, text, a gesture): Molty's own filler stands down
    if (res.ok && (cmd.name === "mood" || cmd.name === "progress" || cmd.name === "show" || cmd.name === "act" || cmd.name === "scene.play" || (cmd.name === "state" && Object.keys(cmd.args).length > 0))) this.agentSeq++;
    if (!res.ok || cmd.name !== "status") return res;
    const sock = this.liveSocket();
    const meta = sock?.getMeta();
    const events: JsonObject = {};
    for (const [k, v] of this.lastEvents) events[k] = { data: v.data as JsonObject, at: v.at };
    const firmware = firmwareBlock(await this.facts(), await this.releases.latest("wait"));
    return {
      ok: true,
      result: {
        ...res.result,
        relay: {
          api_version: API_VERSION,
          device_id: this.deviceId,
          online: !!sock,
          fw: meta?.fw ?? null,
          board: meta?.board ?? null,
          caps: meta?.caps ?? [],
          connected_since: meta?.since ?? null,
          // Who would speak now: the cloud provider, "box" (the owner's voice box), or voice_box_offline (box mode, no box).
          voice: await this.voiceName(),
          setup: await this.setupChoices(),
          // who Molty is now: the creature on screen, its look and moves (null: the firmware does not say)
          creature: ((await this.kv.get<DeviceCreature>(K.creature)) ?? null) as JsonObject | null,
          // the scene on screen, as on an utterance's device.scene (null: none is up, as far as the relay can tell)
          scene: sceneContext(await this.kv.get<Screen>(K.screen), this.clock.now()) ?? null,
          // the skill's newest version (skills/molty/CHANGES.md); null until GitHub has answered once
          skill: (await this.github.skill()) ?? null,
          // do not disturb: speak, listen, ask or buzz only in reply to an utterance (null: the firmware does not say)
          dnd: meta?.caps?.includes(DND_CAP) ? ((await this.kv.get<boolean>(K.dnd)) ?? false) : null,
          events,
          webhook: this.webhooksEnabled && agent.webhook ? (redactWebhook(agent.webhook) as JsonObject) : null,
          firmware: firmware as unknown as JsonObject,
        },
      },
    };
  }

  // ---------------- pairing ----------------

  pair(req: PairRequest): Promise<Outcome<PairResult>> {
    return this.pairing.pair(req);
  }

  // ---------------- jobs ----------------

  async job(token: string, jobId: string, waitMs: number): Promise<Outcome<JobView>> {
    const a = await this.agentAuth(token);
    if ("ok" in a) return a;
    const m = typeof jobId === "string" ? new RegExp(`^(${DEVICE_ID_PATTERN})\\.j_[A-Za-z0-9_-]{1,32}$`).exec(jobId) : null;
    if (!m || m[1] !== this.deviceId) return fail("not_found");
    const safeWaitMs = typeof waitMs === "number" && Number.isFinite(waitMs) ? Math.max(0, Math.min(Math.floor(waitMs), 60_000)) : 0;
    return this.logged(token, "wait", metadataActivityArgs({ wait_ms: safeWaitMs }), () => this.jobNow(token, jobId, safeWaitMs), REST_ROUTE_POLICY["GET /v1/jobs/:job"]);
  }

  private async jobNow(token: string, jobId: string, waitMs: number): Promise<Outcome<JobView>> {
    const a = await this.agentAuth(token);
    if ("ok" in a) return a;
    // Only the agent that started a job may read it (its result carries that agent's words).
    // Ownerless jobs (a shake's adopted listen) hold what every agent got in `utterance`.
    // Someone else's job answers not_found, the same as a job that never existed.
    if (typeof jobId === "string") {
      const rec = await this.kv.get<JobRecord>(K.job(jobId));
      if (rec?.by && rec.by.who !== this.who(a).who) return fail("not_found");
    }
    let out = await this.withPoll(a.hash, waitMs, () => this.runJob(jobId, waitMs));
    // A failed job is an error to every surface: nothing rides along on it.
    if (out.ok && out.result.status === "failed") return out;
    if (out.ok && out.result.status === "done" && (await this.collect(jobId))) out = await this.runJob(jobId, 0);
    return this.ride(a, out);
  }

  async talk(token: string, req: unknown): Promise<Outcome> {
    return this.logged(token, "talk", undefined, (setLoggedArgs) => this.talkNow(token, req, setLoggedArgs), REST_ROUTE_POLICY["POST /v1/devices/:id/talk"]);
  }

  private async talkNow(token: string, req: unknown, setLoggedArgs: (a: ValidatedActivityArgs | undefined) => void): Promise<Outcome> {
    const t0 = this.clock.now();
    const a = await this.agentAuth(token);
    if ("ok" in a) return a;
    const blocked = this.policyRefusal(a.rec, REST_ROUTE_POLICY["POST /v1/devices/:id/talk"], this.liveSocket()?.getMeta());
    if (blocked) return blocked;
    let args: TalkArgs;
    try {
      args = validateTalk(isRecord(req) ? await this.continued(req as JsonObject, "say", a.hash) : req);
    } catch (e) {
      if (e instanceof CommandError) return fail(e.code, e.message);
      throw e;
    }
    setLoggedArgs(legacyActivityArgs(args as unknown as JsonObject));
    const late = await this.ft.lateAnswer("talk", a.hash, this.who(a), args.in_reply_to, args.say, args.exact === true, isWorking(args.marks));
    let job = (late?.result.job as string) ?? "";
    if (!job) {
      const hush = this.humanSpeaking() ?? (await this.disturbs(args.in_reply_to));
      if (hush) return hush;
      const live = this.liveSocket();
      if (!live) return fail("device_offline");
      const caps = live.getMeta()?.caps;
      if (!this.textOnly && caps && args.say !== undefined && !caps.includes("say")) return fail("unsupported", "this device has no speaker");
      if (!this.textOnly && caps && args.listen && !caps.includes("listen")) return fail("unsupported", "this device has no microphone");
      if (!this.textOnly && args.listen) {
        const w = this.listenWindow(args.listen_ms);
        if (!w.ok) return w;
      }
      // a human turn is open: the first answer claims it, other agents get turn_claimed (not audio_busy);
      // the claim is taken only once the talk holds the audio lock (a refused talk claims nothing)
      const pre = await this.claimCheck(a.hash, args.in_reply_to);
      if (!pre.ok) return pre;
      await this.kv.put(K.lastAnswerer, a.hash); // a talk converses with the human: Molty's fillers are its own
      const after = this.followUpOf(a.hash);
      const started = await this.startJob("talk", args as unknown as JsonObject, true, this.who(a), () => this.claimFor(a.hash, args.in_reply_to, t0), { after, prepared: late?.prepared as Prepared });
      if (!started.ok) late?.prepared?.front?.cancel();
      if (!started.ok) return started;
      job = started.result.job as string;
      if (after) this.noteFollow(after, job);
      this.ft.answerOf(a.hash, args.in_reply_to, job);
    }
    return this.jobAnswer(a, "talk", job, t0, "still talking: call molty_wait {job} (REST: GET /v1/jobs/<job>?wait_s=8) for the result", late?.result);
  }

  /** A talk / ask's job within the talk budget, else 202 pending with `hint`. */
  private async jobAnswer(a: { rec: TokenRecord; hash: string }, kind: "talk" | "ask", job: string, t0: number, hint: string, extra?: JsonObject): Promise<Outcome> {
    let out = await this.runJob(job, Math.max(0, this.t.talkBudgetMs - (this.clock.now() - t0)));
    if (out.ok && out.result.status === "done" && (await this.collect(job))) out = await this.runJob(job, 0);
    if (!out.ok) return out;
    const v = out.result;
    if (v.status === "failed") {
      let extraDetails: JsonObject = { job };
      if (typeof v.detail === "string" && v.detail.startsWith("{")) {
        try {
          const parsed = JSON.parse(v.detail);
          if (isRecord(parsed)) extraDetails = { ...parsed, job };
        } catch { /* ignore */ }
      }
      return fail(v.error ?? "failed", `${kind} job ${job} failed`, extraDetails);
    }
    if (v.status === "done") return this.ride(a, { ok: true, result: { ...extra, ...(v.result ?? {}), job, status: "done" } });
    return this.ride(a, { ok: true, result: { job, status: "pending", state: v.status, hint, ...(typeof v.result?.ack === "string" ? { ack: v.result.ack } : {}), ...extra } });
  }

  async ask(token: string, req: unknown): Promise<Outcome> {
    const sealed = validateSealedAsk(req);
    const surfaceClass: SurfaceClass = sealed ? "sealed" : "plaintext-content";
    const validatedArgs: ValidatedActivityArgs | undefined = sealed
      ? sealedActivityArgs(sealed.sealed.length, sealed.timeout_s !== undefined ? { timeout_s: sealed.timeout_s } : undefined)
      : undefined;
    return this.logged(token, "ask", validatedArgs, (setLoggedArgs) => this.askNow(token, req, setLoggedArgs), surfaceClass);
  }

  private async askNow(token: string, req: unknown, setLoggedArgs: (a: ValidatedActivityArgs | undefined) => void): Promise<Outcome> {
    const t0 = this.clock.now();
    const a = await this.agentAuth(token);
    if ("ok" in a) return a;
    if (isRecord(req) && typeof req.sealed === "string") {
      if (this.e2eMode === "off") return fail("unsupported", "E2E is disabled on this relay");
      const keys = Object.keys(req);
      if (keys.some((k) => k !== "sealed" && k !== "timeout_s")) return fail("invalid_args", "sealed ask accepts only sealed and optional timeout_s");
      if (req.sealed.length === 0 || req.sealed.length > MAX_SEALED_B64 || !B64URL_RE.test(req.sealed)) {
        return fail("bad_seal", "invalid sealed blob");
      }
      let timeoutS = 60;
      if (req.timeout_s !== undefined) {
        if (typeof req.timeout_s !== "number" || !Number.isInteger(req.timeout_s) || req.timeout_s < 1 || req.timeout_s > 120) {
          return fail("invalid_args", "timeout_s must be an integer 1..120");
        }
        timeoutS = req.timeout_s;
      }
      if (!this.liveSocket()) return fail("device_offline");
      const evStart = (await this.kv.get<number>(K.evSeq)) ?? 0;
      const started = await this.startJob(
        "ask",
        { __sealed: true, sealed: req.sealed, timeout_s: timeoutS, owner_hash: a.hash, kid: a.rec.kid ?? "" },
        false,
        this.who(a),
      );
      if (!started.ok) return started;
      return this.jobAnswer(
        a,
        "ask",
        started.result.job as string,
        t0,
        "still waiting for the tap: call GET /v1/jobs/<job>?wait_s=8 until it is done",
        { events_since: eventId(evStart) },
      );
    }
    const blocked = this.policyRefusal(a.rec, classifyAsk(req), this.liveSocket()?.getMeta());
    if (blocked) return blocked;
    let args: AskArgs;
    try {
      args = validateAsk(req);
    } catch (e) {
      if (e instanceof CommandError) return fail(e.code, e.message);
      throw e;
    }
    setLoggedArgs(legacyActivityArgs(args as unknown as JsonObject));
    const hush = this.humanSpeaking() ?? (await this.disturbs(args.in_reply_to));
    if (hush) return hush;
    const live = this.liveSocket();
    if (!live) return fail("device_offline");
    // Firmware lists `ask` in caps only on boards with a touch screen. Caps say whether it can;
    // the version says why not: older firmware is firmware_too_old (an update unlocks it),
    // firmware that has ask but leaves it out is a board without touch (unsupported).
    const caps = live.getMeta()?.caps;
    if (!caps?.includes(FEATURES.ask.cap)) {
      const old = await this.outdated("ask", "molty_ask");
      if (old) return old;
      if (caps) return fail("unsupported", "this device has no touch screen for answers: use molty_talk instead");
    }
    if (!this.textOnly && caps && args.say !== undefined && !caps.includes("say")) return fail("unsupported", "this device has no speaker: ask without say, or show the question first");
    // Firmware before the question screen with a title (no ASK_TITLE_CAP) shows 8 characters a label and no title: a
    // longer label would be refused there, so say so here; a title is left out (the spoken question carries it).
    if (!caps?.includes(ASK_TITLE_CAP)) {
      const long = args.options.find((o) => o.length > LEGACY_ASK_LABEL);
      if (long !== undefined) return fail("firmware_too_old", `"${long}" is longer than this Molty's firmware shows (${LEGACY_ASK_LABEL} characters a label): shorten it, or ask your human to update Molty`);
      delete args.title;
    }
    // in_reply_to naming the open turn: traced (a `reply` entry), never claimed — an ask never takes the floor
    const turn = args.in_reply_to !== undefined ? await this.kv.get<TurnRecord>(K.turn) : undefined;
    const answers: JsonObject = turn && turn.id === args.in_reply_to ? { turn: { id: turn.id, at: turn.at }, called: t0 } : {};
    // Only the spoken part needs the speaker; waiting for the tap holds no audio lock.
    const started = await this.startJob("ask", { ...(args as unknown as JsonObject), ...answers }, args.say !== undefined, this.who(a));
    if (!started.ok) return started;
    return this.jobAnswer(a, "ask", started.result.job as string, t0, "still waiting for the tap: call molty_wait {job} (REST: GET /v1/jobs/<job>?wait_s=8) until it is done");
  }

  // ---------------- updates ----------------

  async updates(token: string): Promise<Outcome> {
    return this.logged(token, "updates", undefined, () => this.updatesCtl.updatesNow(token), REST_ROUTE_POLICY["GET /v1/devices/:id/updates"]);
  }

  async update(token: string, req: unknown): Promise<Outcome> {
    return this.logged(token, "update", undefined, () => this.updatesCtl.updateNow(token, req), classifyUpdate(req));
  }

  private runPkgInstall(id: string, args: JsonObject) {
    return this.updatesCtl.runPkgInstall(id, args);
  }

  private available(): Promise<Outcome> {
    return this.updatesCtl.available();
  }

  private onPkgEvent(data: Record<string, unknown>) {
    return this.updatesCtl.onPkgEvent(data);
  }

  private runUpdate(id: string, args: JsonObject) {
    return this.updatesCtl.runUpdate(id, args);
  }

  private checkUpdateDeadline(): Promise<void> {
    return this.updatesCtl.checkUpdateDeadline();
  }

  private onUpdateEvent(data: Record<string, unknown>) {
    return this.updatesCtl.onUpdateEvent(data);
  }

  private settleUpdate(fw: string | null) {
    return this.updatesCtl.settleUpdate(fw);
  }

  private async runJob(jobId: string, waitMs: number): Promise<Outcome<JobView>> {
    if (typeof jobId !== "string" || !jobId.startsWith(`${this.deviceId}.j_`)) return fail("not_found");
    const deadline = this.clock.now() + Math.max(0, Math.min(waitMs, JOB_WAIT_CAP_MS));
    for (;;) {
      const rec = await this.kv.get<JobRecord>(K.job(jobId));
      if (!rec) return fail("not_found");
      if (rec.kind === "update" && !TERMINAL.includes(rec.status)) {
        // Storage-driven (no in-memory task to lose): only its deadline ends it here.
        const u = await this.kv.get<UpdateRecord>(K.upd);
        if ((!u || u.job !== jobId) && !this.tasks.has(jobId)) {
          await this.finishJob(jobId, { status: "failed", error: "interrupted" });
          continue;
        }
        if (u && u.job === jobId && this.clock.now() >= u.deadline) {
          await this.checkUpdateDeadline();
          continue;
        }
      } else if (!TERMINAL.includes(rec.status) && !this.tasks.has(jobId)) {
        await this.finishJob(jobId, { status: "failed", error: "interrupted" });
        continue;
      }
      const remaining = deadline - this.clock.now();
      if (TERMINAL.includes(rec.status) || remaining <= 0) return { ok: true, result: viewOf(rec) };
      await this.waitOn(this.jobWaiters, jobId, remaining);
    }
  }

  /** `audio`: the job takes the one-at-a-time audio lock (an ask only while it speaks). */
  /**
   * `admit`: runs once the audio lock is held (taken synchronously with its check), before the
   * job exists; a failure releases the lock and is the call's answer, success adds args. A turn
   * claim goes here, so only an admitted say / talk ever claims the human's turn.
   *
   * `takeover`: the job holding the lock hands it straight to this one (a shake's listen to its
   * turn's opener: nothing can slip in between). `after`: when that job holds the lock, this one
   * queues behind it and gets the lock the moment it ends (an opener's follow-up; one at a time).
   * `prepared`: a say's speech whose synthesis already started (a draft's opener).
   * `lead`: this job is a lead-in (a draft's opener, a quick phrase, Molty's filler) owned by that
   * token hash (or RELAY_LEAD): once it holds the lock, its owner's follow-up may queue behind it.
   */
  private async startJob(
    kind: JobKind,
    args: JsonObject,
    audio = true,
    by?: Who,
    admit?: (id: string) => Promise<Outcome<JsonObject>>,
    opts: { takeover?: string; after?: string; prepared?: Prepared; lead?: string } = {},
  ): Promise<Outcome> {
    if (this.textOnly && (kind === "listen" || kind === "quick")) return fail(VOICE_OFF);
    if (this.tasks.size >= 4) return fail("rate_limited", "Molty already has four jobs in flight");
    const id = this.jobId();
    let ready: Promise<void> | undefined;
    if (audio && this.audioJob) {
      if (opts.takeover !== undefined && this.audioJob === opts.takeover) {
        this.takeLock(id, opts.lead);
        // what queued behind the old holder queues behind this one
        if (this.handoff?.after === opts.takeover) this.handoff.after = id;
      } else if (opts.after !== undefined && this.audioJob === opts.after && !this.handoff) {
        ready = new Promise<void>((go) => (this.handoff = { after: opts.after!, job: id, go, ...(opts.lead !== undefined ? { lead: opts.lead } : {}) }));
        // a front listen nobody spoke into yet yields to the answer
        const buf = this.listenBuf;
        if (buf?.job === opts.after && buf.front && !buf.speaking && !buf.ended) {
          buf.yielded = true;
          this.onTurnEnd(buf, "no_speech");
        }
      }
      // the running job's id is not disclosed: it may be another agent's
      else return fail("audio_busy", "another say / listen / talk is still running on Molty");
    } else if (audio) this.takeLock(id, opts.lead);
    this.tasks.add(id);
    if (admit) {
      let ok: Outcome<JsonObject>;
      try {
        ok = await admit(id);
      } catch (e) {
        ok = fail(errorCode(e));
      }
      if (!ok.ok) {
        this.tasks.delete(id);
        this.dropHandoff(id);
        this.releaseAudio(id);
        return ok;
      }
      args = { ...args, ...ok.result };
    }
    // anything an agent starts (a draft's opener too) means it is answering: Molty's own filler stands down
    if (by) this.agentSeq++;
    const now = this.clock.now();
    try {
      await this.kv.put<JobRecord>(K.job(id), { job: id, kind, status: "queued", created: now, updated: now, ...(by ? { by } : {}) });
    } catch (e) {
      this.tasks.delete(id);
      this.dropHandoff(id);
      this.releaseAudio(id);
      throw e;
    }
    if (opts.takeover === undefined) void this.purgeJobs(now); // an opener's path stays short: the next job purges
    const run =
      kind === "say"
        ? this.runSay(id, args, now, ready, opts.prepared)
        : kind === "listen"
          ? this.runListen(id, args, now)
          : kind === "ask"
            ? args.__sealed === true
              ? this.runSealedAsk(id, args.sealed as string, args.timeout_s as number, args.owner_hash as string, args.kid as string)
              : this.runAsk(id, args as unknown as AskArgs, now)
            : kind === "update"
              ? this.runUpdate(id, args)
              : kind === "quick"
                ? this.runQuick(id, args, now, ready)
                : kind === "pkg"
                  ? this.runPkgInstall(id, args)
                : this.runTalk(id, args as unknown as TalkArgs, now, ready, opts.prepared);
    run
      .catch((e: unknown) => this.finishJob(id, { status: "failed", error: errorCode(e) }))
      .finally(() => {
        this.tasks.delete(id);
        this.dropHandoff(id);
        this.releaseAudio(id);
      });
    return { ok: true, result: { job: id } };
  }

  /** `id` holds the audio lock now; a lead-in (`lead`: its owner) becomes the one its follow-up may queue behind. */
  private takeLock(id: string, lead?: string) {
    this.audioJob = id;
    this.lead = lead !== undefined ? { job: id, hash: lead } : undefined;
  }

  /** The audio lock of `id` ends: to the job queued behind it (startJob `after`), else free. */
  private releaseAudio(id: string) {
    if (this.audioJob !== id) return;
    const h = this.handoff;
    if (h && h.after === id) {
      this.handoff = undefined;
      this.takeLock(h.job, h.lead);
      h.go();
    } else {
      this.audioJob = undefined;
      this.lead = undefined;
    }
  }

  /** A queued job that will not run any more leaves the queue. */
  private dropHandoff(id: string) {
    if (this.handoff?.job === id) this.handoff = undefined;
  }

  /** The record as written, or undefined when there was none to change (missing or already ended). */
  private async setJob(id: string, patch: Partial<JobRecord>): Promise<JobRecord | undefined> {
    const rec = await this.kv.get<JobRecord>(K.job(id));
    if (!rec || TERMINAL.includes(rec.status)) return undefined;
    const next = { ...rec, ...patch, updated: this.clock.now() };
    await this.kv.put(K.job(id), next);
    return next;
  }

  private async finishJob(id: string, patch: Partial<JobRecord> & { status: "done" | "failed" }) {
    // a listen's turn trace goes with its activity entry (built now: everything is in, failures too)
    const jt = this.jobTraces.get(id);
    this.jobTraces.delete(id);
    const gen = this.roomGen;
    const ended = await this.setJob(id, patch);
    const entry = async () => {
      if (!ended || gen !== this.roomGen) return; // forgotten meanwhile: nothing is written back
      const traced = jt ? { trace: capTrace(jt.trace.build()), ...(jt.audio ? { audio: true } : {}) } : {};
      await this.activity.record(jobDraft({ ...ended, ...traced }, ended.by));
    };
    // the device's end frame still on its way (after the box's turn end): the agent gets the
    // result now; the entry follows once that frame's diagnostics are in (<= TRACE_TAIL_MS)
    if (!jt?.tail) await entry();
    if (this.opener?.job === id) this.opener.endedAt = this.clock.now();
    this.tasks.delete(id);
    this.releaseAudio(id);
    // Failed speech: the device may have taken the say (its answer lost, the audio never sent) and
    // would wait for frames with the creature hidden. Fire and forget; another job is a no-op there.
    if (patch.status === "failed" && ended && (ended.kind === "say" || ended.kind === "talk" || ended.kind === "quick") && this.liveSocket()?.getMeta()?.caps?.includes(SAY_CANCEL_CAP)) {
      void this.sendCmd("say_cancel", { job: id }).then((c) => {
        if (!c.ok) this.log("say_cancel failed", { device: this.deviceId, job: id, error: c.error });
      });
    }
    this.notify(this.jobWaiters, id);
    if (jt?.tail) {
      await jt.tail;
      await entry();
    }
  }

  private async purgeJobs(now: number) {
    for (const [key, rec] of await this.kv.list<JobRecord>("job:")) {
      if (now - rec.created > this.t.jobTtlMs && !this.tasks.has(rec.job)) await this.kv.delete(key);
    }
  }

  /** Stage timings are returned in job results and logged, so real-device latency can be read after deploy. */
  private logTimings(id: string, kind: JobKind, timings: JsonObject) {
    this.log("job timings", { device: this.deviceId, job: id, kind, ...timings });
  }

  /**
   * `ready`: the job is queued behind its owner's opener (startJob `after`): its speech is
   * synthesised NOW and it plays the moment the opener ends. `prepared`: already synthesising.
   */
  private async runSay(id: string, args: JsonObject, created: number, ready?: Promise<void>, prepared?: Prepared) {
    const text = args.text as string;
    const voice = typeof args.voice === "string" ? args.voice : undefined;
    const pre = prepared ?? (ready && !(await this.voiceIsOff()) ? await this.prepareSpeech(text, voice) : undefined);
    if (ready) await ready;
    // a front reply waits for the listen's end (FRONT.deviceFreeMs)
    const tail = this.traceTail;
    if (tail && tail.buf.job === args.front_reply) await Promise.race([tail.over, sleep(this.clock, FRONT.deviceFreeMs)]);
    // prepared speech (an opener) goes to the device at once; the "running" write lands meanwhile
    const running = this.setJob(id, { status: "running" });
    if (!prepared) await running;
    const sp = pre && "pick" in pre ? pre.front : undefined;
    const fronted = !!sp;
    const replyOf = typeof args.front_reply === "string" ? args.front_reply : undefined;
    // a lead-in (a draft's opener, first words, the closing) hands the speaker on only once the
    // device has played all of it (say.done): a say sent before that finds the device busy (the front too)
    const r = pre && !("pick" in pre) ? pre : await this.speak(id, text, voice, args.opener === true || args.first_words === true || fronted, args.marks as SayMarks | undefined, pre);
    await running;
    const line = this.line?.job === id ? this.line : undefined;
    if (line) {
      line.ended = true;
      line.stop ??= line.words.length;
      if (r.ok && r.ms > 1500 && line.stop >= 3) this.lineWpm = Math.round((line.stop * 60000) / r.ms);
    }
    if (!r.ok) {
      await this.finishJob(id, absorbedOr(sp, r.error));
      if (fronted) this.ft.spoke(replyOf, sp);
      return;
    }
    const said = r.said ?? text;
    await this.noteSaid(line ? line.words.slice(0, line.stop).join(" ") : said);
    // first words with nothing queued behind them: the agent is on it. Kept to a word: Molty pauses
    // there with a thinking sound (the agent's words follow it); otherwise back to thinking
    if (args.first_words === true && this.handoff?.after !== id && this.screenInFlight === 0 && this.pendingAsks.size === 0) {
      const pause = line?.keep !== undefined && !line.replied ? builtin(OPENER.pause) : undefined;
      const paused = pause && (await this.startJob("quick", { id: pause.id, text: pause.text }, true, undefined, undefined, { takeover: id, lead: RELAY_LEAD })).ok;
      if (!paused) this.thinking();
    }
    const timings: JsonObject = { queue: r.start - created, ...r.timings, total: this.clock.now() - created };
    if (isRecord(args.turn)) timings.turn = this.answerTimings(args, r.start + (r.timings.first_audio as number));
    if (isRecord(args.client_timing)) timings.client = args.client_timing;
    this.logTimings(id, "say", timings);
    await this.finishJob(id, { status: "done", result: { ms: r.ms, text: said, ...(fronted && !replyOf ? voiced(sp, said) : {}), timings } });
    await this.replyTrace(id, "say", args, timings);
    if (fronted) {
      if (isRecord(args.turn) && typeof args.turn.id === "string") this.ft.answered(args.turn.id, args.called as number, r.start + ((r.timings.first_audio as number) ?? 0));
      this.ft.spoke(replyOf, sp, r.start + ((r.timings.first_audio as number) ?? 0));
    }
  }

  private async runListen(id: string, args: JsonObject, created: number) {
    const { ms, trigger, ...listenArgs } = args;
    let r: ListenResult | undefined;
    // before the turn ends (an opener, the utterance): whatever an agent does in answer stands the filler down
    let seq = this.agentSeq;
    try {
      await this.setJob(id, { status: "running" });
      r = await this.record(id, ms as number | undefined, listenArgs);
      seq = this.agentSeq;
    } finally {
      // a shake's turn ends with its listen, however that ends: drafts settle, the utterance goes
      // out, and agents may speak again (never left human_speaking by a throw)
      if (trigger === "shake" || trigger === "front") await this.endTurn(id, r?.ok ? r : undefined, trigger);
      else if (r?.ok) await this.noteHeard(r);
      this.ft.listened(r, trigger === "front", id);
    }
    if (!r.ok) return this.finishJob(id, { status: "failed", error: r.error });
    const timings: JsonObject = { queue: r.start - created, ...r.timings, total: this.clock.now() - created };
    this.logTimings(id, "listen", timings);
    const extra: JsonObject = r.speech_ms !== undefined ? { speech_ms: r.speech_ms } : {};
    const f = r.front && !trigger ? await this.ft.said(id, r.text) : undefined; // an agent's front listen: what the front said, as a talk's result has it
    await this.finishJob(id, { status: "done", result: { text: r.text, duration_ms: r.duration_ms, peak: r.peak, rms: r.rms, reason: r.reason, ...extra, ...(f ? { front: f } : {}), timings } });
    // shake to talk: every agent got the utterance; nobody answers in time → Molty fills itself
    // (only when some agent is paired to answer at all; a draft's opener already answered)
    if (trigger === "shake" && !r.front && this.opener?.turn !== id && [...(await this.kv.list<TokenRecord>("tok:")).values()].some((t) => t.role !== "voice")) this.armFiller(id, r, seq);
  }

  /**
   * An agent read a done job: its words are the agent's now, unless the fallback claimed them
   * first. Then wait for the marker; true means read the job again, so the agent sees `delivered_as`.
   */
  private async collect(id: string): Promise<boolean> {
    if (this.uncollected.delete(id)) return false;
    const marked = this.delivering.get(id);
    if (!marked) return false;
    await marked;
    return true;
  }

  /**
   * A talk's listen heard the human and nobody read the result (the agent's run ended on `pending`):
   * their words go out as a normal `utterance`, a new turn. The job says so, for an agent that reads it after all.
   */
  private async deliverUncollected(id: string, r: Extract<ListenResult, { ok: true }>, gen: number) {
    if (!this.uncollected.delete(id) || gen !== this.roomGen) return;
    // the job has ended (setJob refuses): only this marker is added to its result
    const marked = (async () => {
      const rec = await this.kv.get<JobRecord>(K.job(id));
      if (rec) await this.kv.put(K.job(id), { ...rec, result: { ...(rec.result ?? {}), delivered_as: "utterance", turn_id: id } });
    })();
    this.delivering.set(id, marked);
    await marked;
    // long enough for a read that began before the marker to come back and look again
    this.clock.setTimeout(() => this.delivering.delete(id), this.t.collectGraceMs);
    const text = r.text.trim();
    await this.kv.put<TurnRecord>(K.turn, { id, at: this.clock.now() });
    const data = utteranceData({
      turn_id: id,
      text,
      reason: r.reason,
      speech_ms: r.speech_ms ?? r.duration_ms,
      stt_ms: (r.timings.stt as number) ?? 0,
      trigger: "talk",
      caps: this.liveSocket()?.getMeta()?.caps ?? [],
      ack: r.ack,
      voice: await this.voiceName(),
    });
    if (r.opener) Object.assign(data, { opener: r.opener, opener_wpm: this.lineWpm });
    if (r.language) Object.assign(data, { language: r.language });
    await this.appendEvent(UTTERANCE_EVENT, await this.withDevice(data, r.start), true);
    await this.activity.record({ ts: this.clock.now(), kind: "device", ev: "utterance", job: id, data: { text: text.slice(0, 500), reason: r.reason, trigger: "talk", words: words(text).length } });
  }

  /** say (optional) then listen, one job holding the audio lock across both, so nothing slips in between. `ready`: as runSay. */
  private async runTalk(id: string, args: TalkArgs, created: number, ready?: Promise<void>, front?: Prepared) {
    const off = await this.voiceIsOff();
    const pre = front ?? (ready && args.say !== undefined && !off ? await this.prepareSpeech(args.say, args.voice) : undefined);
    if (ready) await ready;
    await this.setJob(id, { status: "running" });
    const reply = args as unknown as JsonObject; // talk() adds {turn, called} when it answers a human turn
    let heard: Extract<ListenResult, { ok: true }> | undefined;
    const ms: JsonObject = {};
    const timings: JsonObject = { queue: this.clock.now() - created };
    const result: JsonObject = {};
    if (args.say !== undefined) {
      // The device's say.done is required before the mic opens (it must not record its own
      // voice); none within playback + sayDoneGraceMs fails the turn with playback_timeout.
      const s = pre && !("pick" in pre) ? pre : await this.speak(id, args.say, args.voice, true, args.marks, pre);
      if (!s.ok) {
        await this.finishJob(id, absorbedOr(front?.front, s.error));
        return front && this.ft.spoke(undefined, front.front);
      }
      result.said = s.said ?? args.say;
      if (front) Object.assign(result, voiced(front.front, s.said));
      await this.noteSaid(s.said ?? args.say);
      ms.tts_first_audio = (s.timings.first_audio as number) ?? 0;
      ms.speech = (s.timings.play as number) ?? 0;
      timings.say = s.timings;
      if (reply.turn) timings.turn = this.answerTimings(reply, s.start + (ms.tts_first_audio as number));
      if (front && isRecord(reply.turn) && typeof reply.turn.id === "string") this.ft.answered(reply.turn.id, reply.called as number, s.start + (ms.tts_first_audio as number));
    } else if (reply.turn) timings.turn = this.answerTimings(reply);
    if (args.client_timing) timings.client = args.client_timing;
    // the human turn this talk answers, in that turn's trace (an `ev:"reply"` entry), once the say is over
    if (reply.turn) await this.replyTrace(id, "talk", reply, timings);
    // the front listens next
    if (args.listen && !off && !front) {
      const l = await this.record(id, args.listen_ms, { ...args.vad, ...(args.ring_color !== undefined ? { ring_color: args.ring_color } : {}), ...(args.ack !== undefined ? { ack: args.ack } : {}) });
      if (!l.ok) return this.finishJob(id, { status: "failed", error: l.error });
      this.ft.listened(l, false, id);
      heard = l;
      Object.assign(result, { heard: l.text, reason: l.reason, duration_ms: l.duration_ms, peak: l.peak, rms: l.rms, ...(l.language ? { language: l.language } : {}) });
      if (l.speech_ms !== undefined) result.speech_ms = l.speech_ms;
      // the front answered already: no first words, no filler
      if (l.front) {
        const f = await this.ft.said(id, l.text);
        if (f) result.front = f;
      }
      const first = l.front ? undefined : await this.firstWords(id, l);
      if (first) {
        Object.assign(result, { opener: first, opener_wpm: this.lineWpm });
        l.opener = first;
      }
      const fill = l.front ? undefined : this.fillerIn(l);
      if (fill !== undefined) result.filler_in_ms = fill;
      await this.noteHeard(l);
      // the conversation goes on: the next answer is timed from these words, whatever turn id it names
      if (reply.turn && l.text.trim()) {
        const turnId = (reply.turn as { id: string }).id;
        const at = this.clock.now();
        await this.kv.update<TurnRecord, void>(K.turn, (cur) => (cur?.id === turnId ? { next: { ...cur, heard_at: at }, result: undefined } : { result: undefined }));
      }
      ms.listen = (l.timings.record as number) ?? 0;
      ms.stt = (l.timings.stt as number) ?? 0;
      timings.listen = l.timings;
    } else {
      result.reason = off ? VOICE_OFF : "spoken";
    }
    ms.total = this.clock.now() - created;
    timings.total = ms.total;
    this.logTimings(id, "talk", timings);
    const seq = this.agentSeq; // before the agent has the result: its next call stands the filler down
    // before the job ends: a waiting talk / wait collects it while finishJob wakes them
    if (heard?.text.trim()) this.uncollected.add(id);
    await this.finishJob(id, { status: "done", result: { ...result, ms, timings } });
    // the human spoke: the agent now thinks; nothing from it in time → Molty fills itself
    if (heard && !heard.front) this.armFiller(id, heard, seq);
    if (front) this.ft.spoke(undefined, front.front, undefined, !!args.listen);
    if (this.uncollected.has(id)) {
      const gen = this.roomGen;
      const words = heard!;
      this.clock.setTimeout(() => void this.deliverUncollected(id, words, gen), this.t.collectGraceMs);
    }
  }

  /**
   * say (optional, until the device's say.done, as talk) then `cmd ask {job, options,
   * colors, timeout_ms}`, then wait for the device's `answer`. The audio lock is released
   * once the speech is over. Every way it ends that reaches the device is a done
   * job: a tap, or answer:null with reason timeout / cancelled (any later command
   * replaced it on the device) / offline. Each end is also one `answer` inbox event.
   */
  private async runSealedAsk(id: string, sealed: string, timeoutS: number, ownerHash: string, kid: string) {
    await this.setJob(id, { status: "running" });
    let settle!: (a: { sealed?: string; reason?: string }) => void;
    let ended: { sealed?: string; reason?: string } | undefined;
    const answered = new Promise<{ sealed?: string; reason?: string }>((resolve) => (settle = (a) => resolve((ended ??= a))));
    this.pendingSealedAsks.set(id, { kid, ownerHash, resolve: settle });
    let ack: string | undefined;
    try {
      const res = await this.sendRawCmd({ name: "ask", sealed, job: id });
      if (!res.ok) {
        if (!ended) {
          if (res.error !== "device_offline" && res.error !== "device_timeout") {
            return this.finishJob(id, { status: "failed", error: res.error, ...(res.details ? { detail: JSON.stringify(res.details) } : {}) });
          }
          if (res.error === "device_offline") settle({ reason: "offline" });
        }
      } else if (typeof res.result.sealed === "string") {
        if (res.result.pending !== true) {
          // Device returned a terminal sealed result (e.g. replay / invalid_args / busy) without opening a prompt.
          return this.finishJob(id, { status: "done", result: { sealed: res.result.sealed } });
        }
        ack = res.result.sealed;
        await this.setJob(id, { result: { ack } });
      }
      const timer = this.clock.setTimeout(() => settle({ reason: "timeout" }), timeoutS * 1000 + this.t.askGraceMs);
      const ans = await answered;
      this.clock.clearTimeout(timer);
      const out: JsonObject = {
        ...(ack ? { ack } : {}),
        ...(ans.sealed ? { sealed: ans.sealed } : {}),
        ...(ans.reason ? { reason: ans.reason } : {}),
      };
      await this.finishJob(id, { status: "done", result: out });
    } finally {
      this.pendingSealedAsks.delete(id);
    }
  }

  private async runAsk(id: string, args: AskArgs, created: number) {
    await this.setJob(id, { status: "running" });
    const ms: JsonObject = {};
    const timings: JsonObject = { queue: this.clock.now() - created };
    const result: JsonObject = {};
    let firstAudioAt: number | undefined;
    if (args.say !== undefined) {
      const s = await this.speak(id, args.say, args.voice, true, args.marks);
      this.releaseAudio(id);
      if (s.ok) firstAudioAt = s.start + ((s.timings.first_audio as number) ?? 0);
      if (!s.ok) return this.finishJob(id, { status: "failed", error: s.error });
      result.said = args.say;
      ms.tts_first_audio = (s.timings.first_audio as number) ?? 0;
      ms.speech = (s.timings.play as number) ?? 0;
      timings.say = s.timings;
    }
    // a question answering the human's turn (in_reply_to): in that turn's trace, once its say is over
    const reply = args as unknown as JsonObject;
    if (isRecord(reply.turn)) {
      timings.turn = this.answerTimings(reply, firstAudioAt);
      if (args.client_timing) timings.client = args.client_timing;
      await this.replyTrace(id, "ask", reply, timings);
    }
    const tAsk = this.clock.now();
    let settle!: (a: AskAnswer) => void;
    /** The first end accepted for this ask (a device `answer` may come before the cmd's `res`). */
    let ended: AskAnswer | undefined;
    const answered = new Promise<AskAnswer>((resolve) => (settle = (a) => resolve((ended ??= a))));
    // Registered before the cmd goes out: an answer may overtake the cmd's `res`.
    this.pendingAsks.set(id, { options: args.options, resolve: settle });
    let answer: AskAnswer;
    let tAck = tAsk;
    try {
      // The question takes the screen: no automatic mood (an older listen's) may overtake it.
      this.screenInFlight++;
      let res: Outcome<JsonObject>;
      try {
        // colors rides along always: firmware without button colours ignores the field.
        res = await this.sendCmd("ask", { job: id, options: args.options, colors: args.colors, ...(args.title !== undefined ? { title: args.title } : {}), timeout_ms: args.timeout_s * 1000 });
      } finally {
        this.screenInFlight--;
      }
      if (res.ok || res.error === "device_timeout" || ended) this.screenRev++;
      // A failed ack loses nothing the device already settled: an accepted answer stands. A missing
      // ack (device_timeout) is "delivery unknown": the question may be on screen, so keep waiting for
      // its answer until the ask's own deadline below (no answer by then: timeout).
      if (!res.ok && !ended && res.error !== "device_timeout") {
        if (res.error !== "device_offline") return this.finishJob(id, { status: "failed", error: res.error });
        settle({ index: null, label: null, reason: "offline" });
      }
      tAck = this.clock.now();
      // The device times out at timeout_ms and says so; this only covers a device that never does.
      const timer = this.clock.setTimeout(() => settle({ index: null, label: null, reason: "timeout" }), args.timeout_s * 1000 + this.t.askGraceMs);
      answer = await answered;
      this.clock.clearTimeout(timer);
    } finally {
      this.pendingAsks.delete(id);
    }
    const tEnd = this.clock.now();
    Object.assign(result, { answer: answer.label, index: answer.index });
    if (answer.reason) result.reason = answer.reason;
    ms.answer = tEnd - tAsk;
    ms.total = tEnd - created;
    timings.ask = { cmd: tAck - tAsk, wait: tEnd - tAck };
    timings.total = ms.total;
    if (args.client_timing) timings.client ??= args.client_timing;
    this.logTimings(id, "ask", timings);
    // Inbox first, then the result: the asking call's own ride-along reliably carries it (marked read).
    // Answers are agent-driven (one per ask), so they bypass the device event rate cap.
    const ev: JsonObject = { job: id, index: answer.index, label: answer.label };
    if (answer.reason) ev.reason = answer.reason;
    await this.appendEvent("answer", ev, true);
    await this.finishJob(id, { status: "done", result: { ...result, ms, timings } });
  }

  /**
   * TTS -> device, streamed: segments are synthesised in order with lookahead
   * (core/speech.ts) and their PCM is framed and paced to the device as soon as
   * it exists, so playback starts after the FIRST segment's synthesis, not the
   * whole text's. Wire format and pacing are unchanged: `cmd say` first, then
   * `s=job` pcm16 frames of `sayChunkSamples` (a shorter frame only when the
   * device would otherwise run dry, or at the end), `sayLeadFrames` ahead of
   * real time, `end:true` on the last (a header-only end frame when synthesis
   * finished after the last audio frame left). With the voice box `cmd say` goes
   * out with the request (its round trip overlaps the synthesis) and a TTS failure
   * before any audio closes that stream at once; with any other provider the
   * device is only told once the first audio exists, so such a failure never
   * touches it.
   */
  /**
   * speakNow, and the cues the device must not get: `[working]` waits for the say's real end
   * (say.done), then becomes the mood, so the say's own "back to idle" cannot undo it; the
   * working gestures go only to firmware that has them.
   */
  private async speak(id: string, text: string, voice: string | undefined, untilDone: boolean, marks?: SayMarks, prepared?: Prepared) {
    const working = !!this.liveSocket()?.getMeta()?.caps?.includes(WORKING_CAP);
    const wantsWork = !!marks?.some((m) => m[1] === WORKING_MOOD);
    const kept = marks?.filter((m) => m[1] !== WORKING_MOOD && (working || !WORKING_ACTIONS.includes(m[1])));
    const rev = this.screenRev;
    const r = (await this.voiceIsOff()) ? await this.showInstead(text) : await this.speakNow(id, text, voice, untilDone || wantsWork, kept, prepared);
    if (r.ok && r.ms > 0) {
      // a scene's clock waited for this answer since the human's words (heardAt), and waits while it plays
      const from = this.heardAt === undefined ? r.start : Math.min(r.start, Math.max(this.heardAt, r.start - SCREEN.maxWaitMs));
      this.heardAt = undefined;
      await this.holdScreen(from, r.start + r.ms);
    }
    // an explicit mood during the say (the work was called off) has the last word
    if (r.ok && wantsWork && working && rev === this.screenRev && this.screenInFlight === 0) {
      const m = await this.sendCmd("mood", { mood: WORKING_MOOD });
      if (!m.ok) this.log("auto mood failed", { device: this.deviceId, mood: WORKING_MOOD, error: m.error });
    }
    return r;
  }

  /** Voice off: the words go on the screen. */
  private async showInstead(text: string): Promise<SpeakResult> {
    const start = this.clock.now();
    const res = await this.sendCmd("show", { text, wpm: DEFAULT_WPM });
    if (res.ok) await this.screenAfter("show", {}, {});
    return res.ok ? { ok: true, start, ms: 0, timings: { voice: "off" } } : { ok: false, error: res.error };
  }

  private async speakNow(id: string, text: string, voice: string | undefined, untilDone: boolean, marks?: SayMarks, prepared?: Prepared): Promise<SpeakResult> {
    const t0 = this.clock.now();
    const ready = prepared ?? (await this.prepareSpeech(text, voice));
    if (!("pick" in ready)) return ready;
    const { pick, feed } = ready;
    const wait = (ms: number) => feed.waitFor((f, d) => this.clock.setTimeout(f, d), (h) => this.clock.clearTimeout(h), ms);
    let carry: Int16Array = new Int16Array(0);
    const absorb = () => {
      for (const p of feed.take()) carry = concat(carry, p);
    };
    // first words: the turn's line (core/opener.ts) learns where each word starts and how far the
    // stream got, and may be told to stop at a word (looked up as it goes: it is set as the job starts)
    const lineOf = () => (this.line?.job === id ? this.line : undefined);
    const absorbCues = (into: Array<[number, number]>) => {
      const line = lineOf();
      for (const c of feed.takeCues()) {
        if (line) line.starts[c[0]] = c[1];
        if (cuesOn && c[0] < SAY_CUE_WORDS && (frontWords === undefined || c[0] < frontWords)) into.push(c);
      }
    };
    // With the box (first audio ~0.25 s) `cmd say` goes out at once, overlapping the synthesis; else
    // (the cloud, cached audio, the front) it waits for the first audio: no say shows long before its voice.
    const early = pick.box && !ready.cached && !ready.front;
    let frontWords: number | undefined;
    let textWait = 0;
    let sock: DeviceSocket | undefined;
    let cuesOn = false;
    let resumable = false;
    let cmdMs = 0;
    this.sayActive.add(id);
    const sayCmd = (ms: number) => {
      cmdMs = ms;
      resumable = !!sock!.getMeta()?.caps?.includes(RESUME_CAP);
      const deviceArgs: JsonObject = { job: id, text, ms, rate: SAMPLE_RATE };
      if (voice) deviceArgs.voice = voice;
      // Firmware with say_cues shows each word when the speaker reaches it: the frames carry
      // word cues [word, sample] on the stream's timeline (the box's own timing, else estimated).
      cuesOn = !!sock!.getMeta()?.caps?.includes(SAY_CUES_CAP);
      if (cuesOn) deviceArgs.cues = true;
      // Inline [cues] (validated + stripped from `text` in commands.ts): [word, name] marks the
      // device fires as its playback reaches that word's cue. They ride only inside this say:
      // no separate mood/act cmd, no screenRev bump. Firmware without the cap gets none.
      const useMarks = ready.front ? ready.front.marks?.filter((m) => sock!.getMeta()?.caps?.includes(WORKING_CAP) || !WORKING_ACTIONS.includes(m[1])) : marks;
      if (cuesOn && useMarks?.length && sock!.getMeta()?.caps?.includes(SAY_MARKS_CAP)) deviceArgs.marks = useMarks;
      return this.sendCmd("say", deviceArgs);
    };
    let cmd: Promise<Outcome<JsonObject>> | undefined;
    if (early) {
      sock = this.liveSocket();
      if (!sock) {
        feed.end();
        return { ok: false, error: "device_offline" };
      }
      // `ms` is informational on the device: the estimate (the audio does not exist yet)
      cmd = sayCmd(estimateSpeechMs(text));
    }
    try {
      // First audio (or the end) -- synthesize() bounds this with its per-segment timeout.
      while (!feed.queued && !feed.done) await wait(this.t.ttsTimeoutMs);
      absorb();
      if (carry.length === 0) {
        // Nothing to play: an early `cmd say` gets its stream closed (header-only end frame), so
        // the device frees the speaker instead of waiting out its 30 s frame timeout.
        if (cmd && (await cmd).ok) this.endStream(id, sock!, 0);
        throw feed.error ?? new Error("tts returned no audio");
      }
      const tFirst = this.clock.now();
      const caps = this.liveSocket()?.getMeta()?.caps;
      if (ready.front) {
        text = (await frontText(ready.front, this.clock, tFirst, caps)) || text;
        textWait = this.clock.now() - tFirst;
        absorb();
        frontWords = frontFollow(ready.front, caps, text, this.clock, id, this.sayActive, (n, a) => this.sendCmd(n, a)) ? undefined : speechWords(text).length;
      }
      if (!early) {
        sock = this.liveSocket();
        if (!sock) return { ok: false, error: "device_offline" };
        // `ms` is informational on the device; exact when synthesis already finished.
        const announced = feed.done && feed.error === undefined ? durationMs(carry.length) : Math.max(durationMs(carry.length), estimateSpeechMs(text));
        cmd = sayCmd(announced);
      }
      let cues: Array<[number, number]> = [];
      let res = await cmd!;
      if (!res.ok && res.error === "device_offline" && resumable) {
        // the drop came first: the device still has the say (carry on), or never got it (ask again)
        const back = await this.sayReattach(id);
        const live = this.liveSocket();
        if (live) {
          sock = live;
          res = back?.next !== undefined ? { ok: true, result: {} } : await sayCmd(cmdMs);
        }
      }
      if (!res.ok) return { ok: false, error: res.error };

      let done = false;
      const doneSignal = new Promise<void>((resolve) => this.sayDone.set(id, () => ((done = true), resolve())));
      const chunk = this.t.sayChunkSamples;
      const chunkMs = (chunk * 1000) / SAMPLE_RATE;
      const lead = this.t.sayLeadFrames * chunkMs;
      let seq = 0;
      let playEnd = 0; // when the device will have played everything sent so far (relay clock)
      let firstSent = 0;
      let lastSent = 0;
      let samples = 0;
      let ended = false;
      let sendFails = 0;
      let tSynth = feed.done ? tFirst : 0;
      // every frame so far: a device coming back gets what it missed, same seq, same cues
      const sentFrames: Array<{ bytes: Uint8Array; ms: number; at: number }> = [];
      const out = (live: DeviceSocket, bytes: Uint8Array, ms: number) => {
        sentFrames.push({ bytes, ms, at: this.clock.now() });
        try {
          live.sendBinary(bytes);
        } catch (e) {
          sendFails++;
          if (!resumable) throw e; // else it goes again from the device's own count
        }
      };
      /** The device's socket, after waiting for it through a drop and giving it what it missed. */
      const liveNow = async (): Promise<DeviceSocket> => {
        for (;;) {
          const live = this.liveSocket();
          if (live && live.same(sock!)) return live;
          if (!resumable) throw new CodedError("device_offline");
          const back = await this.sayReattach(id);
          if (done) return this.liveSocket() ?? sock!;
          if (back?.next === undefined) throw new CodedError("device_offline");
          sock = this.liveSocket();
          if (!sock) throw new CodedError("device_offline");
          const missed = sentFrames.slice(back.next);
          if (missed.length && this.clock.now() - missed[0].at > this.t.resumeMaxAgeMs) throw new CodedError("device_offline");
          playEnd = this.clock.now();
          for (const f of missed) {
            const w = playEnd - lead - this.clock.now();
            if (w > 0) await sleep(this.clock, w);
            if (!this.liveSocket()?.same(sock)) break; // dropped again: the loop waits again
            try {
              sock.sendBinary(f.bytes);
            } catch {
              break;
            }
            playEnd = Math.max(playEnd, this.clock.now()) + f.ms;
          }
        }
      };
      const send = async (pcm: Int16Array, end: boolean) => {
        if (seq > 0) {
          const w = playEnd - lead - this.clock.now();
          if (w > 0) await sleep(this.clock, w);
          if (feed.error) throw feed.error;
        }
        const live = await liveNow();
        absorbCues(cues);
        const line = lineOf();
        if (line) line.feed = feed;
        const cut = lineCut(line);
        if (cut !== undefined && samples + pcm.length >= cut) {
          // the line stops here: the agent's words take over at this word
          pcm = fadeOut(pcm.subarray(0, Math.max(0, cut - samples)));
          end = true;
          cues = cues.filter((c) => c[1] < cut);
        }
        // cues ride ahead of (or with) their audio; more than a header holds go in header-only frames first
        while (cuesOn && end && cues.length > SAY_CUES_PER_FRAME) {
          out(live, encodeAudioFrame({ s: id, seq: seq++, kind: "pcm16", rate: SAMPLE_RATE, end: false, w: cues.splice(0, SAY_CUES_PER_FRAME) }, new Uint8Array(0)), 0);
        }
        const w = cuesOn && cues.length ? cues.splice(0, SAY_CUES_PER_FRAME) : undefined;
        out(live, encodeAudioFrame({ s: id, seq: seq++, kind: "pcm16", rate: SAMPLE_RATE, end, ...(w ? { w } : {}) }, pcm16ToBytes(pcm)), (pcm.length * 1000) / SAMPLE_RATE);
        const now = this.clock.now();
        if (!firstSent) firstSent = now;
        lastSent = now;
        playEnd = Math.max(playEnd, now) + (pcm.length * 1000) / SAMPLE_RATE;
        samples += pcm.length;
        if (line) Object.assign(line, { samples, playEnd });
        if (end) ended = true;
      };
      try {
        while (!done && !ended) {
          absorb();
          const stopAt = lineCut(lineOf());
          if (stopAt !== undefined && samples >= stopAt) {
            await send(new Int16Array(0), true); // the line stopped right where the stream is
            break;
          }
          if (!tSynth && feed.done) tSynth = this.clock.now();
          if (feed.done && feed.error !== undefined) throw feed.error;
          // the first frame goes as soon as it holds FIRST_FRAME_MIN_SAMPLES (never more than a chunk)
          if (seq === 0 && carry.length >= Math.min(FIRST_FRAME_MIN_SAMPLES, chunk) && carry.length < chunk && !feed.done) {
            await send(carry, false);
            carry = new Int16Array(0);
            continue;
          }
          if (carry.length >= chunk) {
            const piece = carry.subarray(0, chunk);
            carry = carry.subarray(chunk);
            await send(piece, feed.done && !feed.queued && carry.length === 0);
            if (ended) break;
            continue;
          }
          if (feed.done) {
            await send(carry, true); // the tail, or a header-only end frame
            break;
          }
          // A partial frame and more audio coming: wait for it, but never let the device run dry
          // (the first frame waits at most FIRST_FRAME_HOLD_MS for more before it goes as is).
          const hungryIn = seq === 0 ? tFirst + FIRST_FRAME_HOLD_MS - this.clock.now() : playEnd - chunkMs - this.clock.now();
          if (carry.length && hungryIn <= 0) {
            await send(carry, false);
            carry = new Int16Array(0);
            continue;
          }
          await wait(carry.length ? hungryIn : this.t.ttsTimeoutMs);
        }
        // Playback ends ~ when the stream would have, unless the device says so first.
        let silent = false; // the socket looked fine and the device went quiet: it may be on its way back
        for (;;) {
          const left = playEnd - this.clock.now() + (untilDone ? this.t.sayDoneGraceMs : 0);
          if (left > 0 && !done) await Promise.race([doneSignal, sleep(this.clock, left), new Promise<void>((r) => this.sayWake.set(id, r))]);
          this.sayWake.delete(id);
          if (done || !resumable) break;
          if (!this.liveSocket()?.same(sock!)) {
            await liveNow();
            continue;
          }
          if (!untilDone || silent) break;
          silent = true;
          await this.waitForReplacement(id, sock!);
          if (done) void this.setJob(id, { status: "running" });
        }
        // untilDone (talk): only the device's say.done proves the speaker is free. An
        // elapsed estimate is not playback: never report success (or open the mic) on it.
        if (untilDone && !done) return { ok: false, error: this.liveSocket()?.same(sock!) ? "playback_timeout" : "device_offline" };
      } catch (e) {
        // Mid-stream failure: close the device's stream so it plays what it has and frees the speaker.
        if (!ended) {
          try {
            this.liveSocket()?.sendBinary(encodeAudioFrame({ s: id, seq, kind: "pcm16", rate: SAMPLE_RATE, end: true }, new Uint8Array(0)));
          } catch {
            /* offline */
          }
        }
        return { ok: false, error: errorCode(e) };
      } finally {
        this.sayDone.delete(id);
        this.sayWake.delete(id);
      }
      const tEnd = this.clock.now();
      if (pick.box && !ready.cached) await this.noteBoxStats({ tts_first_audio_ms: tFirst - t0, tts_at: tEnd });
      return {
        ok: true,
        start: t0,
        ms: durationMs(samples),
        timings: {
          tts_first_byte: tFirst - t0,
          tts_total: (tSynth || tEnd) - t0,
          first_audio: firstSent - t0,
          stream: lastSent - firstSent,
          play: tEnd - firstSent,
          voice: pick.name,
          ...(sendFails ? { send_fail: sendFails } : {}),
          ...(ready.cached ? { cached: true } : {}),
          ...(ready.front ? { front: { ...ready.front.boxMs, text_wait: textWait } } : {}),
        },
        ...(ready.front ? { said: ready.front.said.trim() || text } : {}),
      };
    } catch (e) {
      return { ok: false, error: errorCode(e) };
    } finally {
      this.sayActive.delete(id);
      this.sayResumed.delete(id);
      feed.end(); // stops synthesis nobody will play
    }
  }

  /** Waits for the device's hello to say what became of this say (undefined: the window passed). */
  private async sayReattach(id: string): Promise<{ next?: number; done?: boolean } | undefined> {
    let got = this.sayResumed.get(id);
    if (!got) {
      void this.setJob(id, { status: "reconnecting" });
      await new Promise<void>((resolve) => {
        const timer = this.clock.setTimeout(resolve, this.t.resumeWindowMs);
        this.sayWake.set(id, () => {
          this.clock.clearTimeout(timer);
          resolve();
        });
      });
      this.sayWake.delete(id);
      got = this.sayResumed.get(id);
    }
    this.sayResumed.delete(id);
    return got;
  }

  /** The socket looks alive but say.done never came: if the link died silently a new hello is coming. */
  private async waitForReplacement(id: string, sock: DeviceSocket) {
    void this.setJob(id, { status: "reconnecting" });
    await new Promise<void>((resolve) => {
      const timer = this.clock.setTimeout(resolve, this.t.resumeWindowMs);
      this.sayWake.set(id, () => {
        this.clock.clearTimeout(timer);
        resolve();
      });
    });
    this.sayWake.delete(id);
    if (this.liveSocket()?.same(sock)) return;
    void this.setJob(id, { status: "running" });
  }

  /**
   * Starts synthesising `text` into a feed nobody drains yet (speak() streams it later): a draft's
   * opener while the human still talks, a follow-up while its opener plays. The feed ends (and the
   * synthesis stops) with speak(), or with feed.end() when it will never be played.
   */
  private async prepareSpeech(text: string, voice: string | undefined, phrase?: "cache" | "if_cached"): Promise<Prepared | { ok: false; error: string }> {
    // A quick phrase (or an opener that happens to be one): its cached audio in the current voice —
    // "cache" synthesises and caches it on a miss, "if_cached" streams a miss as any speech.
    if (phrase && voice === undefined) {
      const v = await this.voiceNow();
      if (!v.ok) return { ok: false, error: v.error };
      let audio = await this.phraseCache.get(v.vkey, text);
      const fresh = !audio;
      if (!audio && phrase === "cache") audio = await this.synthPhrase(v, text);
      if (audio) {
        const feed = new PcmFeed();
        for (let o = 0; o < audio.pcm.length; o += this.t.sayChunkSamples) feed.push(audio.pcm.subarray(o, o + this.t.sayChunkSamples));
        for (const [w, smp] of audio.cues) feed.cue(w, smp);
        feed.end();
        return { pick: v.pick, feed, at: this.clock.now(), cached: true, ...(fresh ? { fresh: true } : {}) };
      }
      if (phrase === "cache") return { ok: false, error: "tts_failed" };
    }
    const pick = await this.pickVoice("tts");
    if (!pick.ok) return { ok: false, error: pick.error };
    const feed = new PcmFeed();
    // The agent's voice passes through; with none, the box uses the owner's default box voice.
    const ttsVoice = voice ?? (pick.box ? pick.cfg.voice : undefined);
    // The box streams: its first audio does not wait on the text's length, so sentences are not cut
    // apart for it (every cut is a seam of trailing + leading silence and a prosody restart).
    void synthesize(pick.provider, splitSpeech(text, { streaming: pick.box }), { voice: ttsVoice }, feed, this.clock, this.t.ttsTimeoutMs);
    return { pick, feed, at: this.clock.now() };
  }

  /** Closes a say stream on the device that never got (or will get no more) audio: a header-only end frame. */
  private endStream(id: string, sock: DeviceSocket, seq: number) {
    try {
      if (this.liveSocket()?.same(sock)) sock.sendBinary(encodeAudioFrame({ s: id, seq, kind: "pcm16", rate: SAMPLE_RATE, end: true }, new Uint8Array(0)));
    } catch {
      /* offline */
    }
  }

  /**
   * Device mic -> STT. STT starts the moment the device's end frame arrives.
   * The end frame may carry `reason` (device end-of-speech): `no_speech` skips
   * STT. The creature shows `thinking` from end of speech until the agent's
   * next command (or THINK_HOLD_S).
   */
  /**
   * The `ms` sent with a device listen. Firmware with the listen_window cap takes it only
   * when the agent gave one (undefined: the device applies its own setting, console 5..30 s
   * or unlimited, like ring_color) and reports the window in its ack. Older firmware takes
   * 1..10000 and always gets one: no unlimited, nothing longer.
   */
  private listenWindow(ms: number | undefined): Outcome<{ ms?: number }> {
    const caps = this.liveSocket()?.getMeta()?.caps;
    if (caps?.includes(LISTEN_WINDOW_CAP)) return { ok: true, result: ms !== undefined ? { ms } : {} };
    if (ms === undefined) return { ok: true, result: { ms: LEGACY_MAX_LISTEN_MS } };
    if (ms === 0 || ms > LEGACY_MAX_LISTEN_MS) {
      return fail("unsupported", `this firmware listens at most ${LEGACY_MAX_LISTEN_MS / 1000} s and has no unlimited window: update Molty (molty_update) for windows up to 30 s or unlimited`);
    }
    return { ok: true, result: { ms } };
  }

  /** `extra`: the device listen args besides job/ms/rate (VAD knobs, ring_color), passed through. `ms` undefined: the device's setting. */
  private async record(id: string, ms: number | undefined, extra: JsonObject = {}): Promise<ListenResult> {
    this.cancelFiller(); // a new listen: whatever turn was waiting for a filler is over
    this.cancelHang();
    this.line = undefined; // ...and the last turn's first words are not continued any more
    this.lastFill = undefined; // ...and a filler of an earlier turn no longer skips anyone's quick
    const { hold, ...rest } = extra;
    extra = hold === true ? { ...rest, vad: false } : rest; // held to talk: the release ends it, never a pause
    const t0 = this.clock.now();
    let pick = await this.pickVoice("stt");
    if (!pick.ok) return { ok: false, error: pick.error };
    // the turn trace (core/trace.ts): an adopted shake listen carries its shake
    const local = typeof extra.adopt === "string" ? extra.adopt : undefined;
    const trace = new ListenTrace(t0, local ? "shake" : "agent");
    const shake = local ? this.shakes.get(local) : undefined;
    if (local) this.shakes.delete(local);
    if (shake) trace.shake = { at: shake.at - t0, ...shake.data };
    const buf: ListenBuffer = { job: id, chunks: [], bytes: 0, ended: false, screenRev: this.screenRev, trace, order: new SeqOrder<DecodedAudio>(), roomGen: this.roomGen, pauses: new PauseTracker(), ...(hold === true ? { hold: true } : {}) };
    let fallback: string | undefined;
    // Semantic end of turn by default: when the voice box serves this listen and the firmware
    // can be stopped by it (listen_stop), the box's end of turn is THE end — the device's
    // silence VAD is turned off (it heard Molty's own tail and cut humans off), and the box
    // also calls no_speech. Not when the agent tuned the device VAD itself (vad /
    // end_silence_ms), nor on the cloud path or older firmware: those keep the device VAD.
    const semantic = hold !== true && pick.box && extra.vad === undefined && extra.end_silence_ms === undefined && !!this.liveSocket()?.getMeta()?.caps?.includes("listen_stop");
    const front = pick.box && (await this.ft.serving());
    // Molty's reflex (core/reflex.ts): only on the box's streaming STT (its words while the human talks)
    if (pick.provider.sttStream && pick.box) buf.reflex = this.reflexFor(buf, pick.cfg);
    // Streaming STT (voice box): opened before the mic, so every chunk goes out the moment it arrives.
    if (pick.provider.sttStream) {
      try {
        buf.stream = pick.provider.sttStream({
          turnId: id,
          onTurnEnd: (reason) => this.onTurnEnd(buf, reason),
          onFail: () => this.onBoxFail(buf),
          onHint: (k) => this.onHint(buf, k),
          onPartial: (text) => this.onPartial(buf, text),
          ...(buf.reflex?.wantsLocal ? { reflex: true, onReflex: (f: Record<string, unknown>) => this.onBoxReflex(buf, f) } : {}),
          ...(semantic ? { noSpeechMs: typeof extra.no_speech_ms === "number" ? extra.no_speech_ms : BOX_NO_SPEECH_MS } : {}),
          ...(front ? { front: true, hold: buf.hold, textLater: !!this.liveSocket()?.getMeta()?.caps?.includes(SAY_TEXT_CAP), onSpeech: () => void ((buf.speaking = true), this.ft.spoken(id)) } : {}),
        });
        if (semantic && !buf.boxFailed) {
          buf.semantic = true;
          extra = { ...extra, vad: false };
        }
        const sid = (buf.stream as { id?: unknown }).id;
        if (front && typeof sid === "string" && !buf.boxFailed) {
          buf.front = true;
          this.ft.listening(sid, id);
        }
      } catch (e) {
        buf.reflex?.close();
        buf.reflex = undefined;
        if (pick.mode !== "auto") return { ok: false, error: errorCode(e) };
        // auto: the box vanished between the pick and the open: the cloud, batch.
        fallback = errorCode(e);
        pick = { ...pick, provider: this.voice, name: this.voice.name, box: false };
      }
    }
    let r: ListenResult;
    try {
      r = await this.recordInto(buf, pick, id, ms, extra, t0, fallback);
    } catch (e) {
      // STT failed (stt_timeout, a provider error): the job fails with this error — its trace stays
      await this.traced(buf, { ok: false, error: errorCode(e) });
      throw e;
    } finally {
      buf.stream?.abort(); // no-op once its final text is in
      buf.reflex?.close();
      this.clock.clearTimeout(buf.gapTimer);
    }
    if (r.ok) {
      // a scene's clock waited while Molty listened
      const now = this.clock.now();
      await this.holdScreen(r.start, now);
      this.heardAt = r.text ? now : undefined;
      if (r.language) this.heardLanguage = r.language;
    }
    return this.traced(buf, r);
  }

  /** A listen's result with its trace (the box's own part too) and, when the owner keeps audio, its PCM stored. */
  private async traced(buf: ListenBuffer, r: ListenResult): Promise<ListenResult> {
    const t = buf.trace;
    t.lost = buf.order.lost;
    t.dup = buf.order.dup;
    const box = buf.stream?.trace?.();
    if (box) t.box = box as JsonObject;
    let audio = false;
    if (buf.roomGen !== this.roomGen) return { ...r, trace: t }; // forgotten meanwhile: nothing kept, nothing logged
    if (buf.bytes > 0) {
      try {
        // the generation BEFORE the setting is read: a wipe after this read voids the store
        const gen = this.audioKeep.generation;
        const cfg = await this.activity.settings();
        if (cfg.keep_audio && cfg.transcripts) audio = await this.audioKeep.store(buf.job, buf.chunks, gen);
        if (audio) await this.scheduleAlarm(); // the alarm also expires kept audio
      } catch (e) {
        this.log("keep audio failed", { device: this.deviceId, error: errorCode(e) });
      }
    }
    if (audio) t.relay.audio_kept = true;
    // kept for finishJob (bounded: a job always finishes; never more than a few listens in flight)
    if (buf.roomGen !== this.roomGen) return { ...r, trace: t }; // forgotten during the audio store: register nothing
    const jt: JobTrace = { trace: t, audio };
    if (this.traceTail?.buf === buf) jt.tail = this.traceTail.over;
    this.jobTraces.set(buf.job, jt);
    while (this.jobTraces.size > 8) this.jobTraces.delete(this.jobTraces.keys().next().value!);
    return { ...r, trace: t, ...(audio ? { audio } : {}) };
  }

  /** Late frames of `buf` (diagnostics only) until the device's end frame or TRACE_TAIL_MS. */
  /**
   * The listen's audio acceptance just stopped (record's end): when the relay ended it and the
   * device's end frame has not come, that job's later frames go to the trace — header
   * diagnostics only — from this very moment until that end frame or TRACE_TAIL_MS.
   */
  private beginTail(buf: ListenBuffer) {
    if (!buf.relayEnded || buf.devEnd || buf.lost || !this.liveSocket()) return;
    this.traceTail?.done(); // one tail at a time: an older one is over
    let resolve!: () => void;
    const over = new Promise<void>((r) => (resolve = r));
    const timer = this.clock.setTimeout(() => tail.done(), TRACE_TAIL_MS);
    const tail = {
      buf,
      over,
      done: () => {
        this.clock.clearTimeout(timer);
        if (this.traceTail === tail) this.traceTail = undefined;
        resolve();
      },
    };
    this.traceTail = tail;
  }

  /** A listener hint from the voice box (stt.hint) → Molty (cap `hints`), while that listen is open. */
  private onHint(buf: ListenBuffer, k: "pause" | "question" | "backchannel") {
    if (buf.ended || this.listenBuf !== buf) return;
    if (k === "backchannel") {
      const now = this.clock.now();
      if (now - this.lastReactAt >= REACT_MIN_GAP_MS) {
        this.lastReactAt = now;
        void this.sendCmd("act", { action: "nod" });
      }
      return;
    }
    const sock = this.liveSocket();
    if (!sock?.getMeta()?.caps?.includes("hints")) return;
    if (buf.trace.hints.length >= TRACE_LIMITS.hints) return;
    buf.trace.hint(k, this.clock.now());
    try {
      sock.sendText(JSON.stringify({ t: "hint", job: buf.job, k }));
    } catch {
      /* the device is gone: the listen ends anyway */
    }
  }

  private async recordInto(buf: ListenBuffer, pick: Extract<VoicePick, { ok: true }>, id: string, given: number | undefined, extra: JsonObject, t0: number, fallback?: string): Promise<ListenResult> {
    this.listenBuf = buf;
    let tAck = t0;
    // the window this listen records at most: what the device's ack reports (listen_window
    // firmware; 0 = unlimited → its LISTEN_CEILING_MS backstop), else what was sent
    let ms = LISTEN_CEILING_MS;
    try {
      const w = this.listenWindow(given);
      if (!w.ok) return { ok: false, error: w.error };
      // ack: only firmware that acknowledges turns itself knows the arg
      const { ack, ...rest } = extra;
      const sendAck = ack !== undefined && !!this.liveSocket()?.getMeta()?.caps?.includes(ACK_CAP);
      const res = await this.sendCmd("listen", { job: id, ...w.result, rate: SAMPLE_RATE, ...rest, ...(sendAck ? { ack } : {}) });
      if (!res.ok) return { ok: false, error: res.error };
      tAck = this.clock.now();
      const did = res.result.ack;
      if (typeof did === "string" && (ACK_MODES as readonly string[]).includes(did)) buf.deviceAck = did as (typeof ACK_MODES)[number];
      // the owner's auto filler delay (device setting; absent on older firmware: the default)
      buf.fillerMs = fillerMs(res.result.filler_ms);
      if (buf.fillerMs && !(pick.cfg.first_words === "opener" && this.boxSocket()?.getMeta()?.box?.opener)) void this.warmFillers(); // the filler's audio is ready long before it is needed
      const acked = res.result.ms;
      ms = typeof acked === "number" && Number.isFinite(acked) && acked >= 0 ? acked || LISTEN_CEILING_MS : (w.result.ms ?? LISTEN_CEILING_MS) || LISTEN_CEILING_MS;
      if (!buf.ended) {
        await new Promise<void>((resolve) => {
          let timer = this.clock.setTimeout(resolve, ms + this.t.listenGraceMs);
          buf.extend = () => {
            this.clock.clearTimeout(timer);
            timer = this.clock.setTimeout(resolve, ms + this.t.listenGraceMs);
          };
          buf.wake = () => {
            this.clock.clearTimeout(timer);
            resolve();
          };
        });
      }
    } finally {
      this.clock.clearTimeout(buf.holdTimer);
      if (this.listenBuf === buf) {
        this.listenBuf = undefined;
        this.beginTail(buf); // same step: no frame of this job falls between the two
      }
    }
    const tEnd = buf.endAt ?? this.clock.now();
    const rt = buf.trace.relay; // the turn trace's relay side (ms from the listen's start)
    Object.assign(rt, { voice: pick.name, cmd: tAck - t0, end: tEnd - t0 }, buf.firstAt ? { first_frame: buf.firstAt - t0 } : {}, buf.turnEndAt !== undefined ? { turn_end: buf.turnEndAt - t0 } : {});
    // A listen that broke is an error, never "nobody spoke" (no_speech) nor an empty success:
    // the device went away mid-listen, or its capture failed (end frame reason "error").
    if (buf.lost) return { ok: false, error: "device_offline" };
    if (buf.captureFailed) return { ok: false, error: "listen_failed" };
    // Device VAD heard nothing: no STT call at all. Only the explicit verdict counts:
    // speech_ms is absent when VAD was off, and older firmware sent speech_ms:0 with
    // vad:false -- neither means silence (older firmware without reason: STT as before).
    let noSpeech = buf.reason === "no_speech";
    if (!this.liveSocket() && buf.bytes === 0) return { ok: false, error: "device_offline" };
    if (buf.bytes === 0 && !noSpeech) return { ok: false, error: "no_audio" };
    // No voice in what was recorded (a press by accident: the room, a bump, a breath): nothing was
    // said, however the listen ended — no STT, no turn, no opener or filler, no thinking.
    // `dropped`: the relay's verdict, not the device's (the device may have acknowledged it).
    let dropped: "no_voice" | "no_words" | undefined = !noSpeech && !this.heardVoice(buf) ? "no_voice" : undefined;
    if (dropped) noSpeech = true;
    const pcm = listenPcm(buf);
    const tStt = this.clock.now();
    let served = pick.name;
    let language: "en" | "es" | undefined;
    let text = "";
    if (noSpeech) {
      // nothing said: no transcription at all (abort() in record() drops a stream)
    } else if (buf.stream) {
      // The box has had every chunk already: only the tail of the transcript is left.
      try {
        text = await withTimeout(this.clock, buf.stream.end(), this.t.boxSttFinalMs, "stt_timeout");
        language = buf.stream.language?.();
        await this.noteBoxStats({ stt_ms: this.clock.now() - tStt, stt_at: this.clock.now() });
      } catch (e) {
        buf.stream.abort();
        // box mode fails; auto falls back to the cloud, on the audio already buffered here.
        if (pick.mode !== "auto") throw e;
        fallback = errorCode(e);
        served = this.voice.name;
        text = await withTimeout(this.clock, this.voice.stt(pcm), this.t.sttTimeoutMs, "stt_timeout");
      }
    } else {
      // The cloud (or a provider without streaming): one batch call on the whole clip.
      text = await withTimeout(this.clock, pick.provider.stt(pcm), this.t.sttTimeoutMs, "stt_timeout");
    }
    const sttMs = noSpeech ? 0 : this.clock.now() - tStt;
    // the second gate: a transcript without a single word ("", ".", "[BLANK_AUDIO]") is nothing said
    if (!noSpeech && junkTranscript(text)) {
      text = "";
      dropped = "no_words";
    }
    if (dropped) buf.reason = "no_speech";
    // Re-assert thinking after STT (covers the device's own idle racing the first one); nothing heard -> idle.
    if (buf.thinking || dropped) this.autoMood(buf, text ? "thinking" : "idle");
    const duration = durationMs(pcm.length);
    const reason = buf.reason ?? (!text ? "no_speech" : duration >= ms - 100 ? "max" : "ended");
    Object.assign(rt, { voice: served, stt: sttMs }, fallback ? { fallback } : {}, dropped ? { dropped } : {});
    return {
      ok: true,
      start: t0,
      text,
      reason,
      ...(text && language ? { language } : {}),
      ...(buf.speech_ms !== undefined ? { speech_ms: buf.speech_ms } : {}),
      duration_ms: duration,
      ...levels(pcm),
      timings: {
        cmd: tAck - t0,
        record: tEnd - tAck,
        stt: sttMs,
        ...(buf.firstAt ? { first_frame: buf.firstAt - tAck } : {}),
        ...(buf.turnEndAt !== undefined ? { turn_end: buf.turnEndAt - tAck } : {}),
        ...(buf.turnEnd ? { end_of_turn: buf.turnEnd } : {}),
        voice: served,
        ...(fallback ? { voice_fallback: fallback } : {}),
      },
      ...(buf.deviceAck ? { ack: buf.deviceAck } : {}),
      pauses: buf.pauses,
      endAt: tEnd,
      fillerMs: buf.fillerMs ?? fillerMs(undefined),
      ...(buf.front ? { front: true } : {}),
      ...(buf.yielded ? { yielded: true } : {}),
    };
  }

  /**
   * Relay-driven mood around talking; fire-and-forget. Skipped once the device has
   * accepted an explicit mood or shown an ask since this listen began (the explicit
   * mood stands; the question stays up), and while one is still awaiting its answer.
   */
  private autoMood(buf: ListenBuffer, mood: "thinking" | "idle") {
    if (buf.screenRev !== this.screenRev || this.screenInFlight > 0) return;
    // the device acknowledged the turn itself (chirp + thinking): no thinking from here; idle
    // only takes down a thinking the device put up
    if (buf.deviceAck !== undefined && (mood === "thinking" || buf.deviceAck === "off")) return;
    this.thinking(mood);
  }

  /** The relay's voice check (core/voiced.ts) on this listen's audio, once it is over: memoized. */
  private heardVoice(buf: ListenBuffer): boolean {
    if (buf.front && buf.speaking) return true; // the front's model heard the person: its turn end is the truth
    const v = buf.voiced ?? (buf.bytes > 0 && this.voiced(listenPcm(buf)));
    if (buf.ended) buf.voiced = v;
    return v;
  }

  /**
   * The STT backend's semantic end of turn (voice box `stt.turn_end`): the listen ends HERE,
   * as if the device's end frame had arrived (reason `turn_end`; record() then finalizes the
   * stream at once). Firmware with the `listen_stop` cap is told to stop recording; older
   * firmware keeps its mic open until its own end, and those late frames are dropped
   * (onAudio ignores an ended listen).
   */
  private onTurnEnd(buf: ListenBuffer, why?: "no_speech") {
    if (buf.ended || buf.hold || this.listenBuf !== buf) return;
    const now = this.clock.now();
    buf.ended = true;
    buf.relayEnded = true;
    buf.endAt = now;
    buf.turnEndAt = now;
    buf.turnEnd = turnEndTiming(buf.stream?.trace?.() as JsonObject | undefined, buf.bytes / 32); // 16 kHz, 16 bit
    // no_speech (the box heard nobody, device VAD off; or no voice in the audio, whatever the box
    // made of it): as the device's own no_speech — no STT, transcript "", no chirp
    buf.reason = why === "no_speech" || !this.heardVoice(buf) ? "no_speech" : "turn_end";
    if (buf.front && buf.reason === "turn_end") this.ft.turnEnded(buf.job, now);
    if (this.liveSocket()?.getMeta()?.caps?.includes("listen_stop")) {
      // the reason rides along so the device ends with it and applies its acknowledgement
      // rules to it: no_speech → no chirp, no thinking (older firmware ignores it: turn_end)
      void this.sendCmd("listen_stop", { job: buf.job, reason: buf.reason }).then((r) => {
        if (!r.ok) this.log("listen_stop failed", { device: this.deviceId, job: buf.job, error: r.error });
      });
    }
    if (buf.bytes > 0 && buf.reason !== "no_speech") {
      buf.thinking = true;
      this.autoMood(buf, "thinking");
    }
    buf.wake?.();
  }

  /**
   * The voice box's stream failed mid-listen. With the device VAD on, nothing changes (the
   * device still ends the listen; record() then falls back or fails as before). With it off
   * (semantic), nobody would end the turn: end the listen now, reason `error` — what was
   * said so far is transcribed (auto mode: by the cloud) — instead of making the human wait
   * out the window.
   */
  private onBoxFail(buf: ListenBuffer) {
    buf.boxFailed = true;
    if (!buf.semantic || buf.ended || this.listenBuf !== buf) return;
    this.onTurnEnd(buf);
    buf.turnEndAt = undefined;
    buf.reason = "error";
  }

  private onAudio(bytes: Uint8Array) {
    const frame = decodeAudioFrame(bytes);
    if (!frame) return;
    const tail = this.traceTail;
    if (tail && frame.header.s === tail.buf.job) {
      // a listen already over: its trace takes the frame's diagnostics, never its audio
      const tb = tail.buf;
      if (tb.order.offer(frame.header.seq, frame, this.clock.now()) === "dup") return;
      tb.trace.frame(frame.header, frame.payload.byteLength, this.clock.now());
      tb.trace.late++;
      if (frame.header.end) tail.done();
      return;
    }
    const buf = this.listenBuf;
    if (!buf || frame.header.s !== buf.job) return;
    // In seq order: the device resends a frame that failed to go out, so one may come late or twice.
    const now = this.clock.now();
    const ready = buf.order.offer(frame.header.seq, frame, now);
    if (ready === "dup") return;
    // noted in the trace either way: the device's end frame (its `tr` summary) follows a box turn end
    buf.trace.frame(frame.header, frame.payload.byteLength, now);
    if (frame.header.end) buf.devEnd = true;
    if (buf.ended) {
      buf.trace.late += Math.max(1, ready.length); // after the end (or the box's turn end): dropped, as ever — counted
      return;
    }
    this.takeFrames(buf, ready);
  }

  /** Frames now in order: taken one by one; a gap still open is given up after TRACE_LIMITS.gapMs. */
  private takeFrames(buf: ListenBuffer, frames: DecodedAudio[]) {
    for (const f of frames) {
      if (buf.ended) buf.trace.late++;
      else this.takeFrame(buf, f);
    }
    this.clock.clearTimeout(buf.gapTimer);
    buf.gapTimer = undefined;
    const since = buf.ended ? undefined : buf.order.waitingSince();
    if (since === undefined) return;
    buf.gapTimer = this.clock.setTimeout(() => {
      buf.gapTimer = undefined;
      if (this.listenBuf === buf && !buf.ended) this.takeFrames(buf, buf.order.skip());
    }, Math.max(0, since + TRACE_LIMITS.gapMs - this.clock.now()));
  }

  private takeFrame(buf: ListenBuffer, frame: DecodedAudio) {
    if (buf.bytes + frame.payload.byteLength <= MAX_LISTEN_BYTES && frame.payload.byteLength > 0) {
      buf.chunks.push(frame.payload.slice());
      buf.bytes += frame.payload.byteLength;
      buf.firstAt ??= this.clock.now();
      // Streaming STT: forwarded now, while the human is still talking.
      buf.stream?.push(bytesToPcm16(frame.payload));
    }
    if (frame.header.end) {
      buf.ended = true;
      buf.endAt = this.clock.now();
      if (frame.header.reason) buf.reason = frame.header.reason;
      if (frame.header.reason === "error") buf.captureFailed = true;
      if (frame.header.speech_ms !== undefined) buf.speech_ms = frame.header.speech_ms;
      if (buf.front && buf.bytes > 0) this.ft.turnEnded(buf.job, buf.endAt);
      // End of speech: show thinking right away, while STT runs (only when there was a voice).
      if (buf.bytes > 0 && buf.reason !== "no_speech" && buf.reason !== "error" && this.heardVoice(buf)) {
        buf.thinking = true;
        this.autoMood(buf, "thinking");
      }
      buf.wake?.();
    }
  }


  // =====================================================================
  // Shake to talk (core/turns.ts, docs/AGENT-LINK.md "Shake to talk")
  // =====================================================================

  /**
   * Device `shake`. With `listen` (the local id of the listen the device began on it), the relay
   * adopts that listen as a job — or declines it (listen_stop) when audio is busy or the board
   * has no mic. The agents' shake event then says `listening: true` and carries the `turn_id`
   * its utterance will have. The plain shake is appended either way (rate-capped as ever).
   */
  private async onShake(data: Record<string, unknown>) {
    const clean = agentEventData("shake", data);
    if (!clean) return;
    await this.noteMisfire();
    if (!this.textOnly && typeof data.listen === "string" && LOCAL_LISTEN_RE.test(data.listen)) {
      // the adopted listen's turn trace starts with its shake (record() takes it by the local id)
      this.shakes.set(data.listen, { at: this.clock.now(), data: { peak_g: clean.peak_g ?? null, rev: clean.reversals ?? null, ms: clean.ms ?? null } });
      while (this.shakes.size > 4) this.shakes.delete(this.shakes.keys().next().value!);
      const job = await this.adoptShake(data.listen, (clean.input as string | undefined) ?? "shake", clean.hold === true);
      if (job) Object.assign(clean, { listening: true, turn_id: job });
    }
    await this.appendEvent("shake", clean);
    await this.activity.device("shake", clean);
  }

  /**
   * The shake's listen as a relay listen job (`cmd listen {adopt}`), or declined. Returns the job id.
   * Adopted: the human's turn is OPEN from here until its utterance (human_speaking for agents'
   * say / talk / ask / mood / show; drafts and reacts accepted), with this device's partial policy.
   */
  private async adoptShake(local: string, input: string, hold: boolean): Promise<string | undefined> {
    const caps = this.liveSocket()?.getMeta()?.caps;
    const policy = { ...policyFor(await this.kv.get<SpeechStats>(K.speech)), lead_ms: this.t.partialLeadMs };
    const open = async (id: string): Promise<Outcome<JsonObject>> => {
      const now = this.clock.now();
      this.openTurn = { id, startAt: now, chunker: new PartialChunker(policy, now), drafts: new Map(), input };
      return { ok: true, result: {} };
    };
    const hears = (!caps || caps.includes("listen")) && !(await this.voiceIsOff());
    const started = hears ? await this.startJob("listen", { adopt: local, trigger: "shake", ...(hold ? { hold: true } : {}) }, true, undefined, open) : fail("unsupported");
    if (started.ok) return started.result.job as string;
    // audio busy (a say / listen crossed the shake): the device ends its listen quietly
    void this.sendCmd("listen_stop", { job: local, reason: "no_speech" }).then((r) => {
      if (!r.ok) this.log("shake listen decline failed", { device: this.deviceId, error: r.error });
    });
    this.log("shake listen declined", { device: this.deviceId, error: started.error });
    return undefined;
  }

  /** The open turn is still being listened to (its listen has not ended). */
  private turnLive(turn: OpenTurn): boolean {
    return this.listenBuf?.job === turn.id && !this.listenBuf.ended;
  }

  /** The human is still talking (an open shake turn): agents may not speak or take the screen. */
  private humanSpeaking(): ReturnType<typeof fail> | undefined {
    const t = this.openTurn;
    if (!t) return undefined;
    if (!this.tasks.has(t.id) && this.audioJob !== t.id) {
      // its listen is gone (it can only end through endTurn; this is a backstop)
      this.closeTurn(t);
      return undefined;
    }
    return fail("human_speaking", `the human is still talking to Molty (turn ${t.id}): stay quiet until their utterance; meanwhile only molty_draft and molty_react are accepted`, { turn_id: t.id });
  }

  private closeTurn(t: OpenTurn) {
    if (t.timer !== undefined) this.clock.clearTimeout(t.timer);
    t.timer = undefined;
    if (this.openTurn === t) this.openTurn = undefined;
  }

  /** The box's text so far (any listen it streams): pauses for the calibration, partials for an open turn. */
  private onPartial(buf: ListenBuffer, text: string) {
    if (buf.ended || this.listenBuf !== buf) return;
    buf.pauses.update(text, this.clock.now());
    buf.reflex?.text(text);
    const turn = this.openTurn;
    if (!turn || turn.id !== buf.job) return;
    this.emitPartial(turn, turn.chunker.update(text, this.clock.now()));
  }

  /** One partial out (if due), then a timer for words that wait (the human paused mid-chunk). */
  private emitPartial(turn: OpenTurn, p: ReturnType<PartialChunker["check"]>) {
    if (p) {
      void this.appendEvent(PARTIAL_EVENT, { turn_id: turn.id, ...p }, true);
      this.turnTrace(turn)?.partial(p.seq, words(p.text_so_far).length, this.clock.now());
    }
    if (turn.timer !== undefined) this.clock.clearTimeout(turn.timer);
    turn.timer = undefined;
    const due = turn.chunker.dueAt();
    if (due === undefined) return;
    turn.timer = this.clock.setTimeout(() => {
      turn.timer = undefined;
      if (this.openTurn !== turn || !this.turnLive(turn)) return;
      this.emitPartial(turn, turn.chunker.check(this.clock.now()));
    }, Math.max(0, due - this.clock.now()) + 5);
  }

  /**
   * The shake's listen ended (`r` undefined: it failed). Settles the turn, in this order:
   * 1. drafts are judged against the final words (core/partials.ts judgeDraft): the first that holds
   *    wins, the rest are dropped;
   * 2. heard words → the latest turn (KV, before any event so the fastest answer finds it), claimed by
   *    the winner when there is one;
   * 3. the winner's opener takes the listen's audio lock directly and plays at once (after the device's
   *    ack chirp); the turn closes (agents may speak again);
   * 4. events: draft.used / draft.dropped (each to its agent only), then ONE `utterance` to every agent;
   * 5. the activity log and the calibration record.
   * Nobody spoke (no_speech, or STT heard nothing): no utterance at all, drafts dropped.
   */
  private async endTurn(id: string, r: Extract<ListenResult, { ok: true }> | undefined, trigger: "shake" | "front" = "shake") {
    const turn = this.openTurn?.id === id ? this.openTurn : undefined;
    const now = this.clock.now();
    const text = r?.text.trim() ?? "";
    const drafts = turn ? [...turn.drafts.values()].sort((a, b) => a.at - b.at) : [];
    const drops: Array<{ d: HeldDraft; reason: DropReason; new_words?: number }> = [];
    let winner: { d: HeldDraft; new_words: number; job?: string } | undefined;
    try {
      for (const d of drafts) {
        if (!r) drops.push({ d, reason: "turn_failed" });
        else if (!text) drops.push({ d, reason: "no_speech" });
        else if (d.prepared.feed.done && d.prepared.feed.error !== undefined) drops.push({ d, reason: "synth_failed" });
        else {
          const v = judgeDraft(d.basedText, text, d.max_new_words);
          if (!v.ok) drops.push({ d, reason: v.reason, new_words: v.new_words });
          else if (winner) drops.push({ d, reason: "turn_claimed", new_words: v.new_words });
          else winner = { d, new_words: v.new_words };
        }
      }
      // the opener goes out FIRST (its cmd say before any storage write); the turn stays open — every
      // other say refused human_speaking — until the record below is written and the turn closes
      if (winner) {
        const w = winner.d;
        const started = await this.startJob(
          "say",
          { text: w.opener, opener: true, ...(w.voice ? { voice: w.voice } : {}), turn: { id, at: now } as unknown as JsonObject, called: now },
          true,
          w.by,
          undefined,
          { takeover: id, prepared: w.prepared, lead: w.hash },
        );
        if (started.ok) {
          winner.job = started.result.job as string;
          this.opener = { job: winner.job, turn: id, hash: w.hash, usedAt: now };
        } else {
          // cannot happen while the listen holds the lock; never leave the turn claimed for nothing
          drops.push({ d: w, reason: "turn_failed", new_words: winner.new_words });
          winner = undefined;
        }
      }
      if (r && text && !winner && !r.front && [...(await this.kv.list<TokenRecord>("tok:")).values()].some((t) => t.role !== "voice")) {
        const first = await this.firstWords(id, r);
        if (first) r.opener = first;
      }
      if (text) await this.kv.put<TurnRecord>(K.turn, { id, at: now, ...(winner ? { by: winner.d.hash } : {}) });
      if (text && winner) await this.kv.put(K.lastAnswerer, winner.d.hash);
    } finally {
      if (turn) this.closeTurn(turn);
    }
    for (const { d, reason, new_words } of drops) {
      d.prepared.feed.end();
      await this.appendEvent(DRAFT_DROPPED_EVENT, { turn_id: id, based_on: d.based_on, reason, ...(new_words !== undefined ? { new_words } : {}) }, true, d.hash);
      await this.activity.record({ ts: now, kind: "device", ev: DRAFT_DROPPED_EVENT, job: id, agent: d.by.agent, who: d.by.who, ok: true, data: { reason, based_on: d.based_on, ...(new_words !== undefined ? { new_words } : {}) } });
    }
    if (winner) {
      const w = winner.d;
      await this.appendEvent(DRAFT_USED_EVENT, { turn_id: id, based_on: w.based_on, opener: w.opener, new_words: winner.new_words, job: winner.job! }, true, w.hash);
      await this.activity.record({ ts: now, kind: "device", ev: DRAFT_USED_EVENT, job: id, agent: w.by.agent, who: w.by.who, ok: true, data: { opener: w.opener, based_on: w.based_on, new_words: winner.new_words, say_job: winner.job! } });
    }
    const partials = turn?.chunker.seq ?? 0;
    // the turn trace: how its drafts ended (no openers' words, only the outcome)
    if (r?.trace && drafts.length) {
      r.trace.relay.draft = {
        ...(winner ? { used: winner.d.based_on, new_words: winner.new_words, opener_at: now - r.trace.t0 } : {}),
        ...(drops.length ? { dropped: drops.map((x) => x.reason) } : {}),
      };
    }
    if (r && text) {
      const data = utteranceData({
        turn_id: id,
        text,
        reason: r.reason,
        speech_ms: r.speech_ms ?? r.duration_ms,
        stt_ms: (r.timings.stt as number) ?? 0,
        trigger,
        input: turn?.input ?? (trigger === "front" ? "front" : "shake"),
        caps: this.liveSocket()?.getMeta()?.caps ?? [],
        ack: r.ack,
        voice: await this.voiceName(),
      });
      if (r.opener) Object.assign(data, { opener: r.opener, opener_wpm: this.lineWpm });
      if (r.language) Object.assign(data, { language: r.language });
      if (r.front) {
        const f = await this.ft.said(id, r.text);
        if (f) data.front = f;
        this.ft.heard(text); // "bye", "that's all": the front says goodbye, then the conversation ends
      }
      // an agent's opener is already playing: the turn is taken (others stay quiet)
      if (winner) data.claimed = true;
      // otherwise: when Molty says its own filler unless an agent acts first (core/phrases.ts)
      else if (!r.front) {
        const fill = this.fillerIn(r);
        if (fill !== undefined) data.filler_in_ms = fill;
      }
      // agent-facing, one per turn: not subject to the device event rate cap
      await this.appendEvent(UTTERANCE_EVENT, await this.withDevice(data, r.start), true);
      if (r.trace) r.trace.relay.utterance = this.clock.now() - r.trace.t0;
      this.ft.uttered(id);
      await this.activity.record({
        ts: this.clock.now(),
        kind: "device",
        ev: "utterance",
        job: id,
        data: { text: text.slice(0, 500), reason: r.reason, trigger, words: words(text).length, partials, drafts: drafts.length, ...(winner ? { draft: "used" } : {}) },
      });
    }
    // the calibration: this turn's habits and every draft's outcome
    if (r && text) await this.noteHeard(r);
    if (partials || drafts.length) {
      await this.updateSpeech((s) => {
        let next: SpeechStats = { ...s, totals: { ...s.totals, partials: s.totals.partials + partials, drafts: s.totals.drafts + drafts.length } };
        for (const { reason } of drops) next = addOutcome(next, reason as DraftOutcome, now);
        if (winner) next = addOutcome(next, "used", now);
        return next;
      });
    }
  }

  /** A heard listen's habits (words, length, pauses) into the calibration record. */
  private async noteHeard(r: Extract<ListenResult, { ok: true }>) {
    const n = words(r.text.trim()).length;
    if (!n) return;
    await this.remember("human", r.text);
    await this.updateSpeech((s) => addTurn(s, { at: this.clock.now(), words: n, ms: r.speech_ms ?? r.duration_ms, pauses: r.pauses.pauses, max_pause_ms: r.pauses.max_pause_ms }));
  }

  /**
   * A shake while the last opener (or its follow-up) plays, or just after it: the human cut in —
   * that opener was probably wrong (calibration: `used` → `misfire`). Counted once per opener.
   */
  private async noteMisfire() {
    const o = this.opener;
    if (!o || o.counted) return;
    const playing = this.audioJob !== undefined && (this.audioJob === o.job || this.audioJob === o.follow);
    const now = this.clock.now();
    if (!playing && !(o.endedAt !== undefined && now - o.endedAt <= CALIBRATION.misfireMs)) return;
    o.counted = true;
    await this.updateSpeech((s) => markMisfire(s, o.usedAt, now));
    await this.activity.record({ ts: now, kind: "device", ev: "draft.misfire", job: o.turn, data: { say_job: o.job } });
  }

  /** Serialized read-modify-write of the calibration record; a changed threshold or policy goes to the activity log. */
  private updateSpeech(fn: (s: SpeechStats) => SpeechStats): Promise<void> {
    const run = this.speechChain.then(async () => {
      const before = (await this.kv.get<SpeechStats>(K.speech)) ?? emptyStats(this.clock.now());
      const after = fn(before);
      await this.kv.put(K.speech, after);
      const p0 = policyFor(before);
      const p1 = policyFor(after);
      const changed: JsonObject = {};
      if (before.threshold !== after.threshold) changed.threshold = { from: before.threshold, to: after.threshold };
      if (p0.source !== p1.source || p0.every_words !== p1.every_words || p0.every_ms !== p1.every_ms) {
        changed.partials = { source: p1.source, every_words: p1.every_words, every_ms: p1.every_ms, lead_ms: p1.lead_ms };
      }
      if (Object.keys(changed).length) await this.activity.record({ ts: this.clock.now(), kind: "settings", ev: "calibration", data: { ...changed, turns: after.turns.length } });
    });
    this.speechChain = run.catch((e: unknown) => this.log("speech stats failed", { device: this.deviceId, error: errorCode(e) }));
    return this.speechChain as Promise<void>;
  }

  /**
   * The job a say / talk / quick by `hash` queues behind: the lead-in playing now (startJob `lead`) —
   * its own draft opener or quick phrase, or Molty's own filler (anyone's answer follows that).
   */
  private followUpOf(hash: string): string | undefined {
    const l = this.lead;
    return l && (l.hash === hash || l.hash === RELAY_LEAD) && this.audioJob === l.job && !l.follow && !this.handoff ? l.job : undefined;
  }

  /** `job` was queued behind the lead-in `after`: nothing else may queue there (and an opener's misfire counts its follow-up). */
  private noteFollow(after: string, job: string) {
    if (this.lead?.job === after) this.lead.follow = job;
    if (this.opener?.job === after) this.opener.follow = job;
  }

  /** Would a say / talk by `hash` be refused the latest turn? Read only: nothing is claimed. */
  private async claimCheck(hash: string, inReplyTo: string | undefined): Promise<Outcome<JsonObject>> {
    const out = claimTurn(await this.kv.get<TurnRecord>(K.turn), hash, inReplyTo, this.clock.now());
    if (!out.ok) return claimed(out.turn);
    return { ok: true, result: {} };
  }

  /** The claim of an admitted say / talk, as the args its job needs ({turn, called} when it answers a turn). */
  private async claimFor(hash: string, inReplyTo: string | undefined, called: number): Promise<Outcome<JsonObject>> {
    const c = await this.claim(hash, inReplyTo);
    if (!c.ok) return c;
    return { ok: true, result: c.result.turn ? { turn: c.result.turn, called } : {} };
  }

  /** A say / talk against the latest turn (claimTurn), the claim written atomically. */
  private async claim(hash: string, inReplyTo: string | undefined): Promise<Outcome<{ turn?: JsonObject }>> {
    const now = this.clock.now();
    const c = await this.kv.update<TurnRecord, TurnClaim>(K.turn, (cur) => {
      const out = claimTurn(cur, hash, inReplyTo, now);
      return out.ok && out.next ? { next: out.next, result: out } : { result: out };
    });
    if (!c.ok) return claimed(c.turn);
    if (c.turn) await this.kv.put(K.lastAnswerer, hash); // the agent answering the human now: Molty's fillers are its own
    return { ok: true, result: c.turn ? { turn: c.turn as unknown as JsonObject } : {} };
  }

  /**
   * A say / talk that answers a human turn: one `trace` entry `ev:"reply"` on that turn (its
   * listen job), attributed to the answering agent — when it called, its first audio, and its
   * own client_timing. Never throws (the trace must not break the answer).
   */
  private async replyTrace(id: string, op: "say" | "talk" | "ask" | "quick", args: JsonObject, timings: JsonObject) {
    const turn = isRecord(timings.turn) ? timings.turn : undefined;
    if (!turn || typeof turn.id !== "string") return;
    const by = (await this.kv.get<JobRecord>(K.job(id)))?.by;
    const data: JsonObject = { op, job: id };
    if (typeof turn.reply === "number") data.reply_ms = turn.reply;
    if (typeof turn.first_audio === "number") data.first_audio_ms = turn.first_audio;
    if (isRecord(args.client_timing)) data.client_timing = args.client_timing;
    await this.activity.record({ ts: this.clock.now(), kind: "trace", ev: "reply", job: turn.id, ...(by ? { agent: by.agent, who: by.who } : {}), data });
  }

  /** timings.turn of an answer: the call and its first audio, in ms after the utterance. */
  private answerTimings(args: JsonObject, firstAudioAt?: number): JsonObject {
    const turn = args.turn as unknown as { id: string; at: number };
    return turnTimings(turn, args.called as number, firstAudioAt);
  }

  // =====================================================================
  // While the human speaks (core/partials.ts, docs/AGENT-LINK.md "While the human speaks")
  // =====================================================================

  async draft(token: string, req: unknown): Promise<Outcome> {
    return this.logged(token, "draft", undefined, (setLoggedArgs) => this.draftNow(token, req, setLoggedArgs), REST_ROUTE_POLICY["POST /v1/devices/:id/draft"]);
  }

  /**
   * Holds a short opener for the open turn, based on one of its partials; its audio is synthesised
   * now, while the human still talks. One draft per agent per turn (a new one replaces it), at most
   * MAX_DRAFTS_PER_TURN made. Settled in endTurn.
   */
  private async draftNow(token: string, req: unknown, setLoggedArgs: (a: ValidatedActivityArgs | undefined) => void): Promise<Outcome> {
    const a = await this.agentAuth(token);
    if ("ok" in a) return a;
    const blocked = this.policyRefusal(a.rec, REST_ROUTE_POLICY["POST /v1/devices/:id/draft"], this.liveSocket()?.getMeta());
    if (blocked) return blocked;
    let args;
    try {
      args = validateDraft(req);
    } catch (e) {
      if (e instanceof CommandError) return fail(e.code, e.message);
      throw e;
    }
    setLoggedArgs(legacyActivityArgs(args as unknown as JsonObject));
    const turn = this.openTurn;
    if (!turn || turn.id !== args.turn_id || !this.turnLive(turn)) return this.turnClosed(args.turn_id);
    const caps = this.liveSocket()?.getMeta()?.caps;
    if (caps && !caps.includes("say")) return fail("unsupported", "this device has no speaker");
    const basedText = turn.chunker.textOf(args.based_on);
    if (basedText === undefined) return fail("invalid_args", `based_on must be the seq of a partial of this turn (1..${turn.chunker.seq} so far)`);
    if ((turn.drafts.get(a.hash)?.n ?? 0) >= MAX_DRAFTS_PER_TURN) return fail("rate_limited", `at most ${MAX_DRAFTS_PER_TURN} drafts per turn: keep the one you have`);
    const threshold = (await this.kv.get<SpeechStats>(K.speech))?.threshold ?? CALIBRATION.threshold.initial;
    const max = Math.min(args.max_new_words ?? threshold, threshold);
    // re-based on a newer partial with the same words: its audio is already (being) synthesised — keep it
    const same = turn.drafts.get(a.hash);
    const reuse = same && same.opener === args.opener && same.voice === args.voice && !(same.prepared.feed.done && same.prepared.feed.error !== undefined);
    // an opener that is one of the agent's quick phrases (or a built-in) plays from the phrase cache
    const prepared = reuse ? same.prepared : await this.prepareSpeech(args.opener, args.voice, "if_cached");
    if (!("pick" in prepared)) return fail(prepared.error, "no voice to pre-synthesise the opener with");
    // the human may have finished while the voice was picked
    if (this.openTurn !== turn || !this.turnLive(turn)) {
      if (!reuse) prepared.feed.end();
      return this.turnClosed(args.turn_id);
    }
    const prev = turn.drafts.get(a.hash);
    if (prev) {
      if (prev.prepared !== prepared) prev.prepared.feed.end();
      void this.appendEvent(DRAFT_DROPPED_EVENT, { turn_id: turn.id, based_on: prev.based_on, reason: "replaced" }, true, a.hash);
    }
    this.turnTrace(turn)?.draft(args.based_on, this.clock.now());
    turn.drafts.set(a.hash, {
      hash: a.hash,
      by: this.who(a),
      based_on: args.based_on,
      basedText,
      opener: args.opener,
      max_new_words: max,
      ...(args.voice ? { voice: args.voice } : {}),
      prepared,
      at: this.clock.now(),
      n: (prev?.n ?? 0) + 1,
    });
    return this.ride(a, { ok: true, result: { turn_id: turn.id, based_on: args.based_on, status: "held", max_new_words: max, threshold } });
  }

  async react(token: string, req: unknown): Promise<Outcome> {
    return this.logged(token, "react", undefined, (setLoggedArgs) => this.reactNow(token, req, setLoggedArgs), REST_ROUTE_POLICY["POST /v1/devices/:id/react"]);
  }

  /**
   * A mood over the listening animation while the human talks: screen only (the firmware's
   * `mood {react:true}` never counts as an explicit mood, so the turn's acknowledgement stays),
   * back to listening after reactShowMs, at most one per REACT_MIN_GAP_MS per Molty.
   */
  private async reactNow(token: string, req: unknown, setLoggedArgs: (a: ValidatedActivityArgs | undefined) => void): Promise<Outcome> {
    const a = await this.agentAuth(token);
    if ("ok" in a) return a;
    const blocked = this.policyRefusal(a.rec, REST_ROUTE_POLICY["POST /v1/devices/:id/react"], this.liveSocket()?.getMeta());
    if (blocked) return blocked;
    let args;
    try {
      args = validateReact(req);
    } catch (e) {
      if (e instanceof CommandError) return fail(e.code, e.message);
      throw e;
    }
    setLoggedArgs(legacyActivityArgs(args as unknown as JsonObject));
    const turn = this.openTurn;
    if (!turn || turn.id !== args.turn_id || !this.turnLive(turn)) return this.turnClosed(args.turn_id);
    // a mood needs firmware that shows it without counting it (cap react); a gesture is the device's
    // act (cap act), which never takes the screen from the listen in the first place
    const caps = this.liveSocket()?.getMeta()?.caps;
    const what = args.mood ?? args.action;
    if (args.mood !== undefined && !caps?.includes(REACT_CAP)) {
      return fail("unsupported", "this Molty's firmware can't show a react mood over its listening (no `react` in its caps): update Molty (molty_updates)");
    }
    if (args.action !== undefined && !caps?.includes(FEATURES.act.cap)) return fail("unsupported", "this Molty has no gestures (no `act` in its caps)");
    const now = this.clock.now();
    const wait = this.lastReactAt + REACT_MIN_GAP_MS - now;
    if (wait > 0) {
      this.turnTrace(turn)?.react(what, now, "rate_limited");
      return fail("rate_limited", `one react per ${REACT_MIN_GAP_MS / 1000} s on a Molty: try again in ${wait} ms`, { retry_after_ms: wait });
    }
    this.lastReactAt = now;
    const res = args.mood !== undefined ? await this.sendCmd("mood", { mood: args.mood, hold_s: 0, react: true }) : await this.sendCmd("act", { action: args.action });
    this.turnTrace(turn)?.react(what, now, res.ok ? "ok" : res.error);
    if (!res.ok) return res;
    turn.agentReacted = true; // the reflex yields to the agent for the rest of this turn
    await this.updateSpeech((s) => ({ ...s, totals: { ...s.totals, reacts: s.totals.reacts + 1 } }));
    // a gesture plays over the listening and ends by itself
    if (args.action !== undefined) return this.ride(a, { ok: true, result: { turn_id: turn.id, shown: args.action, next_after_ms: REACT_MIN_GAP_MS } });
    this.clock.clearTimeout(this.reactTimer);
    this.reactTimer = this.clock.setTimeout(() => {
      // back to listening — unless the human finished meanwhile (the device's own ack owns the screen then)
      if (this.openTurn !== turn || !this.turnLive(turn)) return;
      void this.sendCmd("mood", { mood: "listening", hold_s: 0, react: true });
    }, this.t.reactShowMs);
    return this.ride(a, { ok: true, result: { turn_id: turn.id, shown: args.mood, for_ms: this.t.reactShowMs, next_after_ms: REACT_MIN_GAP_MS } });
  }

  // ---------------- Molty's reflex (core/reflex.ts, docs/AGENT-LINK.md "Reflex") ----------------

  /** The owner's reflex setting for one box-streamed listen (undefined: off). */
  private reflexFor(buf: ListenBuffer, cfg: VoiceCfg): ReflexSession | undefined {
    const mode = cfg.reflex ?? "off";
    if (mode === "off") return undefined;
    const avail = { local: !!this.boxSocket()?.getMeta()?.box?.reflex, jev: !!this.reflexKeys.jev, openai: !!this.reflexKeys.openai };
    const session: ReflexSession = new ReflexSession({
      mode,
      compare: !!cfg.reflex_compare,
      avail,
      keys: this.reflexKeys,
      fetch: this.fetcher,
      clock: this.clock,
      bench: this.reflexBench,
      liveliness: cfg.liveliness ?? DEFAULT_LIVELINESS,
      // the session's profile (an unknown stored value falls back to the default there)
      fire: (pick, soft): Promise<string> => this.reflexFire(buf, pick, soft, session.profile.gapMs),
      note: (n) => buf.trace.reflex({ ...n, at: n.at - buf.trace.t0 }),
    });
    this.lastReflex = session;
    buf.trace.relay.reflex_cfg = { mode, engine: session.engine, lv: session.liveliness, ...(session.fallback ? { fb: session.fallback } : {}), ...(cfg.reflex_compare ? { compare: session.engines } : {}) };
    return session;
  }

  /** The box's classifier verdict for one reflex chunk (stt.reflex), while that listen runs. */
  private onBoxReflex(buf: ListenBuffer, f: Record<string, unknown>) {
    if (buf.ended || this.listenBuf !== buf) return;
    const v = parseBoxReflex(f);
    if (v) buf.reflex?.onLocal(v);
  }

  /**
   * The utterance category of `text` (the latest partial or final) for a context-picked filler: the
   * reflex's own answer for those words when it has one, else one call of the owner's reflex engine
   * (keywords when the reflex is off, keyless or failing). The filler-category seam of feat/quick-phrases.
   */
  async fillerCategory(text: string): Promise<{ category: UtteranceCategory; engine: ReflexEngine; ms: number }> {
    const latest = this.lastReflex?.latest;
    if (latest && latest.n === words(text).length) return { category: latest.cat, engine: latest.engine, ms: 0 };
    const mode = (await this.voiceCfg()).reflex ?? "off";
    const engine = mode === "off" ? "keywords" : resolveEngine(mode, { local: false, jev: !!this.reflexKeys.jev, openai: !!this.reflexKeys.openai }).engine;
    return categoryOf(text, { engine, keys: this.reflexKeys, fetch: this.fetcher, clock: this.clock });
  }

  /** Something owns Molty's screen besides the listen: a question, a pairing code, an update. */
  private async ownerScreen(): Promise<boolean> {
    if (this.pendingAsks.size) return true;
    if (await this.pairing.pending()) return true;
    return !!(await this.kv.get<UpdateRecord>(K.upd));
  }

  /**
   * Shows a reflex pick through the react path — screen only, never a sound: in full (REFLEX_SHOW)
   * or, a mild pick, as its softer gesture (REFLEX_SOFT). Not when the listen is over, an owner
   * screen is up, an agent reacted this turn (agents win) or within `gapMs` (the liveliness's) of
   * any react / reflex. Resolves "ok" or why not.
   */
  private async reflexFire(buf: ListenBuffer, pick: Exclude<ReflexPick, "none">, soft: boolean, gapMs: number): Promise<string> {
    const live = () => !buf.ended && this.listenBuf === buf;
    if (!live()) return "closed";
    const turn = this.openTurn?.id === buf.job ? this.openTurn : undefined;
    const glance = pick === "curious" && soft ? (this.reflexGlance % 2 ? "glance_right" : "glance_left") : undefined;
    const show: { mood: "happy" | "surprised" | "thinking" } | { action: string } = soft ? { action: glance ?? REFLEX_SOFT[pick] } : REFLEX_SHOW[pick];
    const caps = this.liveSocket()?.getMeta()?.caps;
    if ("mood" in show ? !caps?.includes(REACT_CAP) : !caps?.includes(FEATURES.act.cap)) return "unsupported";
    if (await this.ownerScreen()) return "screen";
    // after the reads: an agent's react or the listen's end may have come meanwhile
    if (!live()) return "closed";
    if (turn?.agentReacted || this.clock.now() - this.lastReactAt < gapMs) return "agent";
    if (this.clock.now() - this.lastReflexAt < gapMs) return "rate_limited";
    this.lastReflexAt = this.clock.now();
    if (glance) this.reflexGlance++;
    const res = "mood" in show ? await this.sendCmd("mood", { mood: show.mood, hold_s: 0, react: true }) : await this.sendCmd("act", { action: show.action });
    if (!res.ok) return res.error;
    if ("mood" in show) {
      this.clock.clearTimeout(this.reactTimer);
      this.reactTimer = this.clock.setTimeout(() => {
        // back to listening — unless the human finished meanwhile (the device's own ack owns the screen then)
        if (!live()) return;
        void this.sendCmd("mood", { mood: "listening", hold_s: 0, react: true });
      }, this.t.reactShowMs);
    }
    return "ok";
  }

  /** The open turn's listen trace (core/trace.ts), while its listen runs. */
  private turnTrace(turn: OpenTurn): ListenTrace | undefined {
    return this.listenBuf?.job === turn.id ? this.listenBuf.trace : undefined;
  }

  private turnClosed(turnId: string) {
    return fail("turn_closed", "that human turn is not open (they finished, or it is not the current turn): answer its utterance as usual", { turn_id: turnId });
  }

  async notes(token: string, req: NotesRequest): Promise<Outcome> {
    // the log keeps only the validated op and key, never the value (notes are private to their agent)
    const surfaceClass = REST_ROUTE_POLICY["PUT /v1/notes"];
    return this.logged(token, "notes", undefined, async (setLoggedArgs) => {
      const a = await this.agentAuth(token);
      if ("ok" in a) return a;
      const blocked = this.policyRefusal(a.rec, surfaceClass);
      if (blocked) return blocked;
      if (!isRecord(req) || !["list", "get", "put", "delete"].includes(req.action as string)) return fail("invalid_args", "action must be list, get, put or delete");
      const summary: JsonObject = { action: req.action as string };
      if ("key" in req && typeof req.key === "string" && NOTE_KEY_RE.test(req.key)) summary.key = req.key;
      setLoggedArgs(legacyActivityArgs(summary));
      const out = await notesOp(this.kv, a.hash, req, this.clock.now());
      return out.ok ? this.ride(a, out) : fail(out.error, out.message);
    }, surfaceClass);
  }

  /** Owner: how this Molty's human talks, the partial policy and the draft record (owner-key auth). */
  async speechStats(ownerKey: string, req: { action: "get" | "reset" }): Promise<Outcome> {
    const denied = await this.ownerAuth(ownerKey);
    if (denied) return denied;
    if (req.action === "reset") {
      await this.speechChain;
      await this.kv.delete(K.speech);
      await this.activity.record({ ts: this.clock.now(), kind: "settings", ev: "calibration", data: { reset: true } });
    }
    await this.speechChain;
    return { ok: true, result: speechSummary(await this.kv.get<SpeechStats>(K.speech)) as unknown as JsonObject };
  }

  // =====================================================================
  // Voice box (docs/AGENT-LINK.md "Voice box")
  // =====================================================================

  /** The voice socket's upgrade: a VOICE token of this device, nothing else. */
  async voiceAuth(token: string): Promise<Outcome<{ hash: string }>> {
    if (this.textOnly) return fail(VOICE_OFF);
    const a = await this.auth(token);
    if (!a) return fail("unauthorized", "unknown or revoked voice box token: pair the box again (molty-voice pair)");
    if (a.rec.role !== "voice") return fail("forbidden", 'this is an agent token: the voice socket takes a voice box token (pair with role "voice")');
    return { ok: true, result: { hash: a.hash } };
  }

  /** An authenticated voice socket: it replaces any earlier box connection. Used once its voice.hello arrives. */
  voiceOpen(sock: DeviceSocket, tokenHash: string): void {
    sock.setMeta({ stage: "voice", opened: this.clock.now(), tok: tokenHash });
    this.closeBoxes((_m, s) => !s.same(sock), CLOSE_REPLACED, "replaced by a newer voice box connection");
  }

  private async voiceMessage(sock: DeviceSocket, meta: SocketMeta, data: string | Uint8Array): Promise<void> {
    if (meta.retired) return; // closing: nothing it says counts any more
    if (typeof data !== "string") {
      if (!meta.box) return;
      const frame = decodeAudioFrame(data);
      if (frame) this.box.onAudio(sock, frame.header, frame.payload);
      return;
    }
    const frame = parseTextFrame(data);
    if (!frame) return;
    switch (frame.t) {
      case "ping":
        sock.sendText(PONG_TEXT);
        return;
      case "voice.hello":
        return this.onBoxHello(sock, meta, frame);
      case "tts.end":
      case "tts.word":
      case "stt.final":
      case "stt.partial":
      case "stt.turn_end":
      case "stt.hint":
      case "stt.trace":
      case "stt.reflex":
      case "opener.result":
      case "tts.text":
      case "tts.plan":
      case "tts.marks":
      case "front.reply":
      case "front.say":
      case "front.session":
      case "front.manners":
      case "front.known":
      case "front.show":
        if (meta.box) this.box.onText(sock, frame);
        return;
      default:
        return;
    }
  }

  private async onBoxHello(sock: DeviceSocket, meta: SocketMeta, f: Record<string, unknown>) {
    const str = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
    const voices = Array.isArray(f.voices) ? f.voices.filter((v): v is string => str(v, 200)).slice(0, 64) : [];
    if (!str(f.name, 64) || (f.version !== undefined && !str(f.version, 32)) || typeof f.stt !== "boolean" || typeof f.tts !== "boolean" || (f.reflex !== undefined && typeof f.reflex !== "boolean") || (f.engine !== undefined && !str(f.engine, 32))) {
      return sock.close(CLOSE_PROTOCOL, "malformed voice.hello");
    }
    // Unpaired since the upgrade (revoke / unpair / forget close it too, but never trust a stale socket).
    if (!meta.tok || !(await this.kv.get<TokenRecord>(K.token(meta.tok)))) return sock.close(CLOSE_UNAUTHORIZED, "voice box token revoked");
    const now = this.clock.now();
    // reflex: the box runs Molty's reflex classifier (stt.reflex; only boxes that say so are asked)
    const reflex = f.reflex === true && f.stt === true;
    // voice front v1 (core/front.ts): needs both halves
    const front = typeof f.front === "number" && f.front >= 1 && f.stt === true && f.tts === true;
    const stall = typeof f.front === "number" && f.front >= 2 && f.stt === true && f.tts === true;
    const engine = typeof f.engine === "string" ? f.engine : undefined;
    const defaultVoice = str(f.default_voice, 200) ? (f.default_voice as string) : undefined;
    const maskHolds = engine === "phone" && f.mask_holds === true;
    const was = meta.box;
    sock.setMeta({ ...meta, box: { stt: f.stt, tts: f.tts, ...(engine ? { engine } : {}), ...(defaultVoice ? { defaultVoice } : {}), ...(maskHolds ? { maskHolds } : {}), ...(reflex ? { reflex } : {}), ...(f.opener === true ? { opener: true } : {}), ...(front ? { front } : {}), ...(stall ? { stall } : {}) } });
    const since = was ? ((await this.kv.get<BoxInfo>(K.vbox))?.since ?? now) : now;
    await this.kv.put<BoxInfo>(K.vbox, { name: f.name as string, version: (f.version as string | undefined) ?? "", voices, stt: f.stt, tts: f.tts, ...(reflex ? { reflex } : {}), ...(front ? { front } : {}), ...(engine ? { engine } : {}), since });
    if (was?.front && !front) await this.ft.end("box_unavailable");
    if (front) void this.ft.boxed();
    const cfg = await this.voiceCfg();
    sock.sendText(JSON.stringify({ t: "voice.welcome", device_id: this.deviceId, mode: cfg.mode, voice: cfg.voice ?? null, ...(stall ? { stall: true } : {}) }));
    this.log("voice box connected", { device: this.deviceId, stt: f.stt, tts: f.tts });
    await this.activity.record({ ts: now, kind: "voice_box", ev: was ? "hello" : "connect", data: { name: f.name as string, stt: f.stt, tts: f.tts, ...(front ? { front: true } : {}), ...(engine ? { engine } : {}) } });
    void this.rewarmPhrases(); // auto mode: the box's voice speaks now; quick phrases follow it
  }

  /** The greeted voice box socket, if any. */
  private boxSocket(): DeviceSocket | undefined {
    return this.host.sockets().find((s) => {
      const m = s.getMeta();
      return m?.stage === "voice" && !!m.box && !m.retired;
    });
  }

  /** Closes voice sockets matching `match`, failing their in-flight requests first. */
  private closeBoxes(match: (m: SocketMeta, s: DeviceSocket) => boolean, code: number, reason: string) {
    for (const s of this.host.sockets()) {
      const m = s.getMeta();
      if (m?.stage !== "voice" || m.retired || !match(m, s)) continue;
      // Ineligible first (in its own attachment), then fail its requests, then close.
      s.setMeta({ ...m, retired: true });
      this.box.drop(s);
      s.close(code, reason);
    }
  }

  /** Closes the matching boxes for good (revoked / unpaired) and forgets the hello of a box no longer there. */
  private async forgetBox(match: (m: SocketMeta) => boolean, reason: string) {
    this.closeBoxes((m) => match(m), CLOSE_UNAUTHORIZED, reason);
    if (!this.host.sockets().some((s) => s.getMeta()?.stage === "voice" && !s.getMeta()?.retired)) await this.kv.delete(K.vbox);
  }

  /** Deletes every voice box token (one box per device) and closes their sockets; returns how many. */
  private async unpairBoxes(reason: string): Promise<number> {
    let n = 0;
    for (const [key, tok] of await this.kv.list<TokenRecord>("tok:")) {
      if (tok.role !== "voice") continue;
      await this.kv.delete(key);
      n++;
    }
    await this.forgetBox(() => true, reason);
    await this.kv.delete(K.vstat);
    return n;
  }

  private async voiceCfg(): Promise<VoiceCfg> {
    if (this.textOnly) return { mode: "off" };
    return (await this.kv.get<VoiceCfg>(K.voiceCfg)) ?? { mode: "auto", ...(this.defaultFirstWords !== "off" ? { first_words: this.defaultFirstWords } : {}) };
  }

  /**
   * Which provider serves one say (tts) or listen (stt), by `voice_mode`: auto = the box when
   * it is connected and offers it, else the cloud (env) provider; box = the box or
   * voice_box_offline; cloud = the env provider always.
   */
  private async pickVoice(kind: "tts" | "stt"): Promise<VoicePick> {
    const cfg = await this.voiceCfg();
    if (cfg.mode === "off") return { ok: false, error: VOICE_OFF, message: "voice is off: Molty is text only" };
    const cloud: VoicePick = { ok: true, provider: this.voice, name: this.voice.name, mode: cfg.mode, box: false, cfg };
    if (cfg.mode === "cloud") return this.voice.name === "box-only" ? { ok: false, error: BOX_OFFLINE, message: "no cloud voice is configured" } : cloud;
    const s = this.boxSocket();
    if (s?.getMeta()?.box?.[kind]) return { ok: true, provider: this.box, name: this.box.name, mode: cfg.mode, box: true, cfg };
    if (cfg.mode === "box" || this.voice.name === "box-only") {
      return { ok: false, error: BOX_OFFLINE, message: s ? `the voice box offers no ${kind.toUpperCase()}` : "no voice box is connected (voice_mode is box)" };
    }
    return cloud;
  }

  private async voiceIsOff(): Promise<boolean> {
    return (await this.voiceCfg()).mode === "off";
  }

  private async voiceName(): Promise<string> {
    const p = await this.pickVoice("tts");
    return p.ok ? p.name : p.error;
  }

  private async noteBoxStats(patch: BoxStats) {
    await this.kv.update<BoxStats, void>(K.vstat, (cur) => ({ next: { ...cur, ...patch }, result: undefined }));
  }

  /** The board sends its separate owner key only over its authenticated socket. */
  private async ownerAuth(ownerKey: string): Promise<Outcome | undefined> {
    const device = await this.kv.get<DeviceRecord>(K.device);
    if (!OWNER_KEY_RE.test(ownerKey) || !device?.owner_hash || !safeEqual(device.owner_hash, await sha256Hex(ownerKey))) {
      return fail("unauthorized", "read the owner key from Molty's local console");
    }
    if (this.admitDevice && !(await this.admitDevice("owner"))) return fail("rate_limited");
    return undefined;
  }

  async agents(ownerKey: string, req: AgentOwnerRequest): Promise<Outcome> {
    const denied = await this.ownerAuth(ownerKey);
    if (denied) return denied;
    if (req.action === "list") {
      const agents = [...await this.kv.list<TokenRecord>("tok:")]
        .filter(([, token]) => !token.role)
        .map(([key, token]) => ({
          id: key.slice(4),
          name: token.agent_name,
          created: token.created,
          ...(token.kid ? { kid: token.kid } : {}),
          ...(token.private ? { private: true } : {}),
        }));
      return { ok: true, result: { agents } };
    }
    return this.pairing.exclusive(async () => {
      const rec = await this.kv.get<TokenRecord>(K.token(req.id));
      if (!rec || rec.role) return fail("not_found");
      return this.revokeToken({ rec, hash: req.id });
    });
  }

  /** Owner (console) voice settings. */
  async voiceSettings(ownerKey: string, req: VoiceOwnerRequest): Promise<Outcome> {
    const denied = await this.ownerAuth(ownerKey);
    if (denied) return denied;
    if (req.action === "unpair") {
      const n = await this.unpairBoxes("voice box unpaired by the owner");
      if (n) await this.activity.record({ ts: this.clock.now(), kind: "voice_box", ev: "unpaired", data: { by: "owner" } });
      return { ok: true, result: { unpaired: n, ...(await this.voiceView()) } };
    }
    if (req.action === "set") {
      if (this.textOnly) return fail(VOICE_OFF);
      const cfg = await this.voiceCfg();
      if (req.mode !== undefined) {
        if (!VOICE_MODES.includes(req.mode as VoiceMode)) return fail("invalid_args", `mode must be one of ${VOICE_MODES.join(", ")}`);
        cfg.mode = req.mode as VoiceMode;
      }
      if (req.voice !== undefined) {
        if (req.voice === null || req.voice === "") delete cfg.voice;
        else if (typeof req.voice !== "string" || req.voice.length > 200 || /[\u0000-\u001f\u007f]/.test(req.voice)) {
          return fail("invalid_args", "voice must be a voice name of 1..200 printable characters, or null for the box's default");
        } else cfg.voice = req.voice;
      }
      if (req.reflex !== undefined) {
        if (!REFLEX_MODES.includes(req.reflex as ReflexMode)) return fail("invalid_args", `reflex must be one of ${REFLEX_MODES.join(", ")}`);
        if (req.reflex === "off") delete cfg.reflex;
        else cfg.reflex = req.reflex as ReflexMode;
      }
      if (req.reflex_compare !== undefined) {
        if (typeof req.reflex_compare !== "boolean") return fail("invalid_args", "reflex_compare must be true or false");
        if (req.reflex_compare) cfg.reflex_compare = true;
        else delete cfg.reflex_compare;
      }
      if (req.first_words !== undefined) {
        if (!FIRST_WORDS_MODES.includes(req.first_words as FirstWordsMode)) return fail("invalid_args", `first_words must be one of ${FIRST_WORDS_MODES.join(", ")}`);
        if (req.first_words === "off") delete cfg.first_words;
        else cfg.first_words = req.first_words as FirstWordsMode;
      }
      if (req.front !== undefined) {
        if (!FRONT_MODES.includes(req.front as FrontMode)) return fail("invalid_args", `front must be one of ${FRONT_MODES.join(", ")}`);
        if (req.front === "on") cfg.front = "on";
        else delete cfg.front;
      }
      if (req.liveliness !== undefined) {
        if (!isLiveliness(req.liveliness)) return fail("invalid_args", `liveliness must be one of ${LIVELINESS.join(", ")}`);
        if (req.liveliness === DEFAULT_LIVELINESS) delete cfg.liveliness;
        else cfg.liveliness = req.liveliness;
      }
      await this.kv.put<VoiceCfg>(K.voiceCfg, cfg);
      // kill switch: no front -> the conversation and the box's session end now
      if (!(await this.ft.serving())) {
        await this.ft.end("front_off");
        this.box.frontEnd("front_off");
      }
      await this.activity.record({ ts: this.clock.now(), kind: "settings", ev: "voice", data: { mode: cfg.mode, voice: cfg.voice ?? null, ...(req.front !== undefined ? { front: cfg.front ?? "off" } : {}), ...(req.reflex !== undefined || req.reflex_compare !== undefined ? { reflex: cfg.reflex ?? "off", reflex_compare: !!cfg.reflex_compare } : {}), ...(req.liveliness !== undefined ? { liveliness: cfg.liveliness ?? DEFAULT_LIVELINESS } : {}) } });
      void this.rewarmPhrases(); // quick phrases follow Molty's voice (core/phrases.ts)
    }
    return { ok: true, result: await this.voiceView() };
  }

  // ---------------- activity log (core/activity.ts) ----------------

  /** Owner: the whole merged timeline, or set "log transcripts" (owner-key auth, like voiceSettings). */
  async ownerActivity(ownerKey: string, req: ActivityOwnerRequest): Promise<Outcome> {
    const denied = await this.ownerAuth(ownerKey);
    if (denied) return denied;
    if (req.action === "set") {
      if (this.textOnly && req.keep_audio === true) return fail(VOICE_OFF);
      if (req.transcripts === undefined && req.keep_audio === undefined) return fail("invalid_args", "give transcripts and/or keep_audio (true or false)");
      if (req.transcripts !== undefined && typeof req.transcripts !== "boolean") return fail("invalid_args", "transcripts must be true or false");
      if (req.keep_audio !== undefined && typeof req.keep_audio !== "boolean") return fail("invalid_args", "keep_audio must be true or false");
      const before = await this.activity.settings();
      if (typeof req.transcripts === "boolean") await this.activity.setTranscripts(req.transcripts);
      if (typeof req.keep_audio === "boolean") await this.activity.setKeepAudio(req.keep_audio);
      const after = await this.activity.settings();
      // no transcripts means no audio either: what is kept goes now (and when keep_audio goes off)
      if (!after.transcripts || !after.keep_audio) await this.audioKeep.wipe();
      const changed: JsonObject = {};
      if (before.transcripts !== after.transcripts) changed.transcripts = after.transcripts;
      if (!!before.keep_audio !== !!after.keep_audio) changed.keep_audio = !!after.keep_audio;
      if (Object.keys(changed).length) await this.activity.record({ ts: this.clock.now(), kind: "settings", ev: "activity", data: changed });
    }
    const q = parseActivityQuery(req.action === "get" ? req.query : {});
    if (typeof q === "string") return fail("invalid_args", q);
    const page = await this.activity.query(q, { owner: true });
    const cfg = await this.activity.settings();
    return {
      ok: true,
      result: {
        ...page,
        transcripts: cfg.transcripts,
        keep_audio: !this.textOnly && !!cfg.keep_audio,
        audio: { turns: this.textOnly ? 0 : AUDIO_KEEP.turns, max_s: AUDIO_KEEP.maxMs / 1000, max_age_h: AUDIO_KEEP.maxAgeMs / 3600000 },
        limits: { max_age_h: ACTIVITY_LIMITS.maxAgeMs / 3600000, max_entries: ACTIVITY_LIMITS.chunkEntries * ACTIVITY_LIMITS.maxChunks },
      } as unknown as JsonObject,
    };
  }

  /** Owner: one kept listen's audio as WAV (owner-key auth; agents never reach this). */
  async ownerAudio(ownerKey: string, job: string): Promise<Outcome<{ wav: Uint8Array }>> {
    const denied = await this.ownerAuth(ownerKey);
    if (denied) return denied as Outcome<{ wav: Uint8Array }>;
    if (this.textOnly) return fail(VOICE_OFF);
    if (typeof job !== "string" || !job.startsWith(`${this.deviceId}.j_`)) return fail("not_found");
    const pcm = await this.audioKeep.get(job);
    if (!pcm) return fail("not_found", "no audio kept for this turn (keep audio is off, or it expired after 24 h)");
    return { ok: true, result: { wav: wav(pcm) } };
  }

  /** Agent: its own entries only (+ its jobs' device lines and the device's connects around them). */
  async activityLog(token: string, req: unknown): Promise<Outcome> {
    const a = await this.agentAuth(token);
    if ("ok" in a) return a;
    if (this.admitDevice && !(await this.admitDevice("agent"))) return fail("rate_limited");
    const { agent: _agent, ...params } = isRecord(req) ? req : {};
    const q = parseActivityQuery(params);
    if (typeof q === "string") return fail("invalid_args", q);
    return { ok: true, result: (await this.activity.query(q, { who: this.who(a).who })) as unknown as JsonObject };
  }

  /** What the owner chose in setup, for the agent. */
  private async setupChoices(): Promise<JsonObject> {
    const cfg = await this.voiceCfg();
    return { voice: cfg.mode, first_words: cfg.first_words ?? "off", reflex: cfg.reflex ?? "off" };
  }

  private async voiceView(): Promise<JsonObject> {
    const cfg = await this.voiceCfg();
    const tok = [...(await this.kv.list<TokenRecord>("tok:")).values()].find((t) => t.role === "voice");
    const connected = this.boxSocket();
    const info = await this.kv.get<BoxInfo>(K.vbox);
    const stats = (await this.kv.get<BoxStats>(K.vstat)) ?? {};
    const serving = async (k: "tts" | "stt") => {
      const p = await this.pickVoice(k);
      return p.ok ? p.name : p.error;
    };
    // the reflex: what each engine needs (local: a connected box with the classifier; jev / openai: the relay's key)
    const local = !!connected?.getMeta()?.box?.reflex;
    const avail = { local, jev: !!this.reflexKeys.jev, openai: !!this.reflexKeys.openai };
    const mode = cfg.reflex ?? "off";
    const sttServing = await serving("stt");
    const now = mode === "off" ? null : resolveEngine(mode, { ...avail, local: local && sttServing === "box" });
    return {
      mode: cfg.mode,
      voice: cfg.voice ?? null,
      cloud: this.voice.name,
      serving: { tts: await serving("tts"), stt: sttServing },
      first_words: { mode: cfg.first_words ?? "off", available: !!connected?.getMeta()?.box?.opener },
      front: await this.ft.view(cfg.front, cfg.mode, connected?.getMeta()?.box, (connected && info?.engine) || null),
      reflex: {
        mode,
        compare: !!cfg.reflex_compare,
        engines: { ...avail, keywords: true },
        // the engine the next listen would fire with (null: off), and why not the chosen one
        engine: now?.engine ?? null,
        ...(now?.fallback ? { fallback: now.fallback } : {}),
        timeout_ms: REFLEX.timeoutMs,
        liveliness: isLiveliness(cfg.liveliness) ? cfg.liveliness : DEFAULT_LIVELINESS,
      },
      box: {
        paired: !!tok,
        name: tok?.agent_name ?? null,
        paired_at: tok?.created ?? null,
        connected: !!connected,
        connected_since: connected && info ? info.since : null,
        reported_name: connected && info ? info.name : null,
        version: connected && info ? info.version : null,
        voices: connected && info ? info.voices : [],
        stt: connected && info ? info.stt : false,
        tts: connected && info ? info.tts : false,
        last: stats as JsonObject,
      },
    };
  }

  // ---------------- agent events: inbox ----------------

  /**
   * Serialized so concurrent frames cannot race the sequence counter. `relay`: relay-generated, not
   * rate-limited. `to`: one agent's token hash — only that agent reads it and only its webhook gets it.
   */
  private appendEvent(type: string, data: JsonObject, relay = false, to?: string): Promise<void> {
    return this.eventBus.appendEvent(type, data, relay, to);
  }

  /** Everything that rides along on a successful authenticated outcome: unread events, then the firmware notice. */
  private async ride<T>(a: { rec: TokenRecord; hash: string }, out: Outcome<T>): Promise<Outcome<T>> {
    if (!out.ok) return out;
    return this.withFwNotice(a, await this.eventBus.withInbox(a.hash, out));
  }

  private facts() {
    return this.updatesCtl.facts();
  }

  private withFwNotice<T>(a: { rec: TokenRecord; hash: string }, out: Outcome<T>): Promise<Outcome<T>> {
    return this.updatesCtl.withFwNotice(a, out);
  }

  async events(token: string, req: EventsRequest): Promise<Outcome> {
    const safeSince = typeof req?.since === "number" && Number.isInteger(req.since) && req.since >= 0 ? req.since : null;
    const safeWaitMs = typeof req?.wait_ms === "number" && Number.isFinite(req.wait_ms) ? Math.max(0, Math.min(Math.floor(req.wait_ms), INBOX_LIMITS.restWaitS * 1000)) : 0;
    return this.logged(token, "events", metadataActivityArgs({ since: safeSince, wait_ms: safeWaitMs }), () => this.eventBus.eventsNow(token, req), REST_ROUTE_POLICY["GET /v1/devices/:id/events"]);
  }

  private async withPoll<T>(key: string, waitMs: number, run: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
    if (!(waitMs > 0)) return run();
    const mine = this.polls.get(key) ?? 0;
    let total = 0;
    for (const n of this.polls.values()) total += n;
    if (mine >= INBOX_LIMITS.pollsPerToken || total >= INBOX_LIMITS.pollsPerDevice) {
      return fail("too_many_polls", `at most ${INBOX_LIMITS.pollsPerToken} concurrent waits per credential and ${INBOX_LIMITS.pollsPerDevice} per device`);
    }
    this.polls.set(key, mine + 1);
    try {
      return await run();
    } finally {
      const active = (this.polls.get(key) ?? 1) - 1;
      if (active) this.polls.set(key, active);
      else this.polls.delete(key);
    }
  }

  // ---------------- agent events: webhooks ----------------

  async webhook(token: string, req: WebhookRequest): Promise<Outcome> {
    const surfaceClass = REST_ROUTE_POLICY["PUT /v1/webhook"];
    const a = await this.auth(token);
    if (a && !a.rec.role) {
      const blocked = this.policyRefusal(a.rec, surfaceClass);
      if (blocked) return blocked;
    }
    if (!this.webhooksEnabled) return fail("forbidden", "webhook delivery is disabled on this relay");
    return this.logged(token, "webhook", undefined, (setLoggedArgs) => this.eventBus.webhookNow(token, req, setLoggedArgs), surfaceClass);
  }

  private dropDeliveries(hash: string) {
    return this.eventBus.dropDeliveries(hash);
  }

  private scheduleAlarm() {
    return this.eventBus.scheduleAlarm();
  }

  /** One alarm handles pairing expiry, kept audio and enabled webhook deliveries. */
  alarm(): Promise<void> {
    return this.eventBus.alarm();
  }

  // =====================================================================
  // Quick phrases and the auto filler (core/phrases.ts, docs/AGENT-LINK.md "Quick phrases")
  // =====================================================================

  async phrases(token: string, req: unknown): Promise<Outcome> {
    const surfaceClass = REST_ROUTE_POLICY["POST /v1/devices/:id/phrases"];
    return this.logged(token, "phrases", undefined, (setLoggedArgs) => this.phrasesNow(token, req, setLoggedArgs), surfaceClass);
  }

  private async phrasesNow(token: string, req: unknown, setLoggedArgs: (a: ValidatedActivityArgs | undefined) => void): Promise<Outcome> {
    const a = await this.agentAuth(token);
    if ("ok" in a) return a;
    const blocked = this.policyRefusal(a.rec, REST_ROUTE_POLICY["POST /v1/devices/:id/phrases"]);
    if (blocked) return blocked;
    let r;
    try {
      r = validatePhrasesRequest(req);
    } catch (e) {
      if (e instanceof CommandError) return fail(e.code, e.message);
      throw e;
    }
    setLoggedArgs(legacyActivityArgs(r as unknown as JsonObject));
    const key = K.phrases(a.hash);
    if (r.action === "set") {
      const add = r.phrases;
      const now = this.clock.now();
      const builtins = r.builtins;
      const merged = await this.kv.update<AgentPhrases, Phrase[] | undefined>(key, (cur) => {
        const m = mergePhrases(cur?.phrases ?? [], add);
        const b = builtins ?? cur?.builtins;
        return m ? { next: { phrases: m, at: now, ...(b === false ? { builtins: false } : {}) }, result: m } : { result: undefined };
      });
      if (!merged) return fail("invalid_args", `at most ${PHRASE_LIMITS.perAgent} phrases per agent: delete some first (molty_phrases {action:"delete", id})`);
      // their audio, in Molty's current voice, now (bounded: a slow voice keeps warming after the answer)
      await Promise.race([this.warmTexts(add.map((p) => p.text)), sleep(this.clock, PHRASE_LIMITS.warmBudgetMs)]);
    } else if (r.action === "delete") {
      const ids = r.ids;
      await this.kv.update<AgentPhrases, void>(key, (cur) => {
        if (!cur) return { result: undefined };
        const left = ids[0] === "*" ? [] : cur.phrases.filter((p) => !ids.includes(p.id));
        return { next: left.length || cur.builtins === false ? { ...cur, phrases: left } : null, result: undefined };
      });
    }
    return this.ride(a, { ok: true, result: await this.phraseView(a.hash) });
  }

  /** The list an agent sees: its own phrases, the built-ins, whether each is ready (cached) in Molty's current voice. */
  private async phraseView(hash: string): Promise<JsonObject> {
    const rec = await this.kv.get<AgentPhrases>(K.phrases(hash));
    const mine = rec?.phrases ?? [];
    const useBuiltins = rec?.builtins !== false;
    const v = await this.voiceNow();
    const ready = async (text: string) => (v.ok ? this.phraseCache.has(v.vkey, text) : false);
    const own: JsonObject[] = [];
    for (const p of mine) own.push({ id: p.id, text: p.text, ...(p.filler ? { filler: true } : {}), for: p.for ?? "any", ready: await ready(p.text) });
    const builtins: JsonObject[] = [];
    // builtins off: this agent neither uses nor sees them
    if (useBuiltins) for (const p of BUILTIN_PHRASES) builtins.push({ id: p.id, text: p.text, for: p.for ?? "any", ready: await ready(p.text), ...(mine.some((m) => m.id === p.id) ? { shadowed: true } : {}) });
    return { phrases: own, builtins, builtins_enabled: useBuiltins, limits: { per_agent: PHRASE_LIMITS.perAgent, text_max: PHRASE_LIMITS.textMax }, voice: v.ok ? v.pick.name : v.error };
  }

  /** An agent's phrase by id: its own first (it may shadow a built-in), else the built-in (unless it turned them off). */
  private async findPhrase(hash: string, id: string): Promise<Phrase | undefined> {
    const rec = await this.kv.get<AgentPhrases>(K.phrases(hash));
    return rec?.phrases.find((p) => p.id === id) ?? (rec?.builtins === false ? undefined : builtin(id, this.heardLanguage));
  }

  /**
   * Molty's filler pool now: the fillers (`filler: true`) of the agent that last answered a human
   * turn here; that agent has none → the built-ins, unless it turned them off (then no filler).
   */
  private async fillerPool(language?: "en" | "es"): Promise<{ pool: readonly Phrase[]; source: "agent" | "builtin"; owner?: string } | undefined> {
    const hash = await this.kv.get<string>(K.lastAnswerer);
    const rec = typeof hash === "string" ? await this.kv.get<AgentPhrases>(K.phrases(hash)) : undefined;
    const own = rec?.phrases.filter((p) => p.filler) ?? [];
    if (own.length) {
      const tok = await this.kv.get<TokenRecord>(K.token(hash!));
      return { pool: own, source: "agent", ...(tok ? { owner: tok.agent_name } : {}) };
    }
    if (rec?.builtins === false) return undefined;
    return { pool: builtinFillers(language), source: "builtin" };
  }

  /**
   * `quick {id, in_reply_to?, force?}`: a lead-in from the phrase cache (prepareSpeech "cache"),
   * answered at once ({job}). Claims the human's turn like a say. Right after Molty's own filler for
   * the same turn (and nothing from this agent since) it is skipped — `{skipped:"filled", filler}` —
   * so the human never hears two fillers in a row; `force` plays it anyway, queued behind the
   * filler. Its own follow-up say / talk queues behind it (startJob `after` / `lead`).
   */
  private async quick(hash: string, by: Who | undefined, args: JsonObject, inReplyTo?: string): Promise<Outcome> {
    const id = args.id as string;
    const phrase = await this.findPhrase(hash, id);
    if (!phrase) return fail("not_found", `no phrase "${id}": register it (molty_phrases set) or use a built-in: ${BUILTIN_PHRASES.map((p) => p.id).join(", ")}`);
    const pre = await this.claimCheck(hash, inReplyTo);
    if (!pre.ok) return pre;
    const lf = this.lastFill;
    const now = this.clock.now();
    if (args.force !== true && lf && lf.seq === this.agentSeq && now - lf.at < FILL_SKIP_MS && (inReplyTo === undefined || inReplyTo === lf.turn)) {
      return { ok: true, result: { skipped: "filled", phrase: phrase.id, filler: { phrase: lf.phrase, text: lf.text, ms_ago: now - lf.at }, hint: "Molty already said a filler for this turn: go straight to your answer (talk)" } };
    }
    const v = await this.voiceNow();
    if (!v.ok) return fail(v.error, v.message);
    const cached = await this.phraseCache.has(v.vkey, phrase.text);
    const jobArgs: JsonObject = { id: phrase.id, text: phrase.text, ...(phrase.marks ? { marks: phrase.marks } : {}) };
    const after = this.followUpOf(hash);
    const started = await this.startJob("quick", jobArgs, true, by, () => this.claimFor(hash, inReplyTo, now), { lead: hash, ...(after ? { after } : {}) });
    if (!started.ok) return started;
    if (after) this.noteFollow(after, started.result.job as string);
    return { ok: true, result: { job: started.result.job as string, phrase: phrase.id, text: phrase.text, cached } };
  }

  /** A quick phrase job (an agent's, or Molty's filler): the cached audio streamed as a say; thinking after it unless something follows. */
  private async runQuick(id: string, args: JsonObject, created: number, ready?: Promise<void>) {
    const text = args.text as string;
    const filler = args.filler === true;
    const pre = await this.prepareSpeech(text, undefined, "cache");
    const t0 = this.clock.now();
    if (ready) await ready;
    const waited = this.clock.now() - t0;
    await this.setJob(id, { status: "running" });
    const rev = this.screenRev;
    const r = "pick" in pre ? await this.speak(id, text, undefined, true, args.marks as SayMarks | undefined, pre) : pre;
    // Nothing queued behind it: back to thinking (the agent is still working on the answer) — sent
    // while this job still holds the speaker, so it never lands after the say that comes next.
    const followed = this.handoff?.after === id;
    const toWork = (args.marks as SayMarks | undefined)?.some((m) => m[1] === WORKING_MOOD);
    if (r.ok && !followed && !toWork && !(filler && args.ack === "off") && rev === this.screenRev && this.screenInFlight === 0 && this.pendingAsks.size === 0) this.thinking();
    this.releaseAudio(id); // the queued answer's say goes out now, not after the bookkeeping below
    if (!r.ok) return this.finishJob(id, { status: "failed", error: r.error });
    const cached = "pick" in pre && !pre.fresh;
    const timings: JsonObject = { queue: r.start - created, ...(waited ? { after_lead: waited } : {}), ...r.timings, total: this.clock.now() - created };
    if (isRecord(args.turn)) timings.turn = this.answerTimings(args, r.start + (r.timings.first_audio as number));
    this.logTimings(id, "quick", timings);
    const result: JsonObject = { phrase: args.id as string, text, ms: r.ms, cached, timings };
    if (filler) Object.assign(result, { filler: true, turn: args.for_turn as string, category: args.category as string, source: args.source as string, ...(typeof args.owner === "string" ? { owner: args.owner } : {}) });
    await this.finishJob(id, { status: "done", result });
    // the turn trace: an agent's quick answering a turn (ev "reply", op quick), Molty's own filler (ev "filler")
    if (filler && typeof args.for_turn === "string") {
      const data: JsonObject = {
        job: id,
        phrase: args.id as string,
        text,
        first_audio_ms: r.start + ((r.timings.first_audio as number) ?? 0) - (args.end_at as number),
        // why this one: the utterance's category (and who classified it), whose pool it came from
        category: args.category as string,
        classifier: args.classifier as string,
        source: args.source as string,
        ...(typeof args.owner === "string" ? { owner: args.owner } : {}),
      };
      await this.activity.record({ ts: this.clock.now(), kind: "trace", ev: "filler", job: args.for_turn, data });
    } else await this.replyTrace(id, "quick", args, timings);
  }

  /** Who speaks now and in which voice: the phrase cache's key. */
  private async voiceNow(): Promise<{ ok: true; pick: Extract<VoicePick, { ok: true }>; vkey: string; ttsVoice?: string } | { ok: false; error: string; message?: string }> {
    const p = await this.pickVoice("tts");
    if (!p.ok) return p;
    const ttsVoice = p.box ? p.cfg.voice : undefined;
    const box = p.box ? this.boxSocket()?.getMeta()?.box : undefined;
    const provider = box?.engine ? `${p.name}:${box.engine}` : p.name;
    return { ok: true, pick: p, vkey: `${provider}|${ttsVoice ?? box?.defaultVoice ?? ""}`, ...(ttsVoice !== undefined ? { ttsVoice } : {}) };
  }

  /** One synthesis per voice + text at a time (warming and a play share it); the result is cached. */
  private synthPhrase(v: { pick: Extract<VoicePick, { ok: true }>; vkey: string; ttsVoice?: string }, text: string): Promise<PhraseAudio | undefined> {
    const key = `${v.vkey}\n${text}`;
    let p = this.synthing.get(key);
    if (!p) {
      p = this.doSynth(v, text).finally(() => this.synthing.delete(key));
      this.synthing.set(key, p);
    }
    return p;
  }

  private async doSynth(v: { pick: Extract<VoicePick, { ok: true }>; vkey: string; ttsVoice?: string }, text: string): Promise<PhraseAudio | undefined> {
    const feed = new PcmFeed();
    await synthesize(v.pick.provider, splitSpeech(text, { streaming: v.pick.box }), { voice: v.ttsVoice }, feed, this.clock, this.t.ttsTimeoutMs);
    if (feed.error !== undefined) {
      this.log("phrase synthesis failed", { device: this.deviceId, error: errorCode(feed.error) });
      return undefined;
    }
    let pcm: Int16Array = new Int16Array(0);
    for (const p of feed.take()) pcm = concat(pcm, p);
    if (pcm.length === 0) return undefined;
    const audio: PhraseAudio = { text, pcm, cues: feed.takeCues(), voice: v.pick.name };
    try {
      await this.phraseCache.put(v.vkey, audio);
    } catch (e) {
      this.log("phrase cache write failed", { device: this.deviceId, error: errorCode(e) });
    }
    return audio;
  }

  /** Synthesises (and caches) the texts not cached yet in the current voice, a few at a time. */
  private async warmTexts(texts: string[]): Promise<void> {
    const v = await this.voiceNow();
    if (!v.ok) return;
    // a realtime box bills every line on its owner's key: no warming (made on first play)
    if (v.pick.box && this.boxSocket()?.getMeta()?.box?.front) return;
    const todo: string[] = [];
    for (const t of new Set(texts)) if (!(await this.phraseCache.has(v.vkey, t))) todo.push(t);
    const work = todo.slice(0, PHRASE_LIMITS.cacheEntries);
    const worker = async () => {
      for (let t = work.shift(); t !== undefined; t = work.shift()) await this.synthPhrase(v, t);
    };
    await Promise.all(Array.from({ length: Math.min(PHRASE_LIMITS.warmConcurrency, work.length) }, worker));
  }

  /** The filler pool's audio, warmed during the listen (only what is not cached yet: once per voice). */
  private async warmFillers(): Promise<void> {
    const p = await this.fillerPool();
    if (p) {
      const pool = p.source === "builtin" && this.boxSocket()?.getMeta()?.box?.engine === "phone" ? [...p.pool, ...builtinFillers("es")] : p.pool;
      await this.warmTexts(pool.map((x) => x.text));
    }
  }

  /**
   * The utterance's category for a context-picked filler — ONE path: Molty's reflex
   * (fillerCategory: the reflex's decision on those words, or one call of the owner's engine,
   * keywords when it is off), or RoomDeps.classifier when given. CLASSIFY_BUDGET_MS at most; a throw,
   * an unknown category or the deadline → the keywords. `by`: the engine that decided.
   */
  private async classify(text: string): Promise<{ category: UtteranceCategory; by: string }> {
    const valid = (c: unknown): c is UtteranceCategory => (UTTERANCE_CATEGORIES as readonly unknown[]).includes(c);
    try {
      if (this.classifier) {
        const c = await withTimeout(this.clock, Promise.resolve(this.classifier.classify(text)), CLASSIFY_BUDGET_MS, "classify_timeout");
        if (valid(c)) return { category: c, by: this.classifier.name };
      } else {
        const r = await withTimeout(this.clock, this.fillerCategory(text), CLASSIFY_BUDGET_MS, "classify_timeout");
        if (valid(r.category)) return { category: r.category, by: r.engine };
      }
    } catch (e) {
      this.log("filler classifier failed", { device: this.deviceId, classifier: this.classifier?.name ?? "reflex", error: errorCode(e) });
    }
    return { category: keywordCategory(text), by: "keywords" };
  }

  /** The voice changed (owner setting, the box came or went): re-synthesise what was in use, and every agent's phrases. */
  private async rewarmPhrases(): Promise<void> {
    try {
      const texts = await this.phraseCache.texts();
      for (const rec of (await this.kv.list<AgentPhrases>("phr:")).values()) for (const p of rec.phrases) texts.push(p.text);
      if (texts.length) await this.warmTexts(texts);
    } catch (e) {
      this.log("phrase rewarm failed", { device: this.deviceId, error: errorCode(e) });
    }
  }

  /** ms from now until Molty's own filler for this heard turn (absent: off, or nothing was heard). */
  private fillerIn(r: Extract<ListenResult, { ok: true }>): number | undefined {
    if (!r.fillerMs || !r.text.trim()) return undefined;
    return Math.max(0, r.endAt + r.fillerMs - this.clock.now());
  }

  /**
   * A human turn ended with words (`turn`: the listen / talk job): unless an agent does anything
   * (a job — a draft's opener too —, a mood, text, a gesture) after `seq` within the owner's delay
   * counted from the end of speech, Molty says a filler itself (fireFiller).
   */
  private armFiller(turn: string, r: Extract<ListenResult, { ok: true }>, seq: number) {
    this.cancelFiller();
    const delay = this.fillerIn(r);
    if (delay === undefined) return;
    const caps = this.liveSocket()?.getMeta()?.caps;
    if (caps && !caps.includes("say")) return;
    // the classifier and the pool lookup run NOW, in parallel with the delay: neither adds to it
    const w: FillWatch = { turn, seq, timer: undefined, endAt: r.endAt, text: r.text, category: this.classify(r.text), pool: this.fillerPool(r.language), ...(r.ack ? { ack: r.ack } : {}) };
    void w.category.then((c) => (w.settled = c));
    w.pool.catch(() => undefined); // cancelled before its moment: nobody awaits it
    w.timer = this.clock.setTimeout(() => {
      if (this.fillWatch !== w) return;
      this.fillWatch = undefined;
      void this.fireFiller(w);
    }, delay);
    this.fillWatch = w;
  }

  private cancelFiller() {
    if (this.fillWatch) this.clock.clearTimeout(this.fillWatch.timer);
    this.fillWatch = undefined;
  }

  private cancelHang() {
    if (this.hangWatch !== undefined) this.clock.clearTimeout(this.hangWatch);
    this.hangWatch = undefined;
  }

  /** Let the agent work in parallel. A late hold yields as soon as its reply takes the floor. */
  private async maskPhoneGap(turn: string, r: Extract<ListenResult, { ok: true }>, seq: number): Promise<void> {
    const t0 = this.clock.now();
    const history = (await this.activity.settings()).transcripts ? this.history.filter((m) => t0 - m.at <= OPENER.historyTtlMs) : [];
    const recent = this.recentHolds.filter((m) => t0 - m.at <= OPENER.historyTtlMs);
    const timing = r.timings.end_of_turn;
    const silence = isRecord(timing) && typeof timing.silence_ms === "number" ? timing.silence_ms : 240;
    // Leave a 1500 ms gap from the last word. Budget some of it for the frame and device hop.
    const due = r.endAt + Math.max(0, 1500 - Math.min(650, silence + 150));
    const [line] = await Promise.all([
      this.box.opener(r.text, history, this.t.openerDeadlineMs),
      sleep(this.clock, Math.max(0, due - this.clock.now())),
      this.runJob(turn, this.t.openerDeadlineMs),
    ]);
    if (this.agentSeq !== seq || this.audioJob || this.pendingAsks.size || !this.liveSocket() || this.listenBuf) {
      this.log("phone hold skipped", { why: this.agentSeq !== seq ? "answered" : "busy" });
      return;
    }
    const hold = line?.replace(/\[nod\]/gi, "").trim();
    const v = guardOpener(hold, r.text, history);
    if (!v.ok || recent.some((m) => m.text === v.text.toLocaleLowerCase())) return;
    const marks: SayMarks | undefined = line?.startsWith("[nod] ") ? [[0, "nod"]] : undefined;
    const started = await this.startJob("say", { text: v.text, first_words: true, ...(marks ? { marks } : {}) },
      true, undefined, undefined, { lead: RELAY_LEAD });
    if (!started.ok) return;
    const job = started.result.job as string;
    this.recentHolds = [...recent.slice(-7), { text: v.text.toLocaleLowerCase(), at: this.clock.now() }];
    this.line = { turn, job, text: v.text, words: speechWords(v.text), starts: [], samples: 0, playEnd: 0, ended: false };
    this.lastFill = { turn, job, phrase: "first_words", text: v.text, at: this.clock.now(), seq };
    await this.activity.record({ ts: this.clock.now(), kind: "trace", ev: "opener", job: turn, data: { say_job: job, text: v.text, ms: this.clock.now() - t0 } });
  }

  /**
   * First words (core/opener.ts), while the turn's listen still holds the audio lock: the box's small
   * model starts the reply, the guard decides, and the line plays at once with the agent's answer
   * queued behind it. With the setting on and a box that offers it this replaces the filler, also
   * when no line survives: silence, never a generic line. Returns what is being said.
   */
  private async firstWords(turn: string, r: Extract<ListenResult, { ok: true }>): Promise<string | undefined> {
    const box = this.boxSocket()?.getMeta()?.box;
    if ((await this.voiceCfg()).first_words !== "opener" || !box?.opener) return undefined;
    const human = r.text.trim();
    if (!human) return undefined;
    r.fillerMs = 0;
    const caps = this.liveSocket()?.getMeta()?.caps;
    if (caps && !caps.includes("say")) return undefined;
    if (box.maskHolds) {
      const hold = this.maskPhoneGap(turn, r, this.agentSeq).catch((e) => this.log("phone hold failed", { error: errorCode(e) }));
      this.background?.(hold);
      return undefined;
    }
    const t0 = this.clock.now();
    const history = (await this.activity.settings()).transcripts ? this.history.filter((m) => t0 - m.at <= OPENER.historyTtlMs) : [];
    const line = await this.box.opener(human, history, this.t.openerDeadlineMs);
    const ms = this.clock.now() - t0;
    const v = guardOpener(line, human, history);
    const why = line === undefined ? "no_line" : v.ok ? undefined : v.why;
    await this.activity.record({ ts: this.clock.now(), kind: "trace", ev: "opener", job: turn, data: { ms, ...(why ? { dropped: why } : {}), ...(line ? { text: line } : {}) } });
    if (!v.ok || this.audioJob !== turn || !this.liveSocket() || this.pendingAsks.size) return undefined;
    const seq = this.agentSeq;
    const started = await this.startJob("say", { text: v.text, first_words: true }, true, undefined, undefined, { takeover: turn, lead: RELAY_LEAD });
    if (!started.ok) return undefined;
    const job = started.result.job as string;
    this.line = { turn, job, text: v.text, words: speechWords(v.text), starts: [], samples: 0, playEnd: 0, ended: false };
    // an agent's quick right after it is skipped: the human already heard Molty start
    this.lastFill = { turn, job, phrase: "first_words", text: v.text, at: this.clock.now(), seq };
    if (hangs(v.text)) {
      this.hangWatch = this.clock.setTimeout(() => {
        this.hangWatch = undefined;
        if (this.agentSeq !== seq || this.audioJob || this.openTurn || this.pendingAsks.size || !this.liveSocket()) return;
        void this.startJob("say", { text: r.language === "es" ? "Dame un momento." : OPENER.closing, first_words: true }, true, undefined, undefined, { lead: RELAY_LEAD });
      }, this.t.openerHangMs);
    }
    return v.text;
  }

  /**
   * An answer to the turn while its first words play (or after them): the line stops where the
   * answer takes over and the answer says only what follows (core/opener.ts planReply). Only the
   * first answer of the agent that may answer the turn continues it; the log says how.
   */
  private async continued(args: JsonObject, field: "say" | "text", hash: string): Promise<JsonObject> {
    const { keep, ...rest } = args;
    if (keep !== undefined && !(typeof keep === "number" && Number.isInteger(keep) && keep >= 0 && keep <= MAX_KEEP_WORDS)) throw new CommandError("invalid_args", `keep must be an integer 0..${MAX_KEEP_WORDS} (the first words' word you continue after)`);
    const l = this.line;
    const say = args[field];
    if (!l || l.replied || typeof say !== "string") return rest;
    if (typeof args.in_reply_to === "string" && args.in_reply_to !== l.turn) return rest;
    if (!(await this.claimCheck(hash, l.turn)).ok) return rest; // another agent's turn: it is refused anyway
    const plan = planReply(say, linePlay(l), keep === undefined ? undefined : Math.min(keep, l.words.length));
    l.replied = true;
    this.stopLine(l, plan.stop);
    void this.activity.record({ ts: this.clock.now(), kind: "trace", ev: "opener", job: l.turn, data: { reply: plan.how, stop: plan.stop, words: l.words.length } });
    return plan.text ? { ...rest, [field]: plan.text } : rest;
  }

  /** The line plays `stop` words, no more (a stop it already went past is not possible: planReply knows). */
  private stopLine(l: LineState, stop: number) {
    if (l.ended) return;
    l.stop = stop;
    l.feed?.nudge(); // a streamer waiting for audio looks at the stop now
  }

  /**
   * `keep {words}`: the agent claims the line's first `words` words as the start of its reply (and
   * the turn): the line never plays past them. Too late for that (their audio has gone out): it
   * finishes the clause playing now, and the result says where (`late`). No `words`: where it is.
   */
  private async keep(hash: string, args: JsonObject, inReplyTo: string | undefined): Promise<Outcome> {
    const l = this.line;
    if (!l || l.replied || (inReplyTo !== undefined && inReplyTo !== l.turn)) return { ok: true, result: { keep: null, hint: "no first words to keep on this turn: answer as usual" } };
    const p = linePlay(l);
    const now = this.clock.now();
    const played = l.ended ? p.sent : Math.max(0, l.samples - Math.max(0, l.playEnd - now) * (SAMPLE_RATE / 1000));
    let playing = 0;
    while (!l.ended && playing < l.words.length && l.starts[playing] !== undefined && l.starts[playing]! <= played) playing++;
    const at = { words: l.words.length, playing: l.ended ? p.sent : playing, sent: p.sent, wpm: this.lineWpm };
    if (args.words === undefined) return { ok: true, result: { ...at, ...(l.keep !== undefined ? { keep: l.keep } : {}) } };
    const c = await this.claim(hash, l.turn);
    if (!c.ok) return c;
    this.agentSeq++; // the agent is answering: no filler, no closing
    const want = Math.min(args.words as number, l.words.length);
    const stop = l.ended ? p.sent : want >= p.sent ? want : clauseEnd(l.words, p.sent);
    l.keep = stop;
    this.stopLine(l, stop);
    await this.activity.record({ ts: now, kind: "trace", ev: "opener", job: l.turn, data: { keep: stop, asked: want, sent: p.sent } });
    return { ok: true, result: { keep: stop, ...(stop !== want ? { late: true } : {}), said: l.words.slice(0, stop).join(" "), ...at } };
  }

  private async remember(role: OpenerMessage["role"], text: string) {
    if (!(await this.activity.settings()).transcripts) {
      this.history = [];
      return;
    }
    this.history = pushHistory(this.history, { role, text, at: this.clock.now() });
  }

  private async noteSaid(text: string) {
    await this.remember("molty", text);
  }

  /** The filler's moment: only when no agent did anything since the turn and nothing owns the speaker, the screen or the floor. */
  private async fireFiller(w: FillWatch): Promise<void> {
    const skip = (why: string) => this.log("filler skipped", { device: this.deviceId, turn: w.turn, why });
    // everything that waits first; the checks and the start below run with no await in between.
    // The classifier had until now (it ran in parallel with the delay): not in yet → the keywords,
    // never a wait past the owner's delay.
    const { category, by: classifier } = w.settled ?? { category: keywordCategory(w.text), by: "keywords" };
    const src = await w.pool.catch(() => undefined); // a failed lookup: no filler, never a stray rejection
    if (!src) return skip("no_fillers"); // the answering agent turned the built-ins off and has none of its own
    const p = pickFiller(src.pool, category, this.lastFiller);
    if (!p) return skip("no_fit"); // nothing in the pool fits this kind of turn
    if (this.agentSeq !== w.seq) return skip("agent");
    if (this.audioJob || this.openTurn || this.pendingAsks.size || this.screenInFlight || !this.liveSocket()) return skip("busy");
    const id = p.id;
    const seq = this.agentSeq;
    // relay-owned lead-in: no agent, claims no turn; anyone's say / talk / quick queues right after it
    const jobArgs: JsonObject = {
      id: p.id,
      text: p.text,
      ...(p.marks ? { marks: p.marks } : {}),
      filler: true,
      for_turn: w.turn,
      end_at: w.endAt,
      category,
      classifier,
      source: src.source,
      ...(src.owner ? { owner: src.owner } : {}),
      ...(w.ack ? { ack: w.ack } : {}),
    };
    const started = await this.startJob("quick", jobArgs, true, undefined, undefined, { lead: RELAY_LEAD });
    if (!started.ok) return skip(started.error);
    this.lastFiller = id;
    this.lastFill = { turn: w.turn, job: started.result.job as string, phrase: id, text: p.text, at: this.clock.now(), seq };
  }

  // =====================================================================
  // Voice front (core/front.ts FrontTalk, docs/AGENT-LINK.md "Voice front")
  // =====================================================================

  private jobId() {
    return `${this.deviceId}.j_${b64urlEncode(randomBytes(12))}`;
  }

  /** firmware_too_old: an update unlocks `feature`. */
  private async outdated(feature: Parameters<typeof tooOld>[0], what: string) {
    const old = tooOld(feature, await this.facts(), await this.releases.latest("wait"));
    return old ? fail("firmware_too_old", `${what} needs Molty firmware ${old.needed} or newer; this Molty runs ${old.current}`, old) : undefined;
  }

  /** Auto mood, fire and forget. */
  private thinking(mood: "thinking" | "idle" = "thinking") {
    void this.sendCmd("mood", mood === "thinking" ? { mood, hold_s: this.t.thinkHoldS } : { mood }).then((m) => {
      if (!m.ok) this.log("auto mood failed", { device: this.deviceId, mood, error: m.error });
    });
  }


  // ---------------- waiter plumbing ----------------

  private waitOn(map: Map<string, Set<() => void>>, key: string, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let set = map.get(key);
      if (!set) map.set(key, (set = new Set()));
      const wake = () => {
        this.clock.clearTimeout(timer);
        signal?.removeEventListener("abort", wake);
        set!.delete(wake);
        if (set!.size === 0) map.delete(key);
        resolve();
      };
      const timer = this.clock.setTimeout(wake, ms);
      set.add(wake);
      // A caller that went away frees its waiter now, not at the deadline.
      signal?.addEventListener("abort", wake, { once: true });
    });
  }

  private notify(map: Map<string, Set<() => void>>, key: string) {
    for (const wake of [...(map.get(key) ?? [])]) wake();
  }
}

const claimed = (turn: string) => fail("turn_claimed", `another agent is already answering the human's turn ${turn}: stay quiet (or answer the next one)`, { turn_id: turn });

function viewOf(rec: JobRecord): JobView {
  const view: JobView = { job: rec.job, kind: rec.kind, status: rec.status };
  if (rec.result) view.result = rec.result;
  if (rec.error) view.error = rec.error;
  if (typeof rec.phase === "string") view.phase = rec.phase;
  if (typeof rec.detail === "string") view.detail = rec.detail;
  return view;
}
