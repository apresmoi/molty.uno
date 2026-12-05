// The room's timings (DeviceRoom's deps.timings; tests shorten them): every bound and window the relay keeps, and
// their production values. Kept out of room.ts (its size: plugin loaders read files below 256 KiB).

import { REACT_SHOW_MS, TALK_BUDGET_MS, THINK_HOLD_S } from "./commands.js";
import { FRONT } from "./front.js";
import { OPENER } from "./opener.js";
import { DEFAULT_PARTIAL_POLICY } from "./partials.js";

export interface RoomTimings {
  cmdTimeoutMs: number;
  helloTimeoutMs: number;
  pairWindowMs: number;
  ttsTimeoutMs: number;
  sttTimeoutMs: number;
  listenGraceMs: number;
  jobTtlMs: number;
  /** say streaming: samples per frame (<= 8192 for the 16 KB payload cap). */
  sayChunkSamples: number;
  /** say streaming: frames ahead of the device's playback (its TCP window: 32 KB). */
  sayLeadFrames: number;
  /** talk: after the stream's playback end, how long to wait for the device's say.done before opening the mic. */
  sayDoneGraceMs: number;
  /** A dropped device (cap `resume`) may come back this long after it went: its say and listen wait. */
  resumeWindowMs: number;
  /** A say is not picked up from audio sent longer ago than this: the moment has passed. */
  resumeMaxAgeMs: number;
  /** Automatic `thinking` hold after end of speech. */
  thinkHoldS: number;
  /** Longest a blocking talk call holds the request before answering {status:"pending"}. */
  talkBudgetMs: number;
  /** A talk heard the human and nobody read the result after this: it goes out as an `utterance`. */
  collectGraceMs: number;
  /** First words (core/opener.ts): how long the box may take, how long a line may hang. */
  openerDeadlineMs: number;
  openerHangMs: number;
  /** ask: after the device's own timeout_ms, how long the relay waits for its `answer` before resolving `timeout` itself. */
  askGraceMs: number;
  /** update: how long the on-screen "update?" waits for a tap (sent as timeout_ms); the relay adds askGraceMs. */
  updateConfirmMs: number;
  /** update: from the human's accept until the device is back on the new firmware. */
  updateMs: number;
  /** pkg.install: how long the on-screen "install?" waits for a tap (sent as timeout_ms). */
  pkgConfirmMs: number;
  /** pkg.install: from the cmd until the device's `pkg` event (the tap, the download, the hash check). */
  pkgInstallMs: number;
  /** voice box: after the listen ended, how long its streaming STT may take for the final text. */
  boxSttFinalMs: number;
  /** react: how long a react's mood shows before Molty returns to listening. */
  reactShowMs: number;
  /** partials: none before an open turn ran this long (PartialPolicy.lead_ms; a shorter turn gets none). */
  partialLeadMs: number;
  /** Voice front (core/front.ts FRONT). */
  frontWaitMs: number;
  frontSaidWaitMs: number;
}

export const DEFAULT_TIMINGS: RoomTimings = {
  cmdTimeoutMs: 6000, // under the Go CLI's 8 s per-call budget and the common 10 s agent tool-call cap
  helloTimeoutMs: 10000,
  pairWindowMs: 120000,
  ttsTimeoutMs: 20000,
  sttTimeoutMs: 30000,
  listenGraceMs: 5000,
  jobTtlMs: 15 * 60 * 1000,
  sayChunkSamples: 1600, // 100 ms, 3200 B (fits in one 4 KB device WS RX buffer)
  sayLeadFrames: 1, // <= 2 frames in flight
  sayDoneGraceMs: 2500,
  resumeWindowMs: 20000, // the device gives up at LINK_RESUME_WINDOW_MS (15 s), and the relay may notice later
  resumeMaxAgeMs: 20000,
  thinkHoldS: THINK_HOLD_S,
  talkBudgetMs: TALK_BUDGET_MS,
  collectGraceMs: 5000,
  openerDeadlineMs: OPENER.deadlineMs,
  openerHangMs: OPENER.hangMs,
  askGraceMs: 5000,
  updateConfirmMs: 60000,
  updateMs: 5 * 60 * 1000,
  pkgConfirmMs: 60000,
  pkgInstallMs: 120000, // the tap, then at most 256 KB to download and hash
  boxSttFinalMs: 5000,
  reactShowMs: REACT_SHOW_MS,
  partialLeadMs: DEFAULT_PARTIAL_POLICY.lead_ms,
  frontWaitMs: FRONT.waitMs,
  frontSaidWaitMs: FRONT.saidWaitMs,
};
