// Shared types, constants, KV keys, and pure helpers for DeviceRoom and its sibling modules.

import {
  type JobView,
  type Outcome,
  type VoiceMode,
} from "./api.js";
import { bytesToPcm16 } from "./audio.js";
import { ACK_MODES } from "./commands.js";
import { type FirstWordsMode } from "./opener.js";
import { PcmFeed } from "./speech.js";
import { PartialChunker, PauseTracker } from "./partials.js";
import { type BoardMode, type E2EMode, type JsonObject } from "./protocol.js";
import { type Clock, type KV } from "./store.js";
import { type AgentEvent, CREATURE_EVENT, DND_EVENT, SCENE_EVENT } from "./events.js";
import type { ReleaseSource } from "./releases.js";
import type { GithubMetadata } from "./github.js";
import { PAIR_KEYS } from "./pairing.js";
import type { Resolver, WebhookRecord } from "./webhook.js";
import type { SttStream, VoiceProvider } from "../voice/types.js";
import type { Who } from "./activity.js";
import type { FrontSpeech } from "../voice/remote.js";
import type { Phrase, UtteranceClassifier } from "./phrases.js";
import type { ListenTrace, SeqOrder } from "./trace.js";
import type { DecodedAudio } from "./protocol.js";
import type { Liveliness, ReflexMode, ReflexSession, UtteranceCategory } from "./reflex.js";
import { DEFAULT_TIMINGS, type RoomTimings } from "./timings.js";

export { DEFAULT_TIMINGS, type RoomTimings };

export interface SocketMeta {
  /** hello: device not yet authenticated; live: the device; voice: a voice box (authenticated at upgrade). */
  stage: "hello" | "live" | "voice";
  opened: number;
  authenticating?: boolean;
  ipHash?: string;
  pairRequest?: string;
  frames?: { at: number; left: number };
  linkCodes?: { at: number; left: number };
  fw?: string;
  caps?: string[];
  board?: string;
  mode?: BoardMode;
  since?: number;
  /** voice: the box token's hash (revocation closes the socket). */
  tok?: string;
  /** voice: what the box offers, set by its voice.hello (absent = not greeted yet: not used). */
  box?: { stt: boolean; tts: boolean; engine?: string; defaultVoice?: string; maskHolds?: boolean; reflex?: boolean; opener?: boolean; front?: boolean; stall?: boolean };
  /**
   * voice: replaced / revoked / unpaired. Set BEFORE the socket is closed, in its own
   * serialized metadata (survives hibernation): the host may keep listing a closing socket
   * (Cloudflare's getWebSockets() includes CLOSING ones), and it must never be picked again.
   */
  retired?: boolean;
}

export interface DeviceSocket {
  sendText(text: string): void;
  sendBinary(bytes: Uint8Array): void;
  close(code: number, reason: string): void;
  getMeta(): SocketMeta | undefined;
  setMeta(meta: SocketMeta): void;
  same(other: DeviceSocket): boolean;
}

export interface SocketHost {
  sockets(): DeviceSocket[];
}

/** Firmware cap: say {cues:true} and frames with "w" word cues (the text follows the voice). */
export const SAY_CUES_CAP = "say_cues";
/** Firmware cap: `cmd say_cancel {job}` drops a say the relay gave up on. */
export const SAY_CANCEL_CAP = "say_cancel";
/** Firmware cap (with say_cues): say {marks:[[word, name]...]} fires each [mood]/[action] cue of the text at its word's cue. */
export const SAY_MARKS_CAP = "say_marks";
/** Word cues one frame header carries (each <= 17 B: the header stays under 512 B). */
export const SAY_CUES_PER_FRAME = 20;
/** Words of one say the device can cue (firmware LINK_CUE_WORDS): later words go uncued. */
export const SAY_CUE_WORDS = 512;
/** say: a first frame shorter than a full chunk waits at most this long for more audio... */
export const FIRST_FRAME_HOLD_MS = 100;
/**
 * ...or until it holds this much (160 ms). The device plays from its first frame; the voice
 * box (Kyutai) delivers 80 ms of audio every ~25 ms (3.2x real time, measured on the 4090,
 * also with the lookahead segment running), so 160 ms in hand leaves ~130 ms of slack for
 * the network where a full 320 ms chunk cost ~75 ms of waiting.
 */
export const FIRST_FRAME_MIN_SAMPLES = 2560;

/** Room-side cap on one job wait; surfaces apply their own (molty_wait / GET /v1/jobs: 8 s). */
export const JOB_WAIT_CAP_MS = 25000;

export interface RoomDeps {
  deviceId: string;
  kv: KV;
  clock: Clock;
  voice: VoiceProvider;
  host: SocketHost;
  timings?: Partial<RoomTimings>;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /** Host alarm: run `room.alarm()` at (or soon after) `at`. Replaces any earlier schedule. Without it webhooks are not delivered. */
  scheduler?: { setAlarm(at: number): Promise<void> };
  /** Outbound fetch for webhooks (default: global fetch). */
  fetch?: (req: Request) => Promise<Response>;
  /** Resolves a webhook host to its addresses for the SSRF guard; absent = literal checks only. */
  resolveHost?: Resolver;
  /** Latest firmware release (core/releases.ts); absent = always "unavailable". */
  releases?: ReleaseSource;
  /** The branch or tag whose packages/index.json is the catalog (pkg.available, core/catalog.ts); default main. */
  packagesRef?: string;
  github?: GithubMetadata;
  requireBoundId?: boolean;
  /** First words for a Molty whose owner never chose (a self-hosted relay's DEFAULT_FIRST_WORDS); default off. */
  defaultFirstWords?: FirstWordsMode;
  background?: (work: Promise<void>) => void;
  admitDevice?: (role: "agent" | "owner") => Promise<boolean>;
  enroll?: (ipHash: string) => Promise<boolean>;
  webhooksEnabled?: boolean;
  /** E2E policy on this relay: "required" | "optional" | "off" (default "optional"). */
  e2eMode?: E2EMode;
  /** The reflex's model engines (core/reflex.ts): Worker secrets TYPESAFE_API_KEY / OPENAI_API_KEY. Never logged. */
  reflexKeys?: { jev?: string; openai?: string };
  /**
   * Classifies the human's utterance for the auto filler (question / request / hard / other: core/phrases.ts
   * UtteranceClassifier). Default: Molty's reflex (fillerCategory: the owner's engine, keywords when off). Tests override it.
   */
  classifier?: UtteranceClassifier;
  /** Is there a voice in this listen's audio (core/voiced.ts hasVoice)? Tests whose clips are not voices override it. */
  voiced?: (pcm: Int16Array) => boolean;
}

export interface DeviceRecord {
  key_hash: string;
  claimed_at: number;
  room_id?: string;
  owner_hash?: string;
  forgotten?: boolean;
}

export interface TokenRecord {
  agent_name: string;
  created: number;
  /** "voice": a voice box (opens only the voice socket). Absent = an agent (every record before roles). */
  role?: "voice";
  webhook?: WebhookRecord;
  /**
   * Webhook configuration revision: +1 on every successful set and delete, so
   * "never configured" and "deleted" differ. Registrations compare it inside
   * one KV.update (atomic read-check-write). Revocation deletes the record.
   */
  wh_rev?: number;
  /** Legacy (skill versions, removed): may still sit on tokens minted before; ignored. */
  skill_seen?: number;
  /** Newest firmware release this agent was told about (fw_notice / molty_updates). */
  fw_seen?: string;
  calls?: { start: number; count: number };
  claimed?: true;
  kid?: string;
  private?: true;
}

/** The last hello's identity, kept for while the device is offline. */
export interface DevInfo {
  fw: string | null;
  board: string | null;
  caps: string[] | null;
  mode?: BoardMode | null;
  at: number;
}

/** The one molty_update in flight (storage-driven: survives eviction and the device's reboot). */
export interface UpdateRecord {
  job: string;
  from: string;
  to: string;
  /** confirm (on-screen question) | accepted | downloading | flashing | rebooting */
  phase: string;
  deadline: number;
  /** false: the `cmd update` ack never came (delivery unknown); tracked through the confirmation deadline anyway. */
  acked?: boolean;
}

export type WebhookWrite = "ok" | "gone" | "conflict";

export interface Delivery {
  tok: string;
  seq: number;
  attempt: number;
  due: number;
}

export interface RateRecord {
  start: number;
  n: number;
  dropped: number;
}

export interface JobRecord extends JobView {
  created: number;
  updated: number;
  /** The agent that started it (activity log attribution; never in a JobView). */
  by?: Who;
}

export interface PendingCmd {
  resolve(res: Outcome<JsonObject>): void;
  timer: unknown;
}

export interface ListenBuffer {
  job: string;
  chunks: Uint8Array[];
  bytes: number;
  ended: boolean;
  wake?: () => void;
  firstAt?: number;
  endAt?: number;
  /** Device end-of-speech verdict from the end frame (absent on older firmware). */
  reason?: string;
  speech_ms?: number;
  /** The automatic `thinking` mood was sent at end of speech. */
  thinking?: boolean;
  /** The device acknowledges this listen's end itself (cap `ack`; from the listen's ack): with
   *  it the relay sends no automatic `thinking`, and `idle` on an empty transcript only when the
   *  device put thinking up (not "off"). Absent: older firmware, the relay's moods as before. */
  deviceAck?: (typeof ACK_MODES)[number];
  /** `screenRev` when this listen began: automatic moods apply only while it is unchanged. */
  screenRev: number;
  /** Streaming STT (voice box): every chunk is pushed here as it arrives. */
  stream?: SttStream;
  /** When the STT backend called the end of the human's turn (the listen ended there). */
  turnEndAt?: number;
  /** Semantic end of turn is THE end: the device's VAD was turned off for this listen (voice box + listen_stop). */
  semantic?: boolean;
  /** A button held to talk: only its release (or the window) ends it, never an end of turn. */
  hold?: boolean;
  /** The streaming STT failed while the listen was open. */
  boxFailed?: boolean;
  /** The device's socket closed (or was replaced) before its end frame. */
  lost?: boolean;
  /** The socket went and the device may come back (cap `resume`): gives the listen up after resumeWindowMs. */
  holdTimer?: unknown;
  /** Moves the listen's backstop: its frames arrive late after a drop. */
  extend?: () => void;
  /** The device ended the listen with reason "error": its capture failed. */
  captureFailed?: boolean;
  /** The relay's voice check on the audio, once the listen is over (heardVoice). */
  voiced?: boolean;
  /** The auto filler delay for this turn (core/phrases.ts fillerMs of the listen's ack). */
  fillerMs?: number;
  /** The turn trace being gathered (core/trace.ts). */
  trace: ListenTrace;
  /** Where the box's end of turn spent its time (turnEndTiming). */
  turnEnd?: JsonObject;
  /** Frames in seq order (the device resends what failed; core/trace.ts SeqOrder). */
  order: SeqOrder<DecodedAudio>;
  /** Gives a seq gap up after TRACE_LIMITS.gapMs. */
  gapTimer?: unknown;
  /** The device's own end frame arrived (its `tr` summary is in the trace). */
  devEnd?: boolean;
  /** The relay ended the listen (the box's turn end / no_speech / failure): the device's end frame comes after. */
  relayEnded?: boolean;
  /** DeviceRoom.roomGen when it began: a forget since then voids its delayed writes. */
  roomGen: number;
  /** The box's word arrivals (its stt.partial): the human's pauses, for the calibration. */
  pauses: PauseTracker;
  /** Molty's own reactions to what the human says (core/reflex.ts), when the owner turned it on. */
  reflex?: ReflexSession;
  /** Voice front (core/front.ts): a front listen, the person speaking, ended for a queued answer. */
  front?: boolean;
  speaking?: boolean;
  yielded?: boolean;
}

/** A finished listen's trace, until its job's activity entry is written (finishJob). */
export interface JobTrace {
  trace: ListenTrace;
  audio: boolean;
  /** Resolves once the device's end frame came (or TRACE_TAIL_MS passed): absent = it already had. */
  tail?: Promise<void>;
}

/**
 * After a listen ended without the device's end frame (the box's turn end: the device stops
 * within ~100 ms), its frames still count for the trace (header diagnostics only, never audio)
 * for at most this long; the job's activity entry waits for it (the agent's result does not).
 */
export const TRACE_TAIL_MS = 3000;

/** Owner voice settings (KV `voicecfg`). */
export interface VoiceCfg {
  mode: VoiceMode;
  /** Default voice for the box when the agent gives none. */
  voice?: string;
  /** Molty's reflex (core/reflex.ts): which engine classifies what the human says (absent = off). */
  reflex?: ReflexMode;
  /** Reflex compare mode: every available engine runs on each chunk (trace), only `reflex` fires. */
  reflex_compare?: boolean;
  /** How lively the reflex is (core/reflex.ts REFLEX_LIVELINESS; absent = DEFAULT_LIVELINESS). */
  liveliness?: Liveliness;
  /** First words (core/opener.ts): the box's small model starts the reply (absent = off: the filler). */
  first_words?: FirstWordsMode;
  /** The voice front (core/front.ts), absent = off. */
  front?: "on";
}

/** The connected box's voice.hello (KV `vbox`). */
export interface BoxInfo {
  name: string;
  version: string;
  voices: string[];
  stt: boolean;
  tts: boolean;
  /** It runs the reflex classifier (stt.reflex). */
  reflex?: boolean;
  front?: boolean;
  engine?: string;
  since: number;
}

/** The box's last measured latencies (KV `vstat`). */
export interface BoxStats {
  stt_ms?: number;
  stt_at?: number;
  tts_first_audio_ms?: number;
  tts_at?: number;
}

/** Which provider serves one say / listen. */
export type VoicePick = { ok: true; provider: VoiceProvider; name: string; mode: VoiceMode; box: boolean; cfg: VoiceCfg } | { ok: false; error: string; message: string };

export type JobKind = "say" | "listen" | "talk" | "ask" | "update" | "quick" | "pkg";

/** How an ask ended: a tap (index + label) or no answer (reason). */
export type AskAnswer = { index: number; label: string; reason?: undefined } | { index: null; label: null; reason: "timeout" | "cancelled" | "offline" };

export interface PendingAsk {
  options: string[];
  resolve(a: AskAnswer): void;
}

export type SpeakResult = { ok: true; start: number; ms: number; timings: JsonObject; said?: string } | { ok: false; error: string };

export type ListenResult = (
  | { ok: true; opener?: string; language?: "en" | "es"; start: number; text: string; reason: string; speech_ms?: number; duration_ms: number; peak: number; rms: number; timings: JsonObject; ack?: string; pauses: PauseTracker; endAt: number; fillerMs: number; front?: boolean; yielded?: boolean }
  | { ok: false; error: string }
) & { trace?: ListenTrace; audio?: boolean };

/** Speech whose synthesis already started (a draft's opener, a queued follow-up, a quick phrase): speak() plays it. */
export interface Prepared {
  pick: Extract<VoicePick, { ok: true }>;
  feed: PcmFeed;
  at: number;
  /** The whole audio came from the phrase cache (core/phrases.ts): no TTS at all. */
  cached?: boolean;
  /** ...synthesised just now on a cache miss (then cached). */
  fresh?: boolean;
  /** Said by the voice front (core/front.ts). */
  front?: FrontSpeech;
}

/** The relay itself, as the owner of a lead-in (Molty's own filler): anyone's answer may follow it. */
export const RELAY_LEAD = "relay";

/**
 * The short lead-in playing now (a draft's opener, a quick phrase, or Molty's own filler) and who
 * owns it: that agent's next say / talk / quick (anyone's, behind the relay's filler) queues behind it
 * (startJob `after`) and starts the moment it ends. One mechanism for all three.
 */
export interface LeadPlay {
  job: string;
  /** An agent's token hash, or RELAY_LEAD. */
  hash: string;
  /** The job queued behind it. */
  follow?: string;
}

/** The auto filler armed for one human turn (in flight: a timer). */
export interface FillWatch {
  turn: string;
  timer: unknown;
  /** agentSeq when armed: anything an agent does after that stands the filler down. */
  seq: number;
  ack?: string;
  /** When the human stopped (relay clock). */
  endAt: number;
  /** The utterance's category for a context-picked filler (classified when armed, in parallel with the delay). */
  category: Promise<{ category: UtteranceCategory; by: string }>;
  /** The classifier's verdict once in (fireFiller never waits for it: not in yet -> the keywords). */
  settled?: { category: UtteranceCategory; by: string };
  /** The utterance (the keywords fallback when the classifier is not in by the filler's moment). */
  text: string;
  /** The filler pool, looked up when armed (in parallel with the delay). */
  pool: Promise<{ pool: readonly Phrase[]; source: "agent" | "builtin"; owner?: string } | undefined>;
}

/** One agent's held draft for the open turn (core/partials.ts). */
export interface HeldDraft {
  hash: string;
  by: Who;
  based_on: number;
  basedText: string;
  opener: string;
  max_new_words: number;
  voice?: string;
  prepared: Prepared;
  at: number;
  /** Drafts this agent made this turn (replacements included). */
  n: number;
}

/**
 * The open human turn: a shake's adopted listen, from its adoption until its utterance (or its
 * end without one). While it is open agents may only draft and react (human_speaking otherwise).
 */
export interface OpenTurn {
  id: string;
  startAt: number;
  chunker: PartialChunker;
  timer?: unknown;
  drafts: Map<string, HeldDraft>;
  /** An agent reacted during this turn: the reflex yields to it for the rest of the turn. */
  agentReacted?: boolean;
  /** What woke Molty: "shake" or the gesture bound to talk (the utterance's `input`). */
  input: string;
}

/** The opener being spoken for a turn, and who owns it (their follow-up queues behind it). */
export interface OpenerPlay {
  job: string;
  turn: string;
  hash: string;
  /** The draft outcome's time in the stats (a misfire turns that `used` around). */
  usedAt: number;
  /** When the opener's job ended. */
  endedAt?: number;
  /** Its owner's follow-up queued behind it (startJob `after`). */
  follow?: string;
  /** A misfire was counted for it already. */
  counted?: boolean;
}

/** Everything a listen recorded, as one PCM16 clip. */
export function listenPcm(buf: ListenBuffer): Int16Array {
  const all = new Uint8Array(buf.bytes);
  let o = 0;
  for (const c of buf.chunks) {
    all.set(c, o);
    o += c.byteLength;
  }
  return bytesToPcm16(all);
}

export function concat(a: Int16Array, b: Int16Array): Int16Array {
  if (a.length === 0) return b;
  const out = new Int16Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export const K = {
  device: "device",
  ...PAIR_KEYS,
  job: (id: string) => `job:${id}`,
  evRate: "evrate",
  ev: (seq: number) => `ev:${String(seq).padStart(12, "0")}`,
  whq: (hash: string, seq: number) => `whq:${hash}:${String(seq).padStart(12, "0")}`,
  /** Legacy keys (skill versions, removed): only cleared on reset. */
  skillEv: "skillev",
  origin: "origin",
  devinfo: "devinfo",
  upd: "upd",
  voiceCfg: "voicecfg",
  vbox: "vbox",
  vstat: "vstat",
  /** The latest human turn (shake to talk, core/turns.ts). */
  turn: "turn",
  /** An agent's quick phrases (core/phrases.ts). */
  phrases: (hash: string) => `phr:${hash}`,
  /** The token hash of the agent that last answered a human turn (whose fillers Molty uses). */
  lastAnswerer: "fillby",
  /** How this Molty's human talks: the calibration record (core/calibration.ts). */
  speech: "speech",
  /** The creature on its screen, as the device last reported it (events.ts creatureData). */
  creature: "creature",
  /** Do not disturb, as the device last reported it (its `dnd` event). */
  dnd: "dnd",
  /** The scene on its screen, as the relay follows it (core/screen.ts). */
  screen: "screen",
};

export const fail = (error: string, message?: string, details?: JsonObject): { ok: false; error: string; message?: string; details?: JsonObject } => ({
  ok: false,
  error,
  ...(message === undefined ? {} : { message }),
  ...(details ? { details } : {}),
});

/**
 * Commands refused while the human is talking (an open shake turn, `human_speaking`): they make a
 * sound or take the screen. (talk / ask likewise; `state` only when it patches.) Agents draft and react instead.
 */
export const VOICE_OFF = "voice_off";
export const PUBLIC_STATUS_EVENTS = new Set(["shake", "tap", "double_tap", "button", "ring", "rhythm", "wave", CREATURE_EVENT, DND_EVENT, SCENE_EVENT]);
export const HUSHED: readonly string[] = ["say", "quick", "listen", "mood", "show", "act"];

/** An event as agents see it: the internal recipient (`to`) never leaves the relay. */
export const publicEvent = ({ to: _to, ...ev }: AgentEvent): AgentEvent => ev;

/** Update phases a device reports between accept and its reboot. */
export const UPDATE_PHASES = ["accepted", "downloading", "flashing", "rebooting"];

export const NO_RELEASES: ReleaseSource = { latest: async () => ({ release: null, state: "unavailable", checked_at: null }) };
