"""The realtime front engine: a realtime speech-to-speech model as Molty's outer voice.

The first provider is OpenAI's Realtime API over a server-to-server WebSocket. Everything below was
checked against developers.openai.com on 2026-11-27 (guides realtime-websocket, realtime-vad,
realtime-conversations, realtime-transcription, realtime-costs; the realtime API reference):

- connect  wss://api.openai.com/v1/realtime?model=<model>, header `Authorization: Bearer <key>`
           (the GA API needs no OpenAI-Beta header).
- audio    in and out `audio/pcm` at 24 kHz, 16-bit mono little endian (the only PCM rate it takes).
           Molty records and plays 16 kHz: in, 16k -> 24k (up 3 / down 2); out, 24k -> 16k (up 2 /
           down 3), both with the streaming polyphase resampler of molty_voice/audio.py, chunk by
           chunk as the audio arrives (no whole utterance is ever buffered).
- turns    server-side turn detection (semantic_vad by default, server_vad on request) ends the
           person's turn, with create_response OFF: the box itself asks for the reply on the commit
           (rule 1 below; live, an auto response was lost when turn detection went off right after
           the turn's end). `interrupt_response` is off: Molty cannot hear while it speaks (half
           duplex). Turn detection is on only during a listen (session.update at its start,
           turn_detection null at its end); a held listen (the button) has none at all: the release
           ends it, and the box commits and asks for the reply.
- state    one conversation, one place that decides (docs/AGENT-LINK.md "Voice front"): LISTENING, REPLYING,
           WAITING (the front handed the last turn to the agent: `_waiting_for`), IDLE (no session).
           1. every turn end of a front listen gets exactly ONE line, decided from the person's words (the
              transcript, HEARD_WAIT_S) and COMPOSED BY THE BOX (brief.py): small talk from a table, "Mm-hm?"
              for a hum, or a holding line from a template on their words (then WAITING); no words at all:
              "Sorry, say that again?";
           2. an agent line (tts front "inner", `turn`: the listen it answers) is voiced only when the front is
              WAITING for that turn (a bridge, then its words), and with no `turn` only when no conversation is
              going on; anything else is context only (tts.end absorbed at once, no session opened);
           3. EVERY response is a read-aloud of a given text, out of band (`conversation: "none"`, no tools):
              the model never generates a line itself (live, every rule attached to free generation broke).
           An opener ("Mm,"), rendered once per voice, plays while the line is made, timed to end as it starts.
           Inline [cues] are never spoken.
- one response at a time in the conversation: requests wait in a queue for `response.done`.
- usage    `response.done.response.usage` (input / output token details): summed per session.
           Audio is 1 token per 100 ms in and 1 per 50 ms out.

The key is the owner's, from the bridge's own config file (0600) or the environment: it is only
ever put in the Authorization header of this one connection; never logged, printed or sent to the relay.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import json
import logging
import random
import re
import time
from dataclasses import dataclass, field

import numpy as np
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import ConnectionClosed

from . import brief, chart, cues, framing, known, manners, prefill, stall
from .audio import DEVICE_RATE, Resampler, float_to_pcm16, pcm16_to_float
from .front import SendBin, SendJson, Usage, UsageBook

log = logging.getLogger("molty_voice")
# The websockets library logs the opening handshake's headers at DEBUG (the Authorization header with
# the key in it): this connection gets its own logger, held at WARNING whatever the app's logging says.
_ws_log = logging.getLogger("molty_voice.realtime.socket")
_ws_log.setLevel(logging.WARNING)

PROVIDER_RATE = 24000
# The model ended a turn: its own commit comes at once (within 2 ms in every live turn); without it this long,
# the box commits itself. A fallback only: no live turn has waited on it.
COMMIT_WAIT_S = 0.3
# Every reply waits for the person's words, this long at most: the turn is decided on them, never guessed.
# They came 0.26 to 0.91 s after the commit live (gpt-4o-mini-transcribe); none at all: "Sorry, say that again?".
HEARD_WAIT_S = 1.5
# The turn's decision (brief.CLASSIFY): one line of text. The talker's background: the agent's last lines, each this long.
VET_WORDS = 3  # a talker reply's first words, read before any of it sounds (brief.doesnt_know)
DECIDE_MAX_TOKENS = 200  # a cap, not a length: the line is a few tokens, the rest is room for reasoning
LINES, LINE_MAX, TURNS = 8, 300, 6
OPEN_S = 20.0  # a turn the front's line did not answer (brief.no_answer) takes the agent's answer this long after
VOICED = 6  # the agent's last voiced lines a line speaking up is compared with (brief.same_line)
# Who the agent is and its fresh facts (the relay keeps both per device): each at most this long.
PERSONA_MAX = FACTS_MAX = 1500
BODY_MAX = 300
CARDS_MAX = 4000  # the relay's budget (core/cards.ts CARDS.budget)
# realtime_opener_at_end: the quiet between the opener and its line is sent this far ahead of its playing, this long at most
GAP_LEAD_S, GAP_MAX_S = 0.15, 6.0
SHOW_WAIT_S = 4.0  # the relay runs a skill's scenes the box started (front.show) and answers (front.shown) within this
# A held listen has no turn detection: a 100 ms chunk this loud (about -46 dBFS) is the person speaking.
HOLD_VOICE_RMS = 0.005
# A held line's forced alignment (molty_voice/ctc.py) takes at most this long, plus this much a second of its audio
# (measured: 40 ms for a 2 s line, 100 ms for 6 s); past it, or failing, the line is cued from its envelope.
ALIGN_S, ALIGN_PER_S = 0.3, 0.03
# A provider error naming the key or the account: no session will work until the owner fixes it (a drive stops on it).
AUTH_ERROR = re.compile(r"key|token|auth|permission|quota|billing", re.I)
# A line still coming past its hold budget is aligned again as it comes, every this many new samples (250 ms).
STREAM_STEP = 4000


@dataclass
class _Listen:
    mid: str
    front: bool
    no_speech_s: float | None
    hold: bool = False  # held to talk: the release ends it, never the model
    text_later: bool = False  # the device takes a say's text as it grows (cap say_text): an opener may come first
    rs: Resampler = field(default_factory=lambda: Resampler(DEVICE_RATE, PROVIDER_RATE))
    samples: int = 0  # 16 kHz samples in
    speech: bool = False
    turned: bool = False
    committed: bool = False
    ended: bool = False
    replied: bool = False  # its one front response is asked for
    # the turn's end is the person's (the model heard them stop, or they released the button), never Molty's window
    # or a tap mid-speech: only then a reply starts before their words are in (live 2026-11-29: a 30 s window cut)
    speech_end: bool = True
    waiting_before: str | None = None  # the turn the front waited on when the person began this one (a "bye" keeps it)
    answers: str | None = None  # the listen opened after the staged wait's question on this turn: their answer is its context
    heard_text: str = ""  # the person's words (the transcript), once known
    partial: str = ""  # their words so far while they speak (a provider that sends molty.partial: the haru engine)
    heard: asyncio.Event = field(default_factory=asyncio.Event)  # set once the transcript is in (or there is none)
    finaled: bool = False
    item: str | None = None
    text: str = ""
    t_stop: float | None = None
    t_end: float | None = None


@dataclass
class _Speech:
    sid: str  # the stream id towards the relay (a tts id, or a front.reply id)
    kind: str  # reply | inner | wait | plain (a tts with the front off) | render (the opener, kept, never sent)
    asked: str = ""  # the exact text it reads aloud (every response is a read-aloud)
    listen: str | None = None  # reply: the listen it answers
    lst: _Listen | None = None
    rs: Resampler = field(default_factory=lambda: Resampler(PROVIDER_RATE, DEVICE_RATE))
    seq: int = 0
    samples: int = 0  # 16 kHz samples made (sent on once their words are cued: `al`, `pend`)
    al: cues.Aligner = field(default_factory=cues.Aligner)  # its words placed on its audio (molty_voice/cues.py)
    pend: list = field(default_factory=list)  # audio made, held until every word that can start in it is cued
    fwd: int = 0  # samples sent on
    plan: str = ""  # the whole text, known before the first sound (a composed or given line): its words are the cues
    said: str = ""  # the output transcript so far
    last_start: float = 0.0
    text_sent: str = ""
    text_final: bool = False
    t0: float = 0.0
    sent: float = 0.0  # its request went out
    first: float | None = None
    wait: bool = False  # reply: the agent's turn (a holding line)
    rid: str | None = None  # the provider's response id
    cancelled: bool = False
    dropped: bool = False  # wait: the agent's answer came first: never said (tts.end absorbed)
    faithful: bool = True  # inner: what it said holds every number, name and content word of `asked`
    announced: bool = False  # reply: front.reply sent
    opener: str = ""  # reply: "" | planned | playing | late | done
    opener_end: float | None = None
    held: list = field(default_factory=list)  # audio held while the opener goes out (render: all of it)
    aligning: bool = False  # its words are being placed by the forced aligner: the hold budget waits for it
    streaming: asyncio.Task | None = None  # past its budget: the forced aligner on the audio so far (_stream)
    aligned_n: int = 0  # ...up to this many samples
    talk: bool = False  # reply: the talker answers (SELF), generated in the conversation
    spec: bool = False  # a talker reply started at the turn's end, before the turn is decided: held until it is
    vetted: bool = True  # a talker reply is held until its first words show it is not a "don't know" (VET_WORDS)
    replaced: bool = False  # superseded by another speech for the same reply (same id): ends silently
    how: str = ""  # reply: why it was not asked of the classifier (identity, small talk, chit-chat), for the log
    item: str | None = None  # a generated reply's one output item (a second one is cut, never joined)
    reply: "_Speech | None" = None  # decide: the reply it decides
    prevet: list = field(default_factory=list)
    op: str = brief.OPENER  # reply: its opener's word (one of realtime_fillers)
    heard_line: bool = False  # its line's own audio came (after the opener)
    gap_from: int = 0  # samples on its stream when the opener ended (realtime_opener_at_end: quiet follows until the line)
    ended: bool = False
    marks: list = field(default_factory=list)  # its inline cues, [word, name] on the words the device shows (tts.marks)
    stall: str = ""  # wait: the staged wait's move (stall.py: reflect, ask, remark, aside, honest)
    dropped_word: str = ""  # ...the interjection it began with, dropped (the final transcript comes with it)  # a talker reply's audio after the opener, held until its first words are vetted


def _user(text: str) -> dict:
    return {"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}


def realtime_url(base: str, model: str) -> str:
    sep = "&" if "?" in base else "?"
    return f"{base}{sep}model={model}"


class RealtimeFront:
    """One realtime session at a time, opened on the first request and kept across turns (the model
    remembers the conversation), closed on idle, at the owner's limits, on `end` and on disconnect."""

    def __init__(self, cfg, send_json: SendJson, send_bin: SendBin, *, connect=ws_connect, book: UsageBook | None = None,
                 on_available=None):
        self.cfg = cfg
        self.key = cfg.front_key()
        self._send_json = send_json
        self._send_bin = send_bin
        if cfg.realtime_record:  # every session's events written down (molty_voice/record.py), to replay them
            from .record import recording

            connect = recording(connect, cfg.realtime_record, {"model": cfg.realtime_model, "voice": cfg.realtime_voice, "turn": cfg.realtime_turn})
        self._connect = connect
        self.book = book or UsageBook(None)
        self._on_available = on_available  # called when the daily cap is reached or a new day frees it
        self._ws = None
        self._reader: asyncio.Task | None = None
        self._watch: asyncio.Task | None = None
        self._open_lock = asyncio.Lock()
        self._send_lock = asyncio.Lock()
        self._vad_on = False
        self.opened_at = 0.0
        self.last_activity = 0.0
        self.usage = Usage()
        self._listen: _Listen | None = None
        self._items: dict[str, _Listen] = {}
        self._queue: list[_Speech] = []
        self._creating: _Speech | None = None
        self._active: _Speech | None = None
        self._n = 0
        self._persona = ""  # who the agent is (front {context, persona}), in every session's brief: none, a neutral voice
        self._facts = ""  # the agent's fresh facts (front {context, facts}), replaced as they change
        self._clips: dict[str, np.ndarray] = {}  # fixed lines' rendered audio (ACK, AGAIN, the identity lines), per voice
        self._cards = ""  # what Molty and its skills do (front {context, cards}: the relay's TALKER.md cards)
        self._manners: list[str] = []  # the person's standing rules (manners.py; the relay keeps them per device)
        self._known = ""  # what the talker knows about the person (known.py; the relay's front:known)
        self._asked_birthday = False  # the last turn asked for it (the chart): a date in this one is the answer
        self._skills = chart.skills_dir(getattr(cfg, "skills", ""))  # Molty's skills: the chart's script (chart.py)
        self._shows: dict[str, asyncio.Future] = {}  # front.show id -> the relay's front.shown
        self._body = ""  # the device's creature (front {context, body}): said only when asked what or where it is
        self._agent = ""  # the agent's paired name (the relay tells it): the talker speaks as it, persona or not
        self._lines: list[str] = []  # everything the agent said lately (voiced or not), with what it answered: LINES caps
        self._turns: list[tuple[str, str]] = []  # the conversation's last turns: (what the person said, what Molty said)
        self._heard_of: dict[str, str] = {}  # listen id -> what the person said in it (an agent line's question)
        self._waiting_for: str | None = None  # WAITING: the listen whose turn the front handed to the agent
        self._handed: dict[str, float] = {}  # listen id -> when the front handed it to the agent (survives new turns & idle close)
        self._waiting_heard = ""
        self._voiced: list[str] = []
        self._open: dict[str, float] = {}  # listen id -> when the front's non-answer to it ended: the agent's answer is wanted  # the agent's lines voiced lately (VOICED): a repeat of one is context  # ...and what the person said in it (the "still on it" line names it)
        self._talking = False  # a conversation is going on: a front listen ran in this session
        self.opener: np.ndarray | None = None  # brief.OPENER rendered in this voice (16 kHz), once on disk
        self._filled = ""  # the last turn's opener word (the next one is another: brief.filler)
        # the provider drafts the turn while the person speaks (session.created molty.early: the haru engine): it gets
        # the box's context for that at each front listen (molty.context)
        self._early = False
        self._ahead_ms = 750.0  # a read-aloud's request to its first audio, as measured (the opener is timed on it)
        self.ctc = None  # the forced aligner (molty_voice/ctc.py), loaded once at the box's start (warm)
        self._align_tried = False
        self._aligned: dict[tuple[str, int], list[int] | None] = {}  # the fixed lines' word starts, aligned once per clip
        # the staged wait (realtime_stall "staged", molty_voice/stall.py), on a relay that plays the box's own lines
        self.stall_ok = False  # (voice.welcome stall: true)
        self._stall_task: asyncio.Task | None = None
        self._stall_n = 0  # handed-off turns so far (the kinds rotate)
        self._stall_last = ""  # the kind said last (never twice running, across turns too)
        self._stall_lines: dict[str, dict] = {}  # turn -> the provider's lines for its moves (molty.stall)
        self._stall_said: list[str] = []  # the wait's lines said lately (never one again)
        self._stall_acked: set[str] = set()  # turns the agent sent progress on (it acknowledged them)
        self._asked: str | None = None  # the turn whose wait asked a question just now: the next listen answers it
        self._alias: dict[str, str] = {}  # the listen that answered it -> that turn (an agent line for either answers it)
        self._sound_until = 0.0  # when Molty's last line ends sounding, about (its first audio + its length)
        self.capped = False
        self.close_reason = ""
        self.last_error = ""  # the provider's last error this session ("<code>: <message>", scrubbed)
        # why the provider will not serve this box: an auth error, or a session that died before its first reply
        self.fatal = ""

    async def warm(self) -> None:
        """The word aligner, chosen once at the box's start (never on a line): forced alignment (ctc.py) when
        realtime_align is "ctc" and it is installed, else the envelope (cues.py); one log line says which and why."""
        if self._align_tried:
            return
        self._align_tried = True
        why = f"realtime_align is {self.cfg.realtime_align!r}"
        if self.ctc is None and self.cfg.realtime_align == "ctc":
            from . import ctc

            t0 = time.monotonic()
            self.ctc, why = await asyncio.to_thread(ctc.load)
            if self.ctc is not None:
                why += f", loaded in {time.monotonic() - t0:.1f} s"
        log.info("front: word cues by %s (%s)", "forced alignment" if self.ctc is not None else "the audio's envelope", why)

    # ---------------- availability and limits ----------------

    def available(self) -> bool:
        return bool(self.key) and not self._over_cap()

    def _over_cap(self) -> bool:
        cap = self.cfg.realtime_daily_minutes
        if cap <= 0:
            return False
        live = time.monotonic() - self.opened_at if self._ws is not None else 0.0
        return self.book.used_s() + live >= cap * 60

    async def _watchdog(self) -> None:
        while self._ws is not None:
            await asyncio.sleep(1.0)
            now = time.monotonic()
            busy = self._listen is not None and not self._listen.ended or self._active is not None or self._creating is not None
            if not busy and now - self.last_activity > self.cfg.realtime_idle_s:
                await self._close("idle")
            elif now - self.opened_at > self.cfg.realtime_max_session_s:
                await self._close("max_session")
            elif self._over_cap():
                await self._close("daily_cap")

    async def tick_day(self) -> None:
        """A new day lifts the cap (the bridge calls it now and then)."""
        if self.capped and not self._over_cap():
            self.capped = False
            log.info("realtime: a new day, the daily minutes are back")
            if self._on_available:
                await self._on_available()

    # ---------------- the provider socket ----------------

    def _turn_detection(self) -> dict:
        td = {"create_response": False, "interrupt_response": False}  # the box asks for each reply itself (_reply)
        if self.cfg.realtime_turn == "server":
            return {"type": "server_vad", "threshold": 0.5, "prefix_padding_ms": 300, "silence_duration_ms": self.cfg.realtime_silence_ms, **td}
        return {"type": "semantic_vad", "eagerness": self.cfg.realtime_eagerness, **td}

    def _session(self) -> dict:
        audio_in = {"format": {"type": "audio/pcm", "rate": PROVIDER_RATE}, "turn_detection": None,
                    "noise_reduction": {"type": "near_field"}}
        if self.cfg.realtime_transcribe:
            audio_in["transcription"] = {"model": self.cfg.realtime_transcribe}
        return {
            "type": "realtime",
            "output_modalities": ["audio"],
            "instructions": self._instructions(),
            "audio": {"input": audio_in, "output": {"format": {"type": "audio/pcm", "rate": PROVIDER_RATE}, "voice": self.cfg.realtime_voice}},
            "tools": [],
            "max_output_tokens": self.cfg.realtime_max_output_tokens,
        }

    async def _ensure(self) -> bool:
        """The session, opened when needed (turn detection off until a listen). False: unavailable."""
        async with self._open_lock:
            if self._ws is None:
                if not self.key:
                    log.warning("realtime: no key configured (realtime_key in the config, or MOLTY_REALTIME_KEY / OPENAI_API_KEY)")
                    return False
                if self._over_cap():
                    await self._cap_reached()
                    return False
                url = realtime_url(self.cfg.realtime_url, self.cfg.realtime_model)
                t0 = time.monotonic()
                try:
                    self._ws = await self._connect(url, additional_headers={"Authorization": f"Bearer {self.key}"}, ping_interval=20,
                                                   max_size=1 << 24, open_timeout=10, logger=_ws_log)
                except Exception as e:  # noqa: BLE001 - never echo the request (it carries the key)
                    log.warning("realtime: could not open a session: %s", _why(e))
                    self.fatal = self.fatal or f"could not open a session: {_why(e)}"
                    self._ws = None
                    return False
                self.opened_at = self.last_activity = time.monotonic()
                self.usage = Usage()
                self.close_reason = self.last_error = ""
                self._vad_on = False
                await self._send({"type": "session.update", "session": self._session()})
                if self.cfg.realtime_reasoning:  # on its own: a model without it refuses only this (su_reasoning)
                    await self._send({"type": "session.update", "event_id": "su_reasoning",
                                      "session": {"type": "realtime", "reasoning": {"effort": self.cfg.realtime_reasoning}}})
                self._reader = asyncio.create_task(self._read(self._ws))
                self._watch = asyncio.create_task(self._watchdog())
                log.info("realtime: session open (%s, voice %s, %s turns) in %.0f ms", self.cfg.realtime_model, self.cfg.realtime_voice,
                         self.cfg.realtime_turn, (time.monotonic() - t0) * 1000)
                log.info("realtime: the talker speaks for %s (persona %d chars, facts %d chars, %d agent lines, %d turns)",
                         self._agent or "an agent not named yet", len(self._persona), len(self._facts), len(self._lines), len(self._turns))
                await self._send_json({"t": "front.session", "state": "open", "model": self.cfg.realtime_model})
                if self.cfg.realtime_opener and self.opener is None:
                    await self._render_opener()
                fill = tuple(f for f in self.cfg.realtime_fillers if f != brief.OPENER) if self.cfg.realtime_opener else ()
                for line in (brief.ACK, brief.AGAIN) + fill + tuple(brief.identity_line(self._agent, n) for n in range(3) if self._agent):
                    if self.cfg.realtime_clips and self._clip(line) is None:  # the fixed lines, once per voice: instant
                        self._enqueue(_Speech(sid=self._new_id(), kind="render", asked=line))
            self.last_activity = time.monotonic()
            return True

    async def _vad(self, td: dict | None) -> None:
        """Turn detection on (td) for a listen, or off (None) between listens: a new setting resets its state."""
        if td is None and not self._vad_on:
            return
        self._vad_on = td is not None
        await self._send({"type": "session.update", "session": {"type": "realtime", "audio": {"input": {"turn_detection": td}}}})

    async def _send(self, ev: dict) -> None:
        ws = self._ws
        if ws is None:
            return
        async with self._send_lock:
            try:
                await ws.send(json.dumps(ev, separators=(",", ":")))
            except ConnectionClosed:
                pass

    async def _cap_reached(self) -> None:
        if not self.capped:
            self.capped = True
            log.warning("realtime: the daily limit of %s minutes is reached: no more sessions today", self.cfg.realtime_daily_minutes)
            if self._on_available:
                await self._on_available()

    async def _close(self, reason: str) -> None:
        ws, self._ws = self._ws, None
        self._talking, self._waiting_for, self._asked = False, None, None
        if self._stall_task is not None:
            self._stall_task.cancel()
        if ws is None:
            return
        self.close_reason = reason
        with contextlib.suppress(Exception):
            await ws.close()
        for t in (self._reader, self._watch):
            if t is not None and t is not asyncio.current_task():
                t.cancel()
        secs = time.monotonic() - self.opened_at
        cost = self.usage.cost(self.cfg.realtime_model)
        if reason.startswith("provider_closed") and (self.last_error or not self.usage.responses):
            self.fatal = self.fatal or self.last_error or f"the session closed before its first reply ({reason})"
        why = f"{reason}: {self.last_error}" if self.last_error else reason  # what failed the lines in flight
        self.book.add(secs, {"at": int(time.time()), "s": round(secs, 1), "reason": reason, **self.usage.to_json()})
        u = self.usage
        log.info("realtime: session closed (%s) after %.1f min: %d responses, audio in %d tokens (%d cached), audio out %d, "
                 "text in %d, text out %d%s; today %.1f of %s min", reason, secs / 60, u.responses, u.audio_in, u.audio_in_cached,
                 u.audio_out, u.text_in, u.text_out, f", about ${cost:.4f}" if cost is not None else "", self.book.used_s() / 60,
                 self.cfg.realtime_daily_minutes or "unlimited")
        if self.last_error:
            log.warning("realtime: the session ended on the provider's error %s", self.last_error)
        if reason.startswith("provider_closed"):
            log.warning("realtime: the voice session broke (%s): a new one opens at the next turn", self.last_error or reason)
        await self._fail_all(why)
        with contextlib.suppress(Exception):
            await self._send_json({"t": "front.session", "state": "closed", "reason": reason, "s": round(secs, 1), "usage": u.to_json(),
                                   "today_s": round(self.book.used_s(), 1)})
        if reason == "daily_cap":
            await self._cap_reached()

    async def _fail_all(self, why: str) -> None:
        """The session is gone: whatever was in flight ends now (never left hanging)."""
        lst = self._listen
        self._items.clear()
        if lst and not lst.finaled:
            lst.finaled = True
            lst.heard.set()
            await self._send_json({"t": "stt.final", "id": lst.mid, "error": f"realtime session closed ({why})"})
        pending = [s for s in (self._active, self._creating) if s] + self._queue
        self._active = self._creating = None
        self._queue = []
        for s in pending:
            await self._end_speech(s, error=None if s.samples else f"realtime session closed ({why})")

    # ---------------- relay -> engine ----------------

    async def listen_start(self, mid: str, front: bool, no_speech_s: float | None, hold: bool = False, text_later: bool = False) -> None:
        log.info("listen %s: start (%s%s)", mid, "front" if front else "transcript only", ", held" if hold else "")
        if not await self._ensure():
            await self._send_json({"t": "stt.final", "id": mid, "error": "realtime unavailable"})
            return
        self._listen = _Listen(mid, front, no_speech_s, hold, text_later)
        self._talking = self._talking or front
        if front and self._asked is not None and self._asked == self._waiting_for:
            # Molty listens after the wait's question: what they say answers it, the turn stays the agent's
            self._listen.answers, self._asked = self._asked, None
            log.info("listen %s: after the wait's question on %s: an answer to it, still waiting for the agent", mid, self._listen.answers)
        # a clean start: nothing left in the buffer, the detector's state reset (or off while held)
        await self._send({"type": "input_audio_buffer.clear"})
        if self._early and front:  # what the provider decides and drafts with while the person speaks
            await self._send({"type": "molty.context", "talk": self._instructions() + brief.after_opener_rule(self.cfg.realtime_fillers),
                              "decide": brief.classify_input(self._agent, self._persona, self._facts, self._lines, self._turns, "",
                                                             self._cards, self._known),
                              "prefill": prefill.context(self._agent, self._persona, self._facts, self._lines, self._turns, self._body,
                                                         self._cards, self._known, self._manners),
                              "banned":sorted({w for r in self._manners for w in manners.parse(r).banned})})
        await self._vad(None if hold else self._turn_detection())

    async def listen_audio(self, mid: str, pcm16: bytes) -> None:
        lst = self._listen
        if lst is None or lst.mid != mid or lst.ended or not pcm16:
            return
        self.last_activity = time.monotonic()
        lst.samples += len(pcm16) // 2
        if lst.turned:
            return  # the turn is over: what Molty still records goes nowhere
        x = pcm16_to_float(pcm16)
        if lst.hold and not lst.speech and float(np.sqrt(np.mean(x * x))) > HOLD_VOICE_RMS:
            lst.speech = True  # no detector while held: a voice loud enough is the person speaking
            if lst.front and not lst.answers:
                lst.waiting_before, self._waiting_for = self._waiting_for, None  # the person speaks again: a new turn wins
        y = lst.rs.process(x)
        if y.size:
            await self._send({"type": "input_audio_buffer.append", "audio": base64.b64encode(float_to_pcm16(y)).decode()})
        if lst.no_speech_s and not lst.speech and lst.samples >= lst.no_speech_s * DEVICE_RATE:
            lst.turned = True
            log.info("stt %s: nobody spoke within %.1f s", mid, lst.no_speech_s)
            await self._send({"type": "input_audio_buffer.clear"})
            await self._send_json({"t": "stt.turn_end", "id": mid, "reason": "no_speech"})

    async def listen_end(self, mid: str) -> None:
        lst = self._listen
        if lst is None or lst.mid != mid or lst.ended:
            return
        lst.ended, lst.t_end = True, time.monotonic()
        await self._vad(None)
        if lst.committed or lst.finaled:
            return  # the turn detection committed it: its transcript is on its way
        if lst.turned and lst.speech and not lst.hold:
            # one turn, one end: the model ended it first (speech_stopped) and the provider commits it itself
            # (its `committed` brings the reply). A second commit here would be empty and fail (live, run 6).
            # Should that commit never come, the box commits after COMMIT_WAIT_S.
            asyncio.get_running_loop().create_task(self._commit_later(lst))
            return
        if not lst.speech or lst.samples < DEVICE_RATE // 10:
            # nothing worth a transcript (or a reply)
            log.info("listen %s: ended by Molty, nobody spoke", mid)
            lst.finaled = True
            lst.heard.set()
            await self._send({"type": "input_audio_buffer.clear"})
            await self._send_json({"t": "stt.final", "id": mid, "text": "", "ms": {"final": 0}})
            return
        lst.speech_end = lst.hold  # Molty ended it (its window, a tap): the reply waits for the words
        await self._commit(lst)

    async def _commit_later(self, lst: _Listen) -> None:
        await asyncio.sleep(COMMIT_WAIT_S)
        if not lst.committed and self._listen is lst:
            log.info("listen %s: no commit from the provider: the box commits", lst.mid)
            await self._commit(lst)

    async def _commit(self, lst: _Listen) -> None:
        """Molty ended the turn (a tap, its window, the release), or the provider never committed it: commit, then the one reply."""
        mid = lst.mid
        y = lst.rs.flush()
        if y.size:
            await self._send({"type": "input_audio_buffer.append", "audio": base64.b64encode(float_to_pcm16(y)).decode()})
        # the turn is over now (whoever ended it): the reply below must not wait for the model's own end of turn
        lst.committed, lst.turned, lst.t_stop = True, True, lst.t_stop or lst.t_end
        log.info("listen %s: turn ended by Molty (a release, a tap, its window) after %.1f s: committed%s", mid, lst.samples / DEVICE_RATE,
                 ", the front answers" if lst.front else "")
        await self._send({"type": "input_audio_buffer.commit"})
        if lst.front:
            self._reply(lst)

    async def listen_cancel(self, mid: str) -> None:
        lst = self._listen
        if lst is None or lst.mid != mid:
            return
        lst.ended = lst.finaled = True
        await self._send({"type": "input_audio_buffer.clear"})
        await self._vad(None)

    async def speak(self, mid: str, text: str, mode: str, exact: bool = False, turn: str | None = None, working: bool = False) -> None:
        """mode: inner (own / exact from an older relay) | wait | plain. `turn`: the listen an inner line answers.
        `working`: the agent marked it [working] (progress, never an answer)."""
        kind = "inner" if mode in ("inner", "own", "exact") else mode if mode in ("wait", "plain") else "plain"
        turn = self._alias.get(turn, turn) if turn is not None else None  # (an answer to the wait's question: its turn)
        waiting = kind == "inner" and turn is not None and turn == self._waiting_for
        if waiting and (working or brief.is_progress(text)):
            self._stall_acked.add(turn)  # the agent acknowledged it: the wait's honest line says so
            # the agent's progress ("Checking your calendar.", a [working] line: the relay strips its cue) is never the
            # answer the front waits for: its own holding line covered the wait; it keeps waiting (live 2026-11-28)
            log.info("front %s: inner voice, %d chars, a progress line: context, still waiting for the answer", mid, len(text))
            self._remember(text, turn)
            await self._send_json({"t": "tts.end", "id": mid, "absorbed": True})
            return await self._refresh()
        if kind == "inner" and turn is None and not self._talking and any(brief.same_line(text, x) for x in self._voiced):
            # the agent speaking up with what Molty said for it just now (live: the same answer four times, three byes)
            log.info("front %s: inner voice, %d chars, a repeat of a line just voiced: context", mid, len(text))
            await self._send_json({"t": "tts.end", "id": mid, "absorbed": True})
            return
        lst = self._listen
        if (kind == "inner" and not waiting and not working and not brief.is_progress(text)
                and turn is not None and turn in self._handed and time.monotonic() - self._handed[turn] < 300.0):
            # the front handed this turn to the agent, then a new turn or idle close cleared _waiting_for: still voice it
            self._handed.pop(turn, None)
            log.info("front %s: inner voice, late answer to handed turn %s, %d chars", mid, turn, len(text))
            waiting = True
        if (kind == "inner" and not waiting and not working and brief.substantive(text) and not brief.is_progress(text)
                and not (lst and lst.speech and not lst.turned)
                and turn in self._open and time.monotonic() - self._open.pop(turn) < OPEN_S):
            # the front's own line answered nothing ("Sorry, say that again?", "I can't see that"): the agent's answer is
            # the answer after all, voiced as an awaited one (live 2026-11-28: five of them were only context)
            log.info("front %s: inner voice, the answer to a turn the front did not answer, %d chars", mid, len(text))
            waiting = True
        if kind == "inner" and not waiting and (turn is not None or self._talking):
            # not the answer the front waits for (nor the agent speaking up between conversations): context only
            log.info("front %s: inner voice, %d chars, kept as context (%s)", mid, len(text),
                     "the front answered that turn itself" if turn is not None else "a conversation is going on")
            self._remember(text, turn)
            await self._send_json({"t": "tts.end", "id": mid, "absorbed": True})
            return await self._refresh()
        log.info("front %s: %s, %d chars", mid, ("inner voice, the answer it waits for" if waiting else "inner voice") if kind == "inner" else kind, len(text))
        if kind == "inner" and self._manners:  # a sentence that breaks a standing rule is never read (manners.py)
            heard = self._heard_of.get(turn or "", "")
            kept = " ".join(x for x in re.split(r"(?<=[.!?])\s+", text.strip()) if not manners.cut(self._manners, x, heard, brief.asks_body(heard)))
            if kept != text.strip():
                log.warning("front %s: manners: cut from the agent's line %r", mid, text[:80])
                if not kept:
                    self._remember(text, turn)
                    return await self._send_json({"t": "tts.end", "id": mid, "absorbed": True})
                text = kept
        if not await self._ensure():
            await self._send_json({"t": "tts.end", "id": mid, "error": "realtime unavailable"})
            return
        self._n += 1
        if kind == "inner":
            if turn is not None:
                self._handed.pop(turn, None)
            if turn is None or turn == self._waiting_for:
                self._waiting_for = None  # answered: LISTENING again after it
                self._asked = None
                if self._stall_task is not None:
                    self._stall_task.cancel()
            self._remember(text, turn)
            await self._refresh()
            self._voiced = (self._voiced + [text])[-VOICED:]
            asked = brief.read_aloud(text, brief.BRIDGES[self._n % len(brief.BRIDGES)] if waiting else "")
            if waiting:
                await self._drop_filler()
        else:  # "still on it" (a fixed line naming the task), or a plain tts (the front off): read as given
            asked = brief.still_line(self._waiting_heard, self._n) if kind == "wait" else brief.spoken(text)
        self._enqueue(_Speech(sid=mid, kind=kind, asked=asked))

    async def _drop_filler(self) -> None:
        """The agent's answer is here: a "still on it" not yet sounding never plays (it would hold the answer back)."""
        for f in [x for x in self._queue if x.kind == "wait"]:
            self._queue.remove(f)
            f.dropped = True
            await self._end_speech(f, None)
        if self._creating is not None and self._creating.kind == "wait":
            self._creating.dropped = True  # cancelled as soon as it is created
        f = self._active
        if f is not None and f.kind == "wait" and not f.samples and not f.cancelled:
            f.cancelled = f.dropped = True
            await self._send({"type": "response.cancel"})

    # ---------------- the staged wait (realtime_stall "staged", molty_voice/stall.py) ----------------

    def _staged(self) -> bool:
        return self.cfg.realtime_stall == "staged" and self.stall_ok

    async def _stall_prep(self, turn: str | None, heard: str, holding: str) -> None:
        """At the hand-off: the provider's own lines for this turn's moves (the haru engine's prefill model), made while
        the holding line plays; none from another provider (the templates then)."""
        if not (self._staged() and self._early and turn and heard):
            return
        kinds = [k for k in stall.order(self._stall_n, self._stall_last, len(self.cfg.realtime_stall_moves_s), self.cfg.realtime_stall_ask)
                 if k in stall.PREFIX]
        await self._send({"type": "molty.stall", "id": turn, "heard": heard, "kinds": kinds,
                          "prefill": prefill.context(self._agent, self._persona, self._facts, self._lines, self._turns + [(heard, holding)],
                                                     self._body, self._cards, self._known, self._manners)})

    def _stall_start(self, s: _Speech) -> None:
        if not self._staged() or not s.listen:
            return
        if self._stall_task is not None:
            self._stall_task.cancel()
        t0 = s.lst.t_stop if s.lst and s.lst.t_stop else s.t0
        self._stall_task = asyncio.get_running_loop().create_task(self._stall_loop(s.listen, t0))

    async def _stall_loop(self, turn: str, t0: float) -> None:
        """The wait on `turn` after its holding line: a move at each of realtime_stall_moves_s after the person's turn
        ended, one honest line at realtime_stall_honest_s, then quiet; each when nothing else speaks or listens, at least
        realtime_stall_gap_s after the line before it ended. Over the moment the front stops waiting for it (the answer
        came, a new turn, the session closed); a move whose time is past the honest line's is skipped."""
        cfg, n = self.cfg, self._stall_n
        self._stall_n += 1
        heard = self._waiting_heard
        kinds = stall.order(n, self._stall_last, len(cfg.realtime_stall_moves_s), cfg.realtime_stall_ask)
        plan = [(at, "move") for at in cfg.realtime_stall_moves_s if at < cfg.realtime_stall_honest_s] + [(cfg.realtime_stall_honest_s, "honest")]
        first = True
        for at, what in plan:
            while True:
                if self._waiting_for != turn or self._ws is None:
                    return
                now, lst = time.monotonic(), self._listen
                listening = lst is not None and lst.front and not lst.turned and not lst.ended
                if what == "move" and now >= t0 + cfg.realtime_stall_honest_s:
                    break
                if (now >= t0 + at and now >= self._sound_until + cfg.realtime_stall_gap_s and not listening
                        and self._active is None and self._creating is None and not self._queue):
                    break
                await asyncio.sleep(0.1)
            if what == "honest":
                kind, line = "honest", stall.honest(turn in self._stall_acked, n)
            elif time.monotonic() >= t0 + cfg.realtime_stall_honest_s:
                continue
            else:
                known = self._instructions(facts=True) + " " + " ".join(self._lines)
                said = [x for _, x in self._turns[-2:]] + self._stall_said
                lines = {k: stall.template(k, heard, n) for k in stall.KINDS}
                for k, v in (self._stall_lines.get(turn) or {}).items():
                    lines[k] = stall.clean(k, v, heard, known, said) or lines.get(k, "")
                kind, line = stall.pick(kinds, self._stall_last, lines, first)
                if not kind:
                    continue
                kinds.remove(kind)
                first = False
                self._stall_last = kind
            await self._stall_say(turn, kind, line, time.monotonic() - t0)

    async def _stall_say(self, turn: str, kind: str, line: str, after_s: float) -> None:
        """One of the wait's lines, read aloud as a line of the box's own (front.say: the relay plays it only while the
        front waits on the agent and nothing else speaks); its cues go with it (tts.marks)."""
        sid, text = self._new_id(), brief.spoken(line)
        log.info("front %s: the wait on %s, %s %.1f s after the turn ended: %r", sid, turn, kind, after_s, line)
        self._stall_said = (self._stall_said + [text])[-8:]
        await self._send_json({"t": "front.say", "id": sid, "turn": turn, **({"ask": True} if kind == "ask" else {})})
        s = _Speech(sid=sid, kind="wait", asked=text, listen=turn, stall=kind)
        await self._marks(s, prefill.marks(line))
        self._enqueue(s)

    async def _marks(self, s: _Speech, marks: list, off: int = 0) -> None:
        """A line's inline cues for the device (tts.marks, before its audio): [word, name] on the words it shows (`off`:
        the opener's words before the line's), Molty's own names only, at most one a sentence (prefill.line), 16 at most."""
        s.marks = [[i + off, m] for i, m in (x for x in marks if isinstance(x, list | tuple) and len(x) == 2)
                   if isinstance(i, int) and 0 <= i < 4096 and m in prefill.EMOTES][:16]
        if s.marks:
            await self._send_json({"t": "tts.marks", "id": s.sid, "marks": s.marks})

    async def speak_cancel(self, mid: str) -> None:
        self._queue = [s for s in self._queue if s.sid != mid]
        for s in (self._active, self._creating):
            if s and s.sid == mid and not s.cancelled:
                s.cancelled = True
                await self._send({"type": "response.cancel"})

    async def context(self, text: str, persona: bool = False, facts: bool = False, name: bool = False, body: bool = False,
                      cards: bool = False) -> None:
        """Who the agent is (persona), its fresh facts, its paired name (the talker speaks as it), its body (the device's
        creature: said only when asked), or one more thing it said or knows: all background for the talker, kept for
        later sessions; never a session opened for it."""
        kind = "persona" if persona else "fresh facts" if facts else "name" if name else "body" if body else "cards" if cards else "context"
        log.info("front: %s, %d chars", kind, len(text))
        log.debug("front: %s text: %r", kind, text)  # (a live miss traced to its background: DEBUG only, never INFO)
        if persona:
            self._persona = text[:PERSONA_MAX]
        elif facts:
            self._facts = text[:FACTS_MAX]
        elif name:
            self._agent = text[:40]
        elif body:
            self._body = text[:BODY_MAX]
        elif cards:
            self._cards = text[:CARDS_MAX]
        else:
            self._remember(text)
        await self._refresh()

    def _remember(self, text: str, turn: str | None = None) -> None:
        q = self._heard_of.get(turn or "")
        line = (f'asked "{q[:120]}", answered: ' if q else "") + brief.spoken(text)[:LINE_MAX]
        self._lines = (self._lines + [line])[-LINES:]

    def _instructions(self, facts: bool = False) -> str:
        """The talker's brief; the agent's fresh facts only for a turn that asks what it is doing (brief.asks_doings: live
        2026-11-30, "what's up?" got the agent's days-old "looking up open positions" as the talker's own doing)."""
        return (brief.talker(self._agent, self._persona, self._facts if facts else "", self._lines, self._body, self._cards, self._known)
                + manners.instructions(self._manners)
                + brief.last_turns(self._turns))

    async def _refresh(self) -> None:
        """The talker's background changed: the open session gets it now (the next ones at their start)."""
        await self._send({"type": "session.update", "event_id": "su_context", "session": {"type": "realtime", "instructions": self._instructions()}})
        log.info("front: the talker's background now %d agent lines, %d chars in all", len(self._lines), len(self._instructions()))

    async def end(self, reason: str) -> None:
        await self._close(reason or "ended")

    async def close(self) -> None:
        await self._close("relay_gone")

    # ---------------- the turn's one line: composed by the box, read aloud ----------------

    def _new_id(self) -> str:
        self._n += 1
        return f"f{self._n}{random.getrandbits(24):06x}"

    def _reply(self, lst: _Listen) -> None:
        """A front listen's turn end gets exactly one line, decided from the person's words (HEARD_WAIT_S) and
        composed by the box (brief): small talk, "Mm-hm?" for a hum, or a holding line and the agent's turn."""
        if lst.replied:
            return
        lst.replied = True
        if not lst.answers:
            self._waiting_for = None  # a new turn wins: no earlier answer is awaited any more
        s = _Speech(sid=self._new_id(), kind="reply", listen=lst.mid, t0=time.monotonic(), lst=lst)
        if self.cfg.realtime_speculate and not lst.answers and lst.speech_end and self._active is None and self._creating is None and not self._queue:
            # the talker starts at once, held: kept if the turn turns out to be chit-chat (its first sound ~0.5 s
            # sooner than asking after the transcript), cancelled unheard otherwise
            s.talk = s.spec = True
            s.vetted = False
            self._queue.insert(0, s)
            asyncio.get_running_loop().create_task(self._next())
        elif self.cfg.realtime_opener_at_end and self.opener is not None and lst.text_later:
            # the opener the instant the turn ends, while its line is made (the device takes the line's text as it grows)
            s.op = self._filled = brief.filler(lst.partial, self._filled, [f for f in self.cfg.realtime_fillers if self._op_audio(f) is not None])
            s.opener = "planned"
            asyncio.get_running_loop().create_task(self._play_opener(s, 0.0))
            if self._early:  # (a provider with a stream of its own, Haru: it says the opener too)
                asyncio.get_running_loop().create_task(self._send({"type": "molty.filler", "text": s.op}))
        asyncio.get_running_loop().create_task(self._branch(s))

    async def _branch(self, s: _Speech) -> None:
        lst = s.lst
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(lst.heard.wait(), HEARD_WAIT_S)
        heard = lst.heard_text if lst.heard.is_set() else ""
        self._heard_of[lst.mid] = heard
        while len(self._heard_of) > 16:
            self._heard_of.pop(next(iter(self._heard_of)))
        name = self._agent
        asked_birthday, self._asked_birthday = self._asked_birthday, False  # (it holds for one turn)
        card = chart.card_line(self._cards) if self._skills else None  # the talker may start the chart (MIND.md 4)
        chat = self.cfg.realtime_prefilter and brief.answers_alone(heard) and brief.small_talk(heard, self._n, name) is None
        if s.spec and chat and heard and not brief.asks_identity(heard, name) and not brief.asks_body(heard):
            s.spec, s.how = False, "chit-chat"  # the talker already started: its reply goes on as soon as it is vetted
            log.info("front %s: not asked (%s, started at the turn's end) for %r", s.sid, s.how, heard[:80])
            return await self._vet(s)
        if s.spec:
            s = await self._replace(s)
        if lst.answers and heard and not brief.is_goodbye(heard) and self._waiting_for == lst.answers:
            # their answer to the wait's question: the agent gets it with the turn (the relay: front.adds_to), Molty
            # says it got it and goes on waiting; an agent line for this listen answers that turn too
            self._alias[lst.mid] = lst.answers
            while len(self._alias) > 8:
                self._alias.pop(next(iter(self._alias)))
            s.wait, s.asked, s.how = True, stall.got_it(self._n), "an answer to the wait's question"
            log.info("front %s: %r answers the wait's question on %s: still the agent's turn", s.sid, heard[:80], lst.answers)
            return await self._go(s)
        if not heard:
            s.asked, s.how = brief.AGAIN, "no words"  # never a hand-off without words; Molty listens again
        elif brief.is_hum(heard):
            s.asked, s.how = brief.ACK, "a hum"
        elif manners.is_forget(heard) and self._manners:
            self._manners, gone = manners.remove(self._manners, heard)
            s.asked, s.how = manners.forgot(gone), "manners"
            await self._manners_changed(removed=gone)
        elif manners.is_rule(heard) and (manners.is_clean(heard) or not manners.has_body(heard)):
            s.asked, s.how = (await self._rule(heard) if manners.has_body(heard) else manners.ASK_BODY), "manners"
        elif iso := known.tells_birthday(heard) or (known.date_in(heard) if asked_birthday else None):
            await self._birthday(s, iso, card if asked_birthday else None)  # "June 3rd, 1990": kept, confirmed, the chart
        elif card and chart.asks(heard):
            await self._chart(s, card)  # "show me my chart": the box runs it, or asks the birthday first
        elif brief.refers_back(heard, self._turns):
            s.talk, s.how = True, "about Molty's last line"  # "may we try what?": the talker, from what it just said
        elif brief.asks_body(heard):
            line = brief.body_line(self._body, self._n)  # what or where it is: the one line with the body
            s.asked, s.how = (line if not manners.cut(self._manners, line, heard, True) else brief.body_line("")), "body"
        elif brief.asks_identity(heard, name):
            s.asked, s.how = brief.identity_line(name, self._n), "identity"  # the name from the pairing record
        elif (line := brief.small_talk(heard, self._n, name)) is not None:
            s.asked, s.how = line, "small talk"  # composed: generated greetings and goodbyes were long and generic live
            if brief.is_goodbye(heard) and lst.waiting_before:
                self._waiting_for = lst.waiting_before  # "bye" while the agent is still on an answer: it still comes
        elif chat:
            s.talk, s.how = True, "chit-chat"  # "how is it going?" (a word list says so): the talker, no need to ask
        elif self._cards and brief.asks_skills(heard):
            s.talk, s.how = True, "skills"  # "what can you do?", "how do I use the sky?": the talker, from the cards
        elif brief.about_molty(heard):
            s.talk, s.how = True, "about Molty itself"  # "you should be smarter, my audio cut": the talker, in character
        elif self.cfg.realtime_prefilter and brief.needs_agent(heard):
            # memory, the past, the person's data: the agent's, plainly (live, the classifier once said SELF to
            # "what was the last thing I asked you to remember?" and the talker said it did not remember)
            s.wait, s.how = True, "the agent's, by its words"
            s.asked = brief.holding_line(heard, self._n, None)
        else:
            # decided with judgement: one small text-only request (CLASSIFY), checked mechanically (brief.decision)
            d = _Speech(sid=self._new_id(), kind="decide", lst=lst, reply=s)
            d.asked = brief.classify_input(name, self._persona, self._facts, self._lines, self._turns, heard, self._cards, self._known)
            self._queue.insert(0, d)
            if self.opener is not None and lst.text_later and not s.opener:
                # the device takes the line's text when it is known (say_text): the opener covers the decision
                s.opener = "planned"
                asyncio.get_running_loop().create_task(self._play_opener(s, 0.0))
            return await self._next()
        log.info("front %s: not asked (%s) for %r", s.sid, s.how, heard[:80])
        await self._go(s)

    async def _replace(self, s: _Speech, **kw) -> _Speech:
        """Another speech for the same reply (same id, the relay's say goes on): `s` is cancelled unheard, its
        conversation item removed (nothing of it was said)."""
        s.replaced = s.cancelled = s.dropped = True
        if s in self._queue:
            self._queue.remove(s)
        elif s is self._active:
            await self._send({"type": "response.cancel"})
        if s.item:
            await self._send({"type": "conversation.item.delete", "event_id": f"cd_{s.sid}", "item_id": s.item})
        new = _Speech(sid=s.sid, kind="reply", listen=s.listen, t0=s.t0, lst=s.lst, announced=s.announced, **kw)
        new.op = s.op
        if s.fwd and self.opener is not None:
            # the opener already went out (a device that takes the text as it grows): the line goes on after it,
            # on the same stream, its cues counted from it
            y = self._op_audio(s.op)
            new.al.barrier(s.fwd)
            new.al.feed(np.concatenate([y, np.zeros(max(0, s.fwd - y.size), np.float32)])[: s.fwd])  # (and the quiet after it, _fill_gap)
            new.al.step()
            new.seq, new.samples, new.fwd, new.first = s.seq, s.fwd, s.fwd, s.first
            new.opener, new.said, new.gap_from = "done", s.op + " ", s.fwd
            if self.cfg.realtime_opener_at_end:
                asyncio.get_running_loop().create_task(self._fill_gap(new, time.monotonic()))
        return new

    async def _vet(self, s: _Speech, done: bool = False) -> None:
        """A talker reply's first words, before any of it sounds: a "don't know" is the agent's turn after all (the
        reply is cancelled unheard and handed off with a holding line); anything else goes on."""
        banned = any(manners.parse(r).banned for r in self._manners)
        if s.vetted or s.spec or s.replaced or ((banned or s.how == "skills" or len(s.said.split()) < VET_WORDS) and not done):
            return  # (a rule bans words: the reply is held whole, never cut once it sounds)
        heard = s.lst.heard_text if s.lst else ""
        if s.how == "skills" and (made := brief.invented(s.said, self._instructions(facts=True) + " " + heard)):
            log.warning("front %s: %r says %s, which no card holds: handed to the agent", s.sid, s.said.strip()[:60], ", ".join(made))
            new = await self._replace(s, wait=True, how="not from the cards")
            new.asked = brief.holding_line(heard, self._n, None)
            return await self._go(new)
        if banned and (w := manners.cut(self._manners, s.said, heard, brief.asks_body(heard))):
            log.warning("front %s: manners: cut %r (says %r), handed to the agent", s.sid, s.said.strip()[:60], w)
            new = await self._replace(s, wait=True, how="manners: cut")
            new.asked = brief.holding_line(heard, self._n, None)
            return await self._go(new)
        if brief.doesnt_know(s.said):
            log.warning("front %s: the talker began %r: not its to answer, handed to the agent", s.sid, s.said.strip()[:60])
            heard = s.lst.heard_text if s.lst else ""
            new = await self._replace(s, wait=True, how="the talker did not know")
            new.asked = brief.holding_line(heard, self._n, None)
            return await self._go(new)
        if s.opener_end and not await self._drop_interjection(s, done):
            return  # the model's own "Mm," after the opener: dropped once the word after it is placed (more audio first)
        s.vetted = True
        await self._said(s, done)  # its words first: the audio held meanwhile goes on cued, never ahead of its text
        while s.prevet:
            await self._audio_out(s, s.prevet.pop(0))

    async def set_manners(self, rules: list[str]) -> None:
        """The person's standing rules, as the relay keeps them (at connect, or the agent's replacement)."""
        self._manners = [r.strip()[:manners.RULE_MAX] for r in rules if isinstance(r, str) and r.strip()][-manners.RULES:]
        log.info("front: %d standing rules", len(self._manners))
        await self._refresh()

    async def _rule(self, heard: str) -> str:
        """A standing rule the person just gave: kept (in their words), told to the relay, confirmed in one composed line."""
        self._manners, dropped = manners.add(self._manners, heard)
        await self._manners_changed(added=self._manners[-1], dropped=dropped)
        return manners.confirm(self._manners[-1], dropped)

    async def _manners_changed(self, **change) -> None:
        log.info("front: manners %s", ", ".join(f"{k} {v!r}" for k, v in change.items() if v))
        await self._send_json({"t": "front.manners", "rules": self._manners, **{k: v for k, v in change.items() if v}})
        await self._refresh()

    async def set_known(self, text: str) -> None:
        """What the talker knows about the person, as the relay keeps it (at connect, or the agent's edit)."""
        self._known = "" if known.looks_secret(text) else text.strip()[:known.KNOWN_MAX]
        log.info("front: knows %d chars about the person", len(self._known))
        log.debug("front: known text: %r", self._known)
        await self._refresh()

    async def _birthday(self, s: _Speech, iso: str, card: str | None) -> None:
        """The person told their birthday: kept (front:known), confirmed in one composed line ("June 3rd, 1990: saved.");
        the chart follows when they had asked for it (`card`)."""
        self._known = known.put(self._known, "Birthday", iso)
        log.info("front: known birthday %s", iso)
        await self._send_json({"t": "front.known", "text": self._known, "added": f"Birthday: {iso}."})
        await self._refresh()
        s.asked, s.how = known.saved(iso), "known: birthday"
        if card:
            await self._chart(s, card, saved=True)

    async def _chart(self, s: _Speech, card: str, saved: bool = False) -> None:
        """"Show me my chart": with the birthday known, the box runs the skill's chart for it (_show) and says the card's
        line; without it, asks for it (the answer is the next turn's). Not shown: the agent's turn, with a holding line."""
        iso = known.birthday(self._known)
        if iso is None:
            self._asked_birthday = True
            s.asked, s.how = known.ASK_BIRTHDAY, "chart: asked the birthday"
            return
        if self.opener is not None and s.lst.text_later and not s.opener:
            s.opener = "planned"  # the device takes the line's text when it is known: the opener covers the run
            asyncio.get_running_loop().create_task(self._play_opener(s, 0.0))
        why = await self._show(iso)
        if why:
            log.warning("front %s: the chart not shown (%s): handed to the agent", s.sid, why)
            hold = brief.holding_line(s.lst.heard_text, self._n, None, lead=self.opener is not None and not saved)
            s.wait, s.how, s.asked = True, "chart not shown", f"{known.saved(iso)} {hold}" if saved else hold
            return
        s.asked, s.how = chart.line(known.spoken(iso), card, saved), "chart"

    async def _show(self, iso: str) -> str:
        """The chart's scenes, from the skill's own script, played through the relay (front.show): "" once they play,
        else why not."""
        cmds, why = await chart.scenes(self._skills, iso)
        if cmds is None:
            return why
        sid = self._new_id()
        got = self._shows[sid] = asyncio.get_running_loop().create_future()
        try:
            await self._send_json({"t": "front.show", "id": sid, "cmds": cmds})
            r = await asyncio.wait_for(got, SHOW_WAIT_S)
        except asyncio.TimeoutError:
            return "the relay did not answer"
        finally:
            self._shows.pop(sid, None)
        return "" if r.get("ok") is True else str(r.get("error") or "failed")[:60]

    def shown(self, m: dict) -> None:
        """The relay ran a front.show (front.shown {id, ok, error?})."""
        f = self._shows.get(m.get("id") if isinstance(m.get("id"), str) else "")
        if f is not None and not f.done():
            f.set_result(m)

    async def _drop_interjection(self, s: _Speech, done: bool) -> bool:
        """After the opener, a talker reply that begins with an interjection of its own ("Mm, Mm, okay") loses it: its
        audio up to the next word's start (forced alignment on the reply's audio) and its word. False: that next word
        is not placed yet (wait for more audio)."""
        words = s.said.split()[1:]  # the reply's own words, after the opener's
        if len(words) < 2 or not brief.INTERJECTION.match(words[0]) or self.ctc is None:
            return True
        if not s.prevet:
            return done  # its audio not here yet (the text runs ahead): decided as it comes
        x = np.concatenate(s.prevet)
        got = await asyncio.to_thread(self.ctc.prefix, x, words)
        if not got or got[1] is None:
            return done  # (the reply is all here and the word not placed: it goes as it is)
        log.info("front %s: the reply began with %r after the opener: dropped (%.0f ms of it)", s.sid, words[0], got[1] / DEVICE_RATE * 1000)
        s.said = " ".join([s.op] + words[1:]) + (" " if s.said[-1:].isspace() else "")
        s.dropped_word = words[0]
        s.prevet = [x[got[1]:]]
        return True

    async def _decided(self, d: _Speech) -> None:
        s, heard = d.reply, d.lst.heard_text
        how, topic = brief.decision(d.said, heard)
        log.info("front %s: decided %r -> %s%s in %.0f ms for %r", s.sid, d.said.strip()[:60], how.upper(), f" ({topic})" if topic else "",
                 (time.monotonic() - d.sent) * 1000 if d.sent else 0, heard[:80])
        if how == "rule" and manners.is_clean(heard):
            s.asked = await self._rule(heard)
        elif how == "know" and (iso := known.date_in(heard)):
            await self._birthday(s, iso, None)
        elif how in ("self", "rule", "know"):  # (a RULE that is no clean standing rule is a complaint: the talker answers it)
            s.talk = True
        else:  # the classifier's topic, else the person's own words by template
            s.wait, s.asked = True, brief.holding_line(heard, self._n, topic or None, lead=self.opener is not None)
        await self._go(s)

    async def _go(self, s: _Speech) -> None:
        if s.wait and s.lst is not None and not s.lst.answers:
            asyncio.get_running_loop().create_task(self._stall_prep(s.listen, s.lst.heard_text, s.asked))
        log.info("front %s: %s %r for %r", s.sid, "handed to the agent," if s.wait else "the talker answers" if s.talk else "the front's line",
                 s.asked, s.lst.heard_text[:80])
        sounded = s.opener not in ("", "planned")  # (the opener went out at the turn's end, or while it was decided)
        if self.opener is not None and (sounded or s.asked not in (brief.ACK, brief.AGAIN) and (s.opener or not s.talk) and s.how != "identity"):
            # a line known whole before its first sound; or one the opener already covered (a device that takes the
            # text as it grows): without say_text a device takes a say's text once, so an opener before its line
            # is known would leave only "Mm," on the glass (live: "\u2026")
            s.asked = brief.after_opener(s.asked, s.op) if s.asked else ""
            s.opener = s.opener or "planned"
        if s.talk:
            s.vetted = False  # its first words are read before any of it sounds (_vet)
        elif not s.wait and not s.opener and self.cfg.realtime_clips and (clip := self._clip(s.asked)) is not None:
            return await self._play_clip(s, clip)
        self._queue.insert(0, s)
        await self._next()

    async def _play_opener(self, s: _Speech, wait_s: float) -> None:
        """The opener, timed to end just as the line's first audio comes (its expected delay, `_ahead_ms`)."""
        await asyncio.sleep(max(0.0, wait_s))
        if s.opener != "planned" or s.cancelled:
            return
        s.opener = "playing"
        y = self._op_audio(s.op)
        await self._announce(s)
        s.said = s.op + " "
        await self._said(s, False)  # its word (and, the line not known yet, the say's text so far)
        s.al.barrier(s.al.n + y.size)  # no word of the line inside it (live: "your" cued in the opener)
        await self._audio_out(s, y)
        await self._cue(s)
        s.opener_end = time.monotonic() + len(y) / DEVICE_RATE
        s.gap_from = s.samples
        while s.held:  # the line's audio that came while the opener went out: right after it
            await self._audio_out(s, s.held.pop(0))
        s.opener = "done"
        if self.cfg.realtime_opener_at_end and not s.heard_line:
            asyncio.get_running_loop().create_task(self._fill_gap(s, time.monotonic()))

    async def _fill_gap(self, s: _Speech, t0: float) -> None:
        """An opener said the instant the turn ended, its line not here yet: quiet on its stream at the pace it plays
        (never more than GAP_LEAD_S ahead), so Molty's speaker never runs dry between them and every word of the line is
        cued on the time it sounds (run dry, the device's clock ran on past the stream's: words shown late)."""
        while not s.heard_line and not s.cancelled and not s.ended and time.monotonic() - t0 < GAP_MAX_S:
            due = int((time.monotonic() - t0 + GAP_LEAD_S) * DEVICE_RATE) - (s.samples - s.gap_from)
            if due > 0:
                s.al.barrier(s.al.n + due)  # (no word of the line in it)
                await self._audio_out(s, np.zeros(due, np.float32))
            await asyncio.sleep(0.05)

    async def _render_opener(self) -> None:
        """The opener, rendered once per voice with the same read-aloud and kept on disk (never again while the voice is the same)."""
        path = self._opener_path()
        if path is not None and path.exists():
            self.opener = np.frombuffer(path.read_bytes(), dtype="<i2").astype(np.float32) / 32768
            return
        self._enqueue(_Speech(sid=self._new_id(), kind="render", asked=brief.OPENER))

    def _op_audio(self, word: str) -> np.ndarray | None:
        """An opener's audio: brief.OPENER's own, any other filler's from its rendered clip (None until rendered)."""
        return self.opener if word == brief.OPENER else self._clip(word)

    def _opener_path(self):
        base = getattr(self.book, "path", None)
        return None if base is None else base.parent / f"opener-{self.cfg.realtime_voice}.pcm"

    def _clip_path(self, line: str):
        base = getattr(self.book, "path", None)
        return None if base is None else base.parent / f"line-{self.cfg.realtime_voice}-{hashlib.sha1(line.encode()).hexdigest()[:12]}.pcm"

    def _clip(self, line: str) -> np.ndarray | None:
        """A fixed line's audio, rendered before (kept on disk per voice), or None."""
        if line not in self._clips:
            path = self._clip_path(line)
            if path is None or not path.exists():
                return None
            self._clips[line] = np.frombuffer(path.read_bytes(), dtype="<i2").astype(np.float32) / 32768
            self._align_clip(line)
        return self._clips[line]

    def _keep_clip(self, line: str, y: np.ndarray) -> None:
        self._clips[line] = y
        self._align_clip(line)
        path = self._clip_path(line)
        if path is not None:
            with contextlib.suppress(OSError):
                path.write_bytes(float_to_pcm16(y))

    def _align_clip(self, line: str) -> None:
        """A fixed line's words aligned once on its clip, in the background (its plays then wait for nothing)."""
        if self.ctc is None:
            return
        y = self._clips[line]

        async def run():
            with contextlib.suppress(Exception):
                self._aligned[(line, y.size)] = await asyncio.to_thread(self.ctc.starts, y, line.split())

        asyncio.get_running_loop().create_task(run())

    def _stream_kick(self, s: _Speech) -> None:
        if (s.streaming is None or s.streaming.done()) and s.al.n - s.aligned_n >= STREAM_STEP:
            s.streaming = asyncio.get_running_loop().create_task(self._stream(s))

    async def _stream(self, s: _Speech) -> None:
        """A line still coming past its budget: its audio so far aligned against its text so far (ctc.prefix), again
        every STREAM_STEP; each word cued once the next one starts a margin before the audio's end (cues.release),
        its audio going on up to there. A line the model does not hear, with none of its words cued yet, goes on the
        envelope span by span."""
        al = s.al
        while al.streamed and not al.done and not s.cancelled and al.n - s.aligned_n >= STREAM_STEP:
            s.aligned_n = al.n
            i, base = al.window()
            x, words = al.from_sample(base), al.words[i:]
            try:
                rel = await asyncio.wait_for(asyncio.to_thread(self.ctc.prefix, x, words), ALIGN_S + ALIGN_PER_S * x.size / DEVICE_RATE)
            except Exception:  # noqa: BLE001 - too slow or failed: held, and tried again on more audio
                rel = None
            if al.done or not al.streamed:
                return
            if rel is None and al.n >= 1.5 * DEVICE_RATE and al.unstream():
                al.whole = False
                log.info("front %s (%s): the aligner does not hear it: cued from the envelope, span by span", s.sid, s.kind)
            elif rel is not None:
                al.release(i, base, rel)
            await self._cue(s)

    async def _stream_end(self, s: _Speech) -> None:
        """A streamed line all here: its last words placed on the rest of its audio (the envelope if the model fails)."""
        al = s.al
        if s.streaming is not None:
            with contextlib.suppress(Exception):
                await s.streaming
        if not al.streamed:
            return
        i, base = al.window()
        x, t0 = al.from_sample(base), time.monotonic()
        try:
            rel = await asyncio.wait_for(asyncio.to_thread(self.ctc.starts, x, al.words[i:]), ALIGN_S + ALIGN_PER_S * x.size / DEVICE_RATE)
        except Exception:  # noqa: BLE001 - the envelope for its last words
            rel = None
        k = len(al.starts)
        if rel is None:
            al.release(0, 0, al.envelope(), final=True)
        else:
            al.release(i, base, rel, final=True)
        log.info("front %s (%s): aligned as it came, its last %d words %s in %.0f ms", s.sid, s.kind, len(al.words) - k,
                 "from the envelope" if rel is None else "aligned", (time.monotonic() - t0) * 1000)

    async def _align(self, s: _Speech) -> None:
        """A line held whole and all here: its words placed by the forced aligner, off the event loop and within
        ALIGN_S; none, a failure, too long or words it does not hear: cued from the envelope (cues.py)."""
        al = s.al
        if self.ctc is None or al.placed or len(al.words) <= al.line0:
            return
        if al.streamed:
            return await self._stream_end(s)
        if not al.whole:
            return
        words, x = al.words[al.line0:], al.audio()
        t0, key, how, starts = time.monotonic(), (" ".join(words), x.size), "", None
        if key in self._aligned:
            starts, how = self._aligned[key], "cached"
        else:
            limit = ALIGN_S + ALIGN_PER_S * x.size / DEVICE_RATE
            s.aligning = True
            try:
                starts = await asyncio.wait_for(asyncio.to_thread(self.ctc.starts, x, words), limit)
                how = "the model does not hear its words" if starts is None else ""
            except TimeoutError:
                how = f"over {limit * 1000:.0f} ms"
            except Exception as e:  # noqa: BLE001 - never a line lost to its cues: the envelope instead
                how = f"failed: {type(e).__name__}"
            finally:
                s.aligning = False
        ms = (time.monotonic() - t0) * 1000
        if starts is not None and al.place(starts):
            log.info("front %s (%s): %d words aligned in %.0f ms%s", s.sid, s.kind, len(words), ms, " (its clip's, aligned once)" if how == "cached" else "")
        else:
            log.info("front %s (%s): not aligned (%s, %.0f ms): cued from the envelope", s.sid, s.kind,
                     {"cached": "its clip's words are not heard", "": "its opener not cued"}.get(how, how), ms)

    async def _play_clip(self, s: _Speech, y: np.ndarray) -> None:
        """A fixed line from its rendered audio: no request, it sounds as soon as the turn is decided (live, a hum's
        "Mm-hm?" and "Yep, Dude here." took 1.0 to 1.1 s through a read-aloud, the slowest of all lines)."""
        s.plan = s.said = s.asked
        s.first = time.monotonic()
        await self._announce(s)
        log.info("front %s (reply): response completed from its rendered audio, %.0f ms after the end of the turn, said %r", s.sid,
                 (s.first - s.lst.t_stop) * 1000 if s.lst and s.lst.t_stop else 0, s.asked)
        await self._said(s, False)
        await self._audio_out(s, y)
        if s.lst is not None:
            self._turns = (self._turns + [(s.lst.heard_text[:200], s.asked[:200])])[-TURNS:]
        await self._end_speech(s, None)

    def _enqueue(self, s: _Speech) -> None:
        s.t0 = time.monotonic()
        self._queue.append(s)
        asyncio.get_running_loop().create_task(self._next())

    async def _next(self) -> None:
        if self._active is not None or self._creating is not None or not self._queue or self._ws is None:
            return
        lst = self._listen
        if lst is not None and lst.front and lst.speech and not lst.turned and self._queue[0].kind != "render":
            return  # the person is talking: nothing is said over them
        if self._queue[0].kind == "render" and self._queue[0].asked != brief.OPENER and lst is not None and lst.front and not lst.turned:
            return  # a fixed line renders after a turn, never while one is open (it would delay its reply)
        s = self._queue.pop(0)
        self._creating = s
        meta, eid = {"molty": s.sid}, f"rc_{s.sid}"
        if s.kind == "decide":  # text only, a handful of tokens, out of band
            await self._send({"type": "response.create", "event_id": eid, "response": {
                "conversation": "none", "output_modalities": ["text"], "instructions": brief.CLASSIFY, "tool_choice": "none",
                "max_output_tokens": DECIDE_MAX_TOKENS, "input": [_user(s.asked)], "metadata": meta}})
        elif s.talk:  # the talker, in the conversation (it heard the turn): two short sentences, no tools
            doings = brief.asks_doings(s.lst.heard_text if s.lst else "")  # (then with the agent's fresh facts)
            rule = brief.after_opener_rule(self.cfg.realtime_fillers) if s.opener else ""
            await self._send({"type": "response.create", "event_id": eid, "response": {
                "tool_choice": "none", "max_output_tokens": brief.SELF_MAX_TOKENS, "metadata": meta,
                **({"instructions": self._instructions(facts=doings) + rule} if s.opener or doings else {})}})
        else:  # a line the box composed (or the agent's), read aloud out of band: its own input, no context, no tools
            await self._send({"type": "response.create", "event_id": eid, "response": {
                "conversation": "none", "output_modalities": ["audio"], "instructions": brief.READ_ALOUD, "tool_choice": "none",
                "input": [_user(s.asked)], "metadata": meta}})
            if s.kind != "render":
                # the whole line is known before its first sound: the device shows all of it (tts.plan), every word cued
                await self._announce(s)
                s.plan = ((s.op + " " if s.opener else "") + brief.spoken(s.asked))[:4000]
                await self._send_json({"t": "tts.plan", "id": s.sid, "text": s.plan})
                await self._said(s, done=False)
        s.sent = time.monotonic()
        if s.opener == "planned":
            # the line's first audio is expected `_ahead_ms` from now: the opener ends about then (never a gap > OPENER_GAP_S)
            asyncio.get_running_loop().create_task(self._play_opener(s, self._ahead_ms / 1000 - len(self._op_audio(s.op)) / DEVICE_RATE - 0.1))

    async def _announce(self, s: _Speech) -> None:
        """A reply's stream opens towards the relay once (front.reply), before its first sound."""
        if s.kind != "reply" or s.announced:
            return
        s.announced = True
        s.t0 = time.monotonic()  # its first_audio counts from here: ms.created covers the turn's end to here
        lst = s.lst
        ms = {"created": round((time.monotonic() - lst.t_stop) * 1000)} if lst and lst.t_stop else {}
        await self._send_json({"t": "front.reply", "id": s.sid, "stt": s.listen, **({"ms": ms} if ms else {})})

    async def _on_created(self, resp: dict) -> None:
        rid = resp.get("id") if isinstance(resp.get("id"), str) else None
        meta = resp.get("metadata") if isinstance(resp.get("metadata"), dict) else {}
        s = self._creating
        if s is not None and (meta.get("molty") == s.sid or not meta):
            self._creating = None
        else:  # the box asks for every response itself: one it did not ask for never plays
            log.info("front: a response nobody asked for, cancelled")
            await self._send({"type": "response.cancel"})
            return
        s.rid = rid
        self._active = s
        log.info("front %s (%s): response created", s.sid, s.kind + (", started early" if s.spec else ""))
        if s.dropped and not s.cancelled:
            s.cancelled = True
            await self._send({"type": "response.cancel"})
        if s.opener != "planned":
            await self._announce(s)

    async def _one_item(self, s: _Speech, item: str | None) -> bool:
        """A generated reply says its first output item only: a second one (live: the model went on with another
        answer, joined into one stream) is cut before it sounds."""
        if not s.talk or item is None or s.item in (None, item):
            s.item = s.item or item
            return True
        if not s.cancelled:
            s.cancelled = True
            # the 2.x models may say a preamble item, then the answer (response phases): the first one is the reply
            log.warning("front %s: the reply went on with a second output item (%s after %s): cut", s.sid, item, s.item)
            await self._send({"type": "response.cancel"})
        return False

    async def _on_audio(self, rid: str | None, b64: str, item: str | None = None) -> None:
        s = self._active
        if s is None or (rid and s.rid and rid != s.rid) or s.cancelled or not await self._one_item(s, item):
            return
        try:
            pcm = base64.b64decode(b64)
        except ValueError:
            return
        y = s.rs.process(pcm16_to_float(pcm))
        if s.first is None:
            s.first = time.monotonic()
            if s.kind != "render":
                asyncio.get_running_loop().create_task(self._hold_budget(s))
            if s.sent and not s.talk:
                self._ahead_ms = 0.7 * self._ahead_ms + 0.3 * (s.first - s.sent) * 1000  # the read-aloud's own delay, as it goes
            lst = s.lst
            log.info("front %s: first audio %.0f ms after %s%s", s.sid, (s.first - (lst.t_stop if lst and lst.t_stop else s.t0)) * 1000,
                     "the end of the turn" if lst and lst.t_stop else "the request",
                     f", {(s.first - s.opener_end) * 1000:.0f} ms after the opener's end" if s.opener_end else "")
        if s.kind == "render":
            s.held.append(y)
            return
        if s.opener == "planned":
            s.opener = "late"  # the line came first: the opener goes now, right before it
            s.held.append(y)
            return await self._play_opener_now(s)
        s.heard_line = True
        if s.opener in ("playing", "late"):
            s.held.append(y)
            return
        await self._announce(s)
        if s.talk and s.opener_end and not s.vetted:
            s.prevet.append(y)  # its first words may be the model's own interjection: decided at _vet
            return await self._vet(s)
        await self._audio_out(s, y)

    async def _hold_budget(self, s: _Speech) -> None:
        """A line is held whole until its audio is all here (cues.Aligner.whole); one still coming past its budget
        is aligned as it comes (the forced aligner), else goes on span by span (its words cued as each span closes).
        With the forced aligner, a line after an opener is aligned as it comes at once: its first words go on while
        the opener still plays, no silence after it (held whole, a 2.5 s line left 0.15 to 0.55 s after "Mm,")."""
        ms = self.cfg.realtime_hold_answer_ms if s.kind in ("inner", "wait", "plain") else self.cfg.realtime_hold_ms
        if self.ctc is not None and s.opener:
            ms = self.cfg.realtime_hold_opener_ms
        if ms > 0:
            await asyncio.sleep(ms / 1000)
        if s.al.whole and not s.al.done and not s.aligning and not s.cancelled and not s.replaced:
            if self.ctc is not None:
                s.al.stream()
                log.info("front %s (%s): still coming %d ms after its first audio: aligned as it comes", s.sid, s.kind, ms)
            else:
                s.al.whole = False
                log.info("front %s (%s): still coming %d ms after its first audio: cued span by span", s.sid, s.kind, ms)
            await self._cue(s)

    async def _play_opener_now(self, s: _Speech) -> None:
        s.opener = "planned"
        await self._play_opener(s, 0.0)

    async def _audio_out(self, s: _Speech, y: np.ndarray) -> None:
        if y.size == 0:
            return
        s.al.feed(y)
        s.pend.append(y)
        s.samples += y.size
        await self._cue(s)

    async def _cue(self, s: _Speech) -> None:
        """Each word's cue from the audio itself (cues.Aligner), before the audio holding it goes on; a word
        placed again (its phrase measured whole) is cued again: the device takes its latest cue."""
        if s.spec or not s.vetted:
            return  # not decided yet: nothing of it goes on
        if s.al.streamed and not s.al.done:
            self._stream_kick(s)
        words = s.al.words
        for i, at in s.al.step():
            await self._send_json({"t": "tts.word", "id": s.sid, "i": i, "text": words[i][:64], "start_s": round(at / DEVICE_RATE, 4)})
        n = s.al.safe - s.fwd
        while n > 0 and s.pend:
            y = s.pend[0]
            if y.size > n:
                s.pend[0], y = y[n:], y[:n]
            else:
                s.pend.pop(0)
            for fr in framing.chunks(s.sid, float_to_pcm16(y), s.seq):
                await self._send_bin(fr)
                s.seq += 1
            s.fwd += y.size
            n -= y.size

    async def _on_transcript(self, rid: str | None, delta: str, done: bool = False, item: str | None = None) -> None:
        s = self._active
        if s is None or (rid and s.rid and rid != s.rid) or s.kind == "render" or not await self._one_item(s, item):
            return
        if not done:
            s.said += delta
        elif delta and s.dropped_word and delta.split()[:1] == [s.dropped_word]:
            s.said = " ".join([s.op] + delta.split()[1:])  # the final transcript, without the word dropped
        elif delta and (s.op + " " + delta if s.opener_end else delta).split()[:len(s.al.starts)] == s.said.split()[:len(s.al.starts)]:
            s.said = (s.op + " " + delta) if s.opener_end else delta  # the final transcript, unless it changed words already cued
        if not s.vetted:
            return await self._vet(s, done)
        await self._said(s, done)

    async def _said(self, s: _Speech, done: bool) -> None:
        """The words and the text so far: the plan's (a line known before its first sound), else the output
        transcript's, whitespace-split (the device's own words: cue i is word i), each text the one before it
        plus whole words (the device's say_text takes it so). The cues come from the audio (_cue)."""
        words = (s.plan or s.said).split()
        complete = len(words) if done or s.plan or s.said[-1:].isspace() else max(0, len(words) - 1)
        s.al.text(words[:complete], final=done or bool(s.plan))
        text = " ".join(words[:complete])
        if s.spec or not s.vetted:
            return
        if text and (done and not s.text_final or not done and text != s.text_sent):
            s.text_sent, s.text_final = text, done
            await self._send_json({"t": "tts.text", "id": s.sid, "text": text[:4000], **({"final": True} if done else {})})
        await self._cue(s)

    async def _on_done(self, resp: dict) -> None:
        s = self._active
        rid = resp.get("id")
        if s is None or (rid and s.rid and rid != s.rid):
            return
        self._active = None
        self.usage.add(resp.get("usage") or {})
        status = resp.get("status")
        why = (resp.get("status_details") or {}).get("reason") if isinstance(resp.get("status_details"), dict) else None
        log.log(logging.INFO if status == "completed" or s.replaced else logging.WARNING, "front %s (%s): response %s%s, said %r", s.sid, s.kind + (", replaced unheard" if s.replaced else ""), status,
                f" ({why})" if why else "", s.said.strip()[:300])
        if s.kind == "decide":
            await self._decided(s)
            return await self._next()
        if s.kind == "render":
            y = np.concatenate(s.held) if s.held else np.zeros(0, np.float32)
            if y.size and s.asked != brief.OPENER:
                self._keep_clip(s.asked, y)
                log.info("front: %r is rendered (%.2f s)", s.asked, y.size / DEVICE_RATE)
            elif y.size:
                self.opener = y
                path = self._opener_path()
                if path is not None:
                    with contextlib.suppress(OSError):
                        path.write_bytes(float_to_pcm16(y))
                log.info("front: the opener %r is rendered (%.2f s)", brief.OPENER, y.size / DEVICE_RATE)
            return await self._next()
        if s.asked and s.samples and s.kind == "inner":
            # verified, never assumed: a deviation is reported (tts.end faithful false); then it is the talker's own speech
            ok, missing = brief.faithful(s.asked, s.said)
            s.faithful = ok
            log.log(logging.INFO if ok else logging.WARNING, "front %s: read aloud %s%s", s.sid, "as asked" if ok else "NOT as asked",
                    "" if ok else f", missing {' '.join(missing[:12])}")
            await self._send({"type": "conversation.item.create", "event_id": f"ci_{s.sid}",
                              "item": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": s.said.strip()[:4000]}]}})
        if s.kind == "reply" and s.lst is not None and not s.replaced:
            self._turns = (self._turns + [(s.lst.heard_text[:200], s.said.strip()[:200])])[-TURNS:]
            await self._refresh()  # the talker knows the conversation's last turns, its own last line among them
        while s.opener in ("playing", "late"):  # an opener still going out: the line's tail follows it
            await asyncio.sleep(0.01)
        if s.kind == "reply" and s.wait:
            ht = (s.lst.answers if s.lst else None) or s.listen
            if ht:
                now_m = time.monotonic()
                self._handed[ht] = now_m
                for k in [k for k, t0 in self._handed.items() if now_m - t0 > 300.0]:
                    self._handed.pop(k, None)
                while len(self._handed) > 16:
                    self._handed.pop(next(iter(self._handed)))
            if not (self._listen and self._listen.mid != s.listen and self._listen.speech):
                # WAITING for this turn (unless the person has already spoken again); after an answer to the wait's
                # question, still for the turn it answered (its wait goes on)
                self._waiting_for = ht
                if not (s.lst and s.lst.answers):
                    self._waiting_heard = s.lst.heard_text if s.lst else ""
                    self._stall_start(s)
        await self._said(s, done=True)
        await self._end_speech(s, error=None if s.samples or status == "cancelled" else f"no audio ({status})")
        await self._next()

    async def _end_speech(self, s: _Speech, error: str | None) -> None:
        s.ended = True
        if s.first is not None and s.samples and not s.cancelled:
            self._sound_until = max(self._sound_until, s.first + s.samples / DEVICE_RATE)
        if s.stall == "ask" and s.samples and not (s.cancelled or s.dropped) and self._waiting_for == s.listen:
            self._asked = s.listen  # it asked: the listen after it answers it
        if s.replaced:
            return  # another speech carries its reply
        if s.kind == "reply" and s.listen and not s.wait and brief.no_answer(s.plan or s.said or s.asked):
            self._open[s.listen] = time.monotonic()
        if s.talk and not s.vetted and not s.cancelled:
            await self._vet(s, done=True)  # a short reply (under VET_WORDS words): read whole now
            if s.replaced:
                return
        y = s.rs.flush()
        if y.size and not s.cancelled:
            await self._audio_out(s, y)
        if (s.said.strip() or s.plan) and not s.text_final:
            await self._said(s, done=True)
        if not s.cancelled and s.samples:  # a line that never sounded (a failed response) has no words to place
            await self._align(s)
            s.al.finish()  # all its audio is here: the last words cued, the rest of it sent on
            await self._cue(s)
        end: dict = {"t": "tts.end", "id": s.sid}
        if error:
            end["error"] = error[:200]
        if s.wait:
            end["wait"] = True
            if self.cfg.realtime_stall == "chat":
                end["chat"] = True
        if not s.faithful:
            end["faithful"] = False
        if s.dropped:
            end["absorbed"] = True
        if s.first is not None:
            end["ms"] = {"first_audio": round((s.first - s.t0) * 1000), "total": round((time.monotonic() - s.t0) * 1000)}
        await self._send_json(end)
        log.info("front %s (%s): %.1f s of speech%s%s", s.sid, s.kind, s.samples / DEVICE_RATE,
                 ", handed to the agent" if s.wait else "",
                 f", failed: {error}" if error else "")

    # ---------------- provider -> engine ----------------

    async def _read(self, ws) -> None:
        try:
            async for raw in ws:
                if isinstance(raw, bytes):
                    continue
                try:
                    ev = json.loads(raw)
                except ValueError:
                    continue
                if isinstance(ev, dict):
                    self.last_activity = time.monotonic()
                    await self._on_event(ev)
        except ConnectionClosed:
            pass
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 - a broken event must close the session, never hang it
            log.warning("realtime: reader failed: %s: %s", type(e).__name__, e)
        if self._ws is ws:
            code = getattr(ws, "close_code", None)
            await self._close(f"provider_closed_{code}" if code else "provider_closed")

    async def _on_event(self, ev: dict) -> None:
        t = ev.get("type")
        lst = self._listen
        if t == "session.created":
            self._early = (ev.get("session") or {}).get("molty_early") is True if isinstance(ev.get("session"), dict) else False
        elif t == "molty.partial":  # the person's words so far, while they speak (the haru engine)
            if lst and not lst.turned and isinstance(ev.get("text"), str):
                lst.partial = ev["text"][:4000]
                await self._send_json({"t": "stt.partial", "id": lst.mid, "text": lst.partial})
        elif t == "molty.backchannel":  # the provider's listener sound while they speak (the haru engine): a hint
            if lst and not lst.turned and isinstance(ev.get("text"), str):
                log.info("listen %s: backchannel %r at %.2f s", lst.mid, ev["text"], float(ev.get("at_s") or 0))
                await self._send_json({"t": "stt.hint", "id": lst.mid, "k": "backchannel", "text": ev["text"][:40]})
        elif t == "molty.stall":  # the provider's lines for the staged wait (the haru engine)
            if isinstance(ev.get("id"), str) and isinstance(ev.get("lines"), dict):
                self._stall_lines[ev["id"]] = {k: v for k, v in ev["lines"].items() if k in stall.KINDS and isinstance(v, str)}
                while len(self._stall_lines) > 4:
                    self._stall_lines.pop(next(iter(self._stall_lines)))
        elif t == "molty.marks":  # a generated line's inline cues, before its audio (the haru engine)
            s = self._active
            if s is not None and s.rid == ev.get("response_id") and isinstance(ev.get("marks"), list):
                await self._marks(s, ev["marks"], len(s.op.split()) if s.opener else 0)
        elif t == "input_audio_buffer.speech_started":
            if lst and not lst.turned and not lst.ended and not lst.hold:
                log.info("listen %s: the model heard speech start", lst.mid)
                lst.speech = True
                if lst.front and not lst.answers:
                    lst.waiting_before, self._waiting_for = self._waiting_for, None  # the person speaks again: a new turn wins
                await self._send_json({"t": "stt.hint", "id": lst.mid, "k": "speech"})
        elif t == "input_audio_buffer.speech_stopped":
            if lst and not lst.turned and lst.speech and not lst.hold:
                lst.turned, lst.t_stop = True, time.monotonic()
                log.info("stt %s: end of turn (the model's turn detection)", lst.mid)
                await self._send_json({"t": "stt.turn_end", "id": lst.mid})
                if not lst.front:
                    await self._next()
        elif t == "input_audio_buffer.committed":
            if lst and isinstance(ev.get("item_id"), str) and not (lst.committed or lst.speech):
                # not a turn of this listen (nobody spoke in it): it never ends the listen; its item goes
                log.info("listen %s: a commit of no speech of this listen, dropped", lst.mid)
                await self._send({"type": "conversation.item.delete", "item_id": ev["item_id"]})
            elif lst and isinstance(ev.get("item_id"), str):
                log.info("listen %s: the input audio is committed", lst.mid)
                lst.committed = True
                lst.item = ev["item_id"]
                self._items[lst.item] = lst
                lst.t_stop = lst.t_stop or time.monotonic()
                if not lst.turned:  # committed without a speech_stopped first: the turn is over all the same
                    lst.turned = True
                    await self._send_json({"t": "stt.turn_end", "id": lst.mid})
                if lst.front and not lst.hold:
                    self._reply(lst)  # the model's turn end: its audio is committed, now its one reply
        elif t == "conversation.item.input_audio_transcription.delta":
            it = self._items.get(ev.get("item_id"))
            if it and not it.finaled and isinstance(ev.get("delta"), str):
                it.text += ev["delta"]
                await self._send_json({"t": "stt.partial", "id": it.mid, "text": it.text.strip()[:4000]})
        elif t == "conversation.item.input_audio_transcription.completed":
            it = self._items.pop(ev.get("item_id"), None)
            if it and not it.finaled:
                it.finaled = True
                text = ev.get("transcript") if isinstance(ev.get("transcript"), str) else it.text
                since = it.t_end or it.t_stop or time.monotonic()
                log.info("listen %s: transcript, %d chars, %.0f ms after the commit", it.mid, len(text.strip()),
                         (time.monotonic() - (it.t_stop or since)) * 1000)
                it.heard_text = text.strip()
                it.heard.set()
                await self._send_json({"t": "stt.final", "id": it.mid, "text": text.strip()[:4000], "ms": {"final": round((time.monotonic() - since) * 1000)}})
        elif t == "conversation.item.input_audio_transcription.failed":
            it = self._items.pop(ev.get("item_id"), None)
            if it and not it.finaled:
                it.finaled = True
                it.heard.set()
                await self._send_json({"t": "stt.final", "id": it.mid, "error": "transcription failed"})
        elif t == "response.created":
            await self._on_created(ev.get("response") if isinstance(ev.get("response"), dict) else {})
        elif t in ("response.output_audio.delta", "response.audio.delta"):
            if isinstance(ev.get("delta"), str):
                await self._on_audio(ev.get("response_id"), ev["delta"], ev.get("item_id"))
        elif t in ("response.output_audio_transcript.delta", "response.audio_transcript.delta"):
            if isinstance(ev.get("delta"), str):
                await self._on_transcript(ev.get("response_id"), ev["delta"], item=ev.get("item_id"))
        elif t in ("response.output_audio_transcript.done", "response.audio_transcript.done"):
            if isinstance(ev.get("transcript"), str):
                await self._on_transcript(ev.get("response_id"), ev["transcript"], done=True, item=ev.get("item_id"))
        elif t in ("response.output_text.delta", "response.text.delta"):
            d = self._active
            if d is not None and d.kind == "decide" and isinstance(ev.get("delta"), str):
                d.said += ev["delta"]
        elif t == "response.done":
            await self._on_done(ev.get("response") if isinstance(ev.get("response"), dict) else {})
        elif t == "error":
            await self._on_error(ev.get("error") if isinstance(ev.get("error"), dict) else {})

    async def _on_error(self, err: dict) -> None:
        code, msg = str(err.get("code") or err.get("type") or "error"), scrub(str(err.get("message") or ""))[:200]
        if code == "response_cancel_not_active":
            # a cancel that came after its response was over (live 2026-11-29: it failed the next line, then the session)
            return log.info("realtime: %s (the response was already over): nothing to do", code)
        s = self._creating
        if s is not None and "active_response" in code:
            # another response (the turn detection's) got there first: ours goes after it
            self._creating = None
            self._queue.insert(0, s)
            return
        log.warning("realtime error %s: %s", code, msg)  # the provider's message: never our key
        self.last_error = f"{code}: {msg}"
        if AUTH_ERROR.search(code):
            self.fatal = self.fatal or self.last_error
        # only an error that names our response request fails it (a turn's empty second commit never does)
        eid = err.get("event_id")
        if isinstance(eid, str) and eid.startswith("su_"):
            return  # a session setting refused (logged above): no response fails for it
        if s is not None and (eid == f"rc_{s.sid}" or (not eid and not code.startswith("input_audio_buffer"))):
            self._creating = None
            await self._end_speech(s, error=f"realtime error {code}")
            await self._next()


def scrub(msg: str) -> str:
    """A provider's message, with any key it quotes cut out (live, an invalid-key error quoted its masked key and last 4)."""
    return re.sub(r"\b(?:sk|rk|pk)-[A-Za-z0-9_*\-]{4,}", "[key]", msg)


def _why(e: BaseException) -> str:
    status = getattr(getattr(e, "response", None), "status_code", None)
    return f"HTTP {status}" if status else type(e).__name__
