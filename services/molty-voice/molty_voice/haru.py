"""The haru engine: Haru-4B full duplex on this box's GPU as the front's ears' timing and its mouth, Kyutai STT for
the words, a local model (Ollama) for the decision and the talker's lines (today's prompts, or the fine-tuned prefill
model's own format: config haru_brain, molty_voice/prefill.py). No key, nothing leaves the box.

It is a PROVIDER for the realtime front (molty_voice/realtime.py): `Haru.connect` opens an in-process socket that
speaks the realtime events the front already uses, so every rule of the front (one line per turn, decided first,
composed by the box, the agent's lines, manners, cards, the word cues) is the same code as the realtime engine's.

  front -> haru   session.update (the talker's instructions; turn detection on during a listen), input_audio_buffer
                  append / clear / commit, response.create (a decision: text out; a read-aloud of a given line; the
                  talker: a line for the person's words), response.cancel, molty.context (what to decide and draft with
                  while the person speaks, and the words banned)
  haru -> front   session.created {molty_early}, input_audio_buffer.speech_started / speech_stopped / committed,
                  conversation.item.input_audio_transcription.delta / completed, response.created, output_text.delta,
                  output_audio.delta, output_audio_transcript.delta / done, response.done, molty.partial (the words
                  so far), molty.backchannel (a listener sound Haru chose while the person speaks)

Haru's text stream is never sampled freely (forced/README.md, thoughts/README.md on the box):
  - while the person speaks it is held at PAD; Haru only says when it would speak (1 - P(PAD)): its turn end
    (`Ears`) and the moment of a backchannel, whose word it picks from a short list the decision model keeps;
  - a line is forced one piece per frame, 3 PADs plus EOP after each sentence end inside it (`layout`), then PAD
    until its audio is quiet, then PAD for good.
A frame is 133 ms of audio (3200 samples at 24 kHz); a step takes about 31 ms on an RTX 4090 Laptop.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import functools
import json
import logging
import math
import re
import time
import urllib.request
from collections import deque
from dataclasses import dataclass, field, replace
from pathlib import Path

import numpy as np
from websockets.asyncio.client import connect as ws_connect

from . import brief, prefill, stall
from .audio import pcm16_to_float

log = logging.getLogger("molty_voice")

RATE = 24000
FRAME = 3200  # Haru's frame: 133 ms at 24 kHz
FRAME_S = FRAME / RATE
VOICED_RMS = 0.01  # a Haru frame with sound in it (the experiments' threshold)
LOUD_RMS = 0.01  # the person: a 20 ms window above about -40 dBFS is their voice (the sim's speech_end_s)
END_PADS = 3  # PADs after a sentence end inside a line, then EOP (forced/README.md: punct3)
RUN_IN = 2  # PADs before a line's EOP: forced cold, its first words came out garbled
QUIET_FRAMES = 5  # a line is over once this many frames after its last piece are quiet (2 cut lines at a comma's pause)
TAIL_MAX = 40  # ...or after this many (5.3 s): Haru never trails on
LEAD_MAX = 20  # a line's quiet lead (Haru's audio follows its text, 0 to 8 frames measured) is not sent, up to this many
VOICED_PER_WORD = 1  # a line is not over before this many voiced frames a word (forced back to back, a line that ended on
# quiet frames before Haru spoke it left its voice to the next one: a render's clip held the line before it)
WAIT_AUDIO_S = 0.2  # a listen whose audio stalls this long is stepped with silence (the turn's end must still come)
BACKCHANNELS = ("mm", "right", "yeah", "ah", "oh", "okay", "makes sense", "oh no", "wow", "mm-hm")
BC_DEFAULT = ("mm", "right", "yeah")
BC_EVERY_S, BC_AFTER_S = 4.0, 1.5  # at most one backchannel each 4 s, none in a turn's first 1.5 s
BC_REFRESH_S = 1.5  # the allowed list is asked again at most this often while they speak
DECIDE_TOKENS, TALK_TOKENS = 12, 40
HUM_S = (0.25, 1.0)  # a voice this long with no words in it is a hum (Kyutai's STT writes no "hmm")
PERSON_NOW = "THE PERSON NOW: "  # brief.classify_input's last line: the words go after it


# ---------------- pure logic (no GPU): the pacing, the hold, the ears, the gate ----------------


def layout(ids: list[int], pieces: list[str], pad: int, eop: int, end_pads: int = END_PADS, run_in: int = 0) -> list[tuple[int, str]]:
    """A line as Haru's text stream says it natively, one (token, its text) per frame: `run_in` PADs, EOP, one piece
    per frame, `end_pads` PADs and an EOP after each sentence end inside the line. The tail (PAD until the audio is
    quiet) is the response's, not the layout's."""
    out = [(pad, "")] * run_in + [(eop, "")]
    for i, (t, p) in enumerate(zip(ids, pieces)):
        out.append((t, p))
        if p.strip()[-1:] in (".", "!", "?") and i < len(ids) - 1:
            out += [(pad, "")] * end_pads + [(eop, "")]
    return out


class Ears:
    """Haru's part in the person's turn end. The end is Kyutai STT's, as for the kyutai engine (kyutai.PausePredictor:
    its pause estimate above `turn_end`, at once after a word that ends a sentence, else after `turn_end_hold_s`).
    Haru may only end it EARLIER, and only when the STT agrees: its last word ends a sentence, the person has been
    quiet `quiet_s`, and Haru wanted to speak (1 - P(PAD), its peak since their voice last sounded, at least `p_turn`).
    Alone, Haru's wish was no turn end (live on the box: as high at a pause between two sentences of one turn, and
    fading to under 0.1 over a session). With no word at all (a hum: the STT writes none) the turn ends after
    `hold_s` of quiet."""

    def __init__(self, p_turn: float = 0.15, hold_s: float = 1.2, quiet_s: float = 0.25, min_speech_s: float = 0.25, mode: str = "stt",
                 settled=None):
        self.p_turn, self.hold_s, self.min_quiet_s, self.min_speech_s = p_turn, hold_s, quiet_s, min_speech_s
        # mode (config haru_ears): "stt" as above; "haru" Haru's wish alone, else the quiet hold (round one); "gate" Haru's
        # wish only when `settled()` (the early decision was made on exactly the words so far); "prs" Haru's wish unused
        self.mode, self.settled = mode, settled or (lambda: False)
        self.reset()

    def reset(self) -> None:
        self.spoke_s = 0.0  # their voice so far in this turn
        self.quiet_s = 0.0  # since their voice last sounded
        self.t_s = 0.0  # since their voice first sounded
        self.started = False
        self.peak = 0.0  # Haru's wish at its highest since their voice last sounded (that frame's included)
        self.words = False  # the STT wrote a word in this turn
        self.said_end = False  # ...and its last one ends a sentence (. ? !)

    def frame(self, loud: bool, quiet_s: float, p: float) -> str | None:
        """One frame of the person (loud: any voice in it; quiet_s: how long they have been quiet at its end, to the
        20 ms) and Haru's wish after it: why their turn is over ("haru", "no words"), or None."""
        if self.started:
            self.t_s += FRAME_S
        if loud:
            self.spoke_s += FRAME_S
            self.started = True
        self.peak = p if loud else max(self.peak, p)
        self.quiet_s = quiet_s
        return self.over(quiet_s)

    def over(self, quiet_s: float) -> str | None:
        """Is the turn over, the person quiet `quiet_s` (at a frame, or between frames as the audio comes)? Why, or None."""
        if self.spoke_s < self.min_speech_s:
            return None
        wish = self.peak >= self.p_turn and quiet_s >= self.min_quiet_s
        if self.mode == "haru":
            return "haru" if wish else "hold" if quiet_s >= self.hold_s else None
        if self.mode == "stt" and self.said_end and wish:
            return "haru"
        if self.mode == "gate" and wish and self.settled():
            return "gate"
        return "no words" if not self.words and quiet_s >= self.hold_s else None


class Backchannels:
    """The cap: at most one each `every_s`, none in a turn's first `after_s` (of the person's speech)."""

    def __init__(self, every_s: float = BC_EVERY_S, after_s: float = BC_AFTER_S):
        self.every_s, self.after_s = every_s, after_s
        self.last = -math.inf

    def ok(self, t_s: float) -> bool:
        return t_s >= self.after_s and t_s - self.last >= self.every_s

    def mark(self, t_s: float) -> None:
        self.last = t_s


class Mouth:
    """Haru's text token, frame by frame. A queue we force; with it empty, PAD: never free sampling. While the person
    speaks (listening), Haru's wish to speak is read each frame (`view.p_speak()`): the turn end (`ears`) or a
    backchannel's moment (it would say EOP), then which allowed backchannel it says (`view.sample` over their first
    pieces); the rest of that word is forced."""

    def __init__(self, pad: int, eop: int, ears: Ears | None = None, bcs: Backchannels | None = None):
        self.pad, self.eop = pad, eop
        self.ears, self.bcs = ears or Ears(), bcs or Backchannels()
        self.queue: deque[int] = deque()
        self.listening = False
        self.loud = False  # the person's frame just stepped had voice in it
        self.quiet_s = 0.0  # ...and how long they have been quiet at its end
        self.turn_ended = ""  # why the ears ended the turn ("haru", "no words"): the provider commits it
        self.p = 0.0  # Haru's last wish to speak
        self.ps: deque[str] = deque(maxlen=14)  # ...and the last ones, with the person's frames ("*" voice, "." quiet end), for the log
        self.bc: dict[int, tuple[str, list[int]]] = {}  # allowed backchannels: first piece -> (word, the rest)
        self.banned: set[int] = set()
        self._bc_pending = False
        self.events: list[tuple[str, float]] = []  # backchannels said: (word, the person's speech clock)

    def say(self, ids: list[int]) -> None:
        self.queue.extend(ids)

    def stop(self) -> int:
        """Nothing more is forced: PAD from the next frame. The pieces dropped."""
        n = len(self.queue)
        self.queue.clear()
        self._bc_pending = False
        return n

    def listen(self, on: bool) -> None:
        self.listening, self.turn_ended, self._bc_pending = on, "", False
        if on:
            self.ears.reset()
            self.bcs.last = -math.inf

    def choose(self, view) -> int:
        if self.queue:
            return self.queue.popleft()
        if not self.listening:
            return self.pad
        self.p = view.p_speak()
        self.ps.append(f"{self.p:.2f}{'*' if self.loud else ''}")
        if why := self.ears.frame(self.loud, self.quiet_s, self.p):
            self.turn_ended, self.listening, self._bc_pending = why, False, False
            return self.pad
        if self._bc_pending:  # Haru said EOP: now which word, of the allowed ones only
            self._bc_pending = False
            tok = view.sample([t for t in self.bc if t not in self.banned])
            if tok in self.bc:
                word, rest = self.bc[tok]
                self.queue.extend(rest)
                self.events.append((word, self.ears.t_s))
                return tok
            return self.pad
        if self.bc and self.ears.started and self.bcs.ok(self.ears.t_s) and view.sample([self.pad, self.eop]) == self.eop:
            self.bcs.mark(self.ears.t_s)  # Haru chose the moment
            self._bc_pending = True
            return self.eop
        return self.pad


_WORD = re.compile(r"[a-z0-9']+")
# words that turn what a turn means ("..., but not today", "actually", "why"): the early draft is not used past them
_TURNS = re.compile(r"^(?:not|no|never|don't|dont|doesn't|isn't|aren't|can't|cannot|won't|wouldn't|but|actually|instead|wait|unless|"
                    r"except|why|what|who|where|when|how|which|stop|forget|remember|birthday)$")


def words(text: str) -> list[str]:
    return _WORD.findall(text.lower().replace("’", "'"))


def gate(early: str, final: str, max_added: int = 2) -> bool:
    """May the turn take what was decided (and drafted) on the early words? Only when the final words begin with
    them, add at most `max_added`, and none of those turns the meaning (a negation, a "but", a question word)."""
    e, f = words(early), words(final)
    if not e or f[: len(e)] != e:
        return False
    added = f[len(e):]
    return len(added) <= max_added and not any(_TURNS.match(w) for w in added)


@dataclass
class Early:
    """What the decision model made of the person's words so far (molty.context's prompts)."""

    heard: str
    out: str  # the decision's line
    kind: str  # brief.decision's
    draft: str | None = None  # the talker's line, when the turn looked like its own
    talk: str = ""  # the talker's instructions it was drafted with


@dataclass
class GateStats:
    """How often the early decision was taken (fired), exactly the final words (exact), and wrong after all (the final
    words decided otherwise, checked in the background)."""

    turns: int = 0
    exact: int = 0
    fired: int = 0
    checked: int = 0
    wrong: int = 0

    def line(self) -> str:
        return (f"{self.turns} decisions: early words exact {self.exact}, gate fired {self.fired}, checked {self.checked}, "
                f"wrong {self.wrong}")


@dataclass
class BcStats:
    said: int = 0
    in_pause: int = 0
    over_words: int = 0
    speech_s: float = 0.0  # the person's speech these came over

    def line(self) -> str:
        per = 60 * self.said / self.speech_s if self.speech_s else 0.0
        return (f"{self.said} backchannels over {self.speech_s:.0f} s of speech ({per:.1f} a minute): {self.in_pause} in a pause, "
                f"{self.over_words} over their words")


def placement(at_s: float, spans: list[tuple[float, float]]) -> str:
    """Where a backchannel landed: "pause" or "words" (inside a word's span, Kyutai's word times)."""
    return "words" if any(a <= at_s <= b for a, b in spans) else "pause"


def adapt(cfg):
    """The front's settings for this provider: the openers are the fillers, said the instant the turn ends; every line
    is held whole for its cues (realtime_hold_ms, its opener's lines too: aligned as they came, Haru's voice was cued
    late in 7 of 8 drives) (Haru makes audio at about 4x real time when nobody listens: a 3 s answer is all here in 0.8 s; aligned
    as it came, its cues on Haru's voice came late); the talker is not started before the turn is decided (the early
    draft does that); no daily cap (no cost); its own voice name for the rendered clips."""
    voice = cfg.haru_voice_name if cfg.haru_mouth == "haru" else "kyutai"
    return replace(cfg, realtime_daily_minutes=0, realtime_speculate=False, realtime_hold_opener_ms=cfg.realtime_hold_ms,
                   realtime_opener=cfg.haru_filler != "none", realtime_opener_at_end=True,
                   realtime_fillers=list(cfg.realtime_fillers) if len(cfg.realtime_fillers) > 1 else list(brief.FILLERS),
                   realtime_voice=voice, realtime_voices=[voice], realtime_model=f"{cfg.haru_mouth}:{cfg.haru_llm_model}")


# ---------------- the decision model (Ollama, the CPU by default) ----------------


class Ollama:
    """One line from a local model: greedy, no thinking, the first line of its answer. Ollama keeps the KV cache of the
    prompt's shared prefix (the instructions, the context, the words already seen) between calls."""

    def __init__(self, url: str, model: str, threads: int = 8, gpu: int = 0):
        self.url, self.model, self.threads, self.gpu = url.rstrip("/"), model, threads, gpu

    def line(self, system: str, user: str, max_new: int) -> tuple[str, int]:
        text, ms = self.chat(system, user, max_new)
        return (text.splitlines()[0].strip() if text else ""), ms

    def chat(self, system: str, user: str, max_new: int, prefix: str = "") -> tuple[str, int]:
        """The whole answer (the prefill model's: the decision and its line); `prefix` the answer's start, continued."""
        body = {"model": self.model, "stream": False, "think": False, "keep_alive": "30m",
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]
                + ([{"role": "assistant", "content": prefix}] if prefix else []),
                "options": {"num_gpu": self.gpu, "temperature": 0, "num_predict": max_new, "num_thread": self.threads, "num_ctx": 4096}}
        t0 = time.monotonic()
        req = urllib.request.Request(f"{self.url}/api/chat", json.dumps(body).encode(), {"content-type": "application/json"})
        with urllib.request.urlopen(req, timeout=60) as r:
            out = json.loads(r.read())
        return ((out.get("message") or {}).get("content") or "").strip(), round(1000 * (time.monotonic() - t0))


# The talker's instructions' sections that change from turn to turn (brief.talker, brief.last_turns): last in the prompt,
# so the decision model's cache of everything before them (the rules, the cards) holds across turns.
_DYNAMIC = re.compile(r"talks like this|said lately|The conversation so far|^Fresh facts:|^What you know about the person")


def cache_order(prompt: str) -> str:
    """The same instructions, the sections that change each turn moved to the end (each section whole, in order)."""
    secs: list[list[str]] = []
    for ln in prompt.split("\n"):
        if secs and ln.startswith(("- ", "Person: ", "Molty: ")):
            secs[-1].append(ln)
        else:
            secs.append([ln])
    static = [x for x in secs if not _DYNAMIC.search(x[0])]
    return "\n".join("\n".join(x) for x in static + [x for x in secs if _DYNAMIC.search(x[0])])


_PARTS = ("WHO: ", "\nFACTS: ", "\nCARDS: ", "\nKNOWN: ", "\nSAID: ", "\nCONVERSATION:\n", "\n" + PERSON_NOW)


def decide_order(text: str) -> str:
    """brief.classify_input's text with what rarely changes first (who, the cards), then the facts and what is known,
    then the exchange: the decision model's cache of the cards holds when a fact changes. As is when its parts differ."""
    at = [text.find(p) for p in _PARTS]
    if any(a < 0 for a in at) or at != sorted(at):
        return text
    part = {p: text[a:b] for p, a, b in zip(_PARTS, at, at[1:] + [len(text)])}
    return "".join(part[p] for p in (_PARTS[0], _PARTS[2], _PARTS[1], _PARTS[3], _PARTS[4], _PARTS[5], _PARTS[6]))


BC_PROMPT = ("You pick listener sounds for a voice assistant to make while the person is still talking. From this menu only: "
             + ", ".join(BACKCHANNELS) + ". Output the 3 that fit what they are saying best, comma separated, nothing else. "
             "Sad or bad news: oh no, ah, mm. Surprising: wow, oh, ah. Explaining: right, mm, makes sense.")


def backchannels(out: str, banned: set[str] = frozenset()) -> list[str]:
    """The decision model's pick, held to the menu and the person's rules (never a banned word)."""
    got = [w.strip().lower().strip(".!\"'") for w in out.split(",")]
    keep = [w for w in got if w in BACKCHANNELS and not set(words(w)) & banned]
    return list(dict.fromkeys(keep))[:3] or [w for w in BC_DEFAULT if w not in banned]


# ---------------- Haru on the GPU ----------------


def _rms(x: np.ndarray) -> float:
    return float(np.sqrt(np.mean(x * x))) if x.size else 0.0


def loudness(x: np.ndarray, quiet_s: float = 0.0) -> tuple[bool, float]:
    """Audio of the person, after `quiet_s` of quiet: (any 20 ms of voice in it, how long they are quiet at its end)."""
    w = RATE // 50
    loud = False
    for i in range(0, len(x), w):
        if _rms(x[i:i + w]) > LOUD_RMS:
            loud, quiet_s = True, 0.0
        else:
            quiet_s += x[i:i + w].size / RATE
    return loud, quiet_s


def _card(instructions: str, cfg) -> str:
    """Haru's character card, from the talker's instructions (its name) and the backchannel field."""
    from haru.prompt import card_templates, render_card

    m = re.match(r"You are (.+?), talking with the person", instructions or "")
    name = m.group(1) if m and m.group(1) != "the person's agent" else "Molty"
    return render_card({"persona": f"{name} is the person's companion and talks briefly and warmly, one short sentence at a time.",
                        "name": name, "backchannel": cfg.haru_backchannel}, card_templates()["templates"]["en"])


class Haru:
    """Haru-4B loaded once on this box (warm), its voice, the decision model; a fresh duplex session per front session
    (`connect`). Counters across sessions: the gate, the backchannels."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.model = None
        self.ref: np.ndarray | None = None
        self.llm = Ollama(cfg.haru_llm_url, cfg.haru_llm_model, cfg.haru_llm_threads, cfg.haru_llm_gpu)
        self.gate = GateStats()
        self.bc = BcStats()
        self.step_ms: deque[float] = deque(maxlen=20000)  # each frame's step, for the log
        self.turns: dict[str, int] = {}  # turn ends by who ended them (HaruSocket._turn_end)
        self.lags: list[int] = []  # each line's first sound, in frames after its first piece (its EOP)
        self._lock = asyncio.Lock()

    async def warm(self) -> None:
        if self.cfg.haru_mouth == "kyutai":  # Kyutai TTS speaks: no Haru on the GPU
            self.pad = self.eop = -1
            if self.model is None:
                self.model = "kyutai"
                await self._prime()
            return
        async with self._lock:
            if self.model is None:
                t0 = time.monotonic()
                await asyncio.to_thread(self._load)
                log.info("haru: %s loaded in %.1f s (voice %s, %.1f s), decision model %s on %s", self.cfg.haru_model, time.monotonic() - t0,
                         self.cfg.haru_voice_name, len(self.ref) / RATE, self.cfg.haru_llm_model,
                         "the CPU" if not self.cfg.haru_llm_gpu else f"{self.cfg.haru_llm_gpu} GPU layers")
                await self._prime()

    async def _prime(self) -> None:
        """The decision model loaded and kept warm, its prefix cache primed (its own system prompt)."""
        system, user = (prefill.SYSTEM, prefill.prompt({}, "turn", "hello")) if self.cfg.haru_brain == "prefill" else (brief.CLASSIFY, PERSON_NOW + "hello")
        with contextlib.suppress(Exception):
            await asyncio.to_thread(self.llm.line, system, user, 4)

    def _load(self) -> None:
        import soundfile as sf
        from haru.models import load_model

        if not self.cfg.haru_voice or not Path(self.cfg.haru_voice).exists():
            raise RuntimeError(f"haru_voice: no voice WAV at {self.cfg.haru_voice!r} (--haru-voice)")
        x, sr = sf.read(self.cfg.haru_voice, dtype="float32", always_2d=True)
        x = x.mean(axis=1)
        if sr != RATE:
            from scipy.signal import resample_poly

            g = math.gcd(sr, RATE)
            x = resample_poly(x, RATE // g, sr // g).astype(np.float32)
        self.ref = x
        self.model = load_model(self.cfg.haru_model)
        self.pad, self.eop = self.model.config.pad_token_id, self.model.config.eop_token_id

    @functools.lru_cache(maxsize=512)  # noqa: B019 - one Haru per box: the composed lines stay tokenized
    def tokens(self, text: str) -> tuple[tuple[int, ...], tuple[str, ...]]:
        if self.cfg.haru_mouth == "kyutai":
            return (), ()
        tok = self.model.tokenizer
        ids = tok.encode(" " + text.strip(), add_special_tokens=False).ids
        return tuple(ids), tuple(tok.decode([i]) for i in ids)

    def session(self, instructions: str, mouth: Mouth):
        """A started duplex session whose text token is the mouth's."""
        from haru.session import DuplexConfig

        s = _session_class()(self.model, _card(instructions, self.cfg), self.ref,
                             DuplexConfig(codec_backend="triton", guidance_scale=self.cfg.haru_guidance))
        s.mouth = mouth
        s.start()
        return s

    async def connect(self, url: str = "", **kw) -> "HaruSocket":
        await self.warm()
        return KyutaiSocket(self) if self.cfg.haru_mouth == "kyutai" else HaruSocket(self)

    def summary(self) -> str:
        ms = sorted(self.step_ms)
        frames = f"{len(ms)} frames, step median {ms[len(ms) // 2]:.1f} ms, p90 {ms[int(0.9 * len(ms))]:.1f} ms" if ms else "no frames"
        ends = ", ".join(f"{k} {v}" for k, v in sorted(self.turns.items())) or "none"
        lag = (f"first sound {min(self.lags)} to {max(self.lags)} frames after the first piece, median {sorted(self.lags)[len(self.lags) // 2]}"
               if self.lags else "no lines")
        return f"haru: {self.gate.line()}; {self.bc.line()}; {frames}; turn ends: {ends}; {lag}"


@functools.cache
def _session_class():
    import torch
    from haru.session import DuplexSession, Frame

    class View:
        """What the mouth may ask of Haru for one frame: its wish to speak, or its pick among a few pieces."""

        def __init__(self, sess, hidden, logits):
            self.s, self.hidden, self.logits = sess, hidden, logits

        def p_speak(self) -> float:
            p = torch.softmax(self.logits[0].float() / max(self.s.config.temperature, 1e-3), -1)
            return float(1.0 - p[self.s.pad_id])

        def sample(self, ids: list[int]) -> int:
            if not ids:
                return self.s.pad_id
            idx = torch.tensor(ids, device=self.hidden.device)
            lg = self.s.model.logits_fp32(self.hidden, idx)[0] / max(self.s.config.temperature, 1e-3)
            k = torch.multinomial(torch.softmax(lg, -1), 1, generator=self.s._generator)
            return ids[int(k)]

    class HaruSession(DuplexSession):
        mouth: Mouth

        def _emit(self, hidden, started):  # DuplexSession._emit with the mouth in place of sampling
            model, cfg = self.model, self.config
            logits = model.logits(hidden)
            logits[:, self._stream_ids] = model.logits_fp32(hidden, self._stream_ids)
            tok = self.mouth.choose(View(self, hidden, logits))
            token = torch.tensor([tok], device=hidden.device)
            noise = torch.randn(1, model.config.latent_dim, device=hidden.device, dtype=model.dtype, generator=self._generator)
            latent = model.unscale_latents(model.head.sample(hidden, noise, cfg.guidance_scale))
            audio = self._codec.decode(latent[None])[0].float().clamp(-1.0, 1.0)
            self._token, self._latent = token, latent
            frame = Frame(audio=audio.cpu().numpy(), token=tok, text="", index=self.index, seconds=time.perf_counter() - started)
            self.index += 1
            frame.done = self.index >= cfg.max_frames
            return frame

    return HaruSession


# ---------------- the socket: the realtime events, served by Haru ----------------


@dataclass
class _Out:
    """A line being said: its forced layout, how far it got, its audio sent."""

    rid: str
    item: str
    meta: dict | None
    text: str
    seq: list[int]
    pieces: list[str]  # the text of each layout entry ("" for PAD / EOP)
    k: int = 0  # layout entries spoken
    sent_words: int = 0
    lead: int = 0  # quiet frames held back before its first sound
    started: bool = False  # its first sound went out
    quiet: int = 0
    voiced: int = 0  # its frames with sound in them
    mute: bool = False  # Haru's own copy of the opener: said in its stream, never sent (the front plays the clip)
    tail: int = 0
    frames: int = 0
    status: str = ""  # "" while it goes; completed | cancelled
    reason: str = ""
    done: asyncio.Event = field(default_factory=asyncio.Event)
    t0: float = 0.0


class _Words:
    """The STT's word spans (capture seconds), for where a backchannel landed."""

    def __init__(self):
        self.spans: list[list[float]] = []

    def word(self, text, start=None):
        if isinstance(start, (int, float)):
            self.spans.append([float(start), float(start) + 0.4])
        return None

    def end_word(self, stop=None):
        if self.spans and isinstance(stop, (int, float)):
            self.spans[-1][1] = float(stop)

    def step(self, *a):
        return None


class _EarlyPrs(_Words):
    """The word spans, and an early pause signal on the STT's own estimate (prs[2], Unmute's smoothing): above `th`
    after a word, with no mid-sentence hold. `fire()` once per listen (config haru_ears prs / gate)."""

    def __init__(self, spans: _Words, th: float, skip: int, fire, ok=None):
        from .kyutai import PausePredictor

        super().__init__()
        self.spans = spans.spans  # the listen's own list (the backchannels' placement reads it)
        self.p = PausePredictor(th, skip_steps=skip, hold_s=0.0)
        self.fire, self.ok = fire, ok or (lambda: True)

    def word(self, text, start=None):
        self.p.word(text or "")
        return super().word(text, start)

    def step(self, pause=None, prs2=None, *a):
        if isinstance(prs2, (int, float)) and self.p.update(prs2):
            if self.ok():
                self.fire()
            else:
                self.p.fired = False  # not yet: the next paused step asks again
        return None


class HaruSocket:
    """One front session: Haru's duplex session stepped frame by frame (the person's audio while a listen is open, else
    silence as fast as the GPU goes while a line is said, else nothing), the STT per listen, the decision model."""

    def __init__(self, haru: Haru):
        self.h, self.cfg = haru, haru.cfg
        self.close_code = None
        self.close_reason = ""
        self._out: asyncio.Queue = asyncio.Queue()
        self._closed = False
        self._n = 0
        self.instructions = ""
        self._ready = asyncio.Event()  # the first session.update (the talker's instructions: Haru's card)
        self.td = None  # turn detection: on during a front listen
        self.buf = np.zeros(0, np.float32)
        self.mouth = Mouth(haru.pad, haru.eop, Ears(self.cfg.haru_turn_p, self.cfg.haru_turn_hold_s, self.cfg.haru_turn_quiet_s,
                                                    mode=self.cfg.haru_ears, settled=self._settled))
        self._wake = asyncio.Event()
        self.t_wall, self.t_haru = time.monotonic(), 0.0
        self.speech = False  # the person's voice was heard in this listen
        self.item: str | None = None  # this listen's committed turn
        self.heard: dict[str, str] = {}  # item -> its transcript
        self._heard_ev: dict[str, asyncio.Event] = {}
        self.last_item: str | None = None
        self.partial = ""
        self.cap_s = 0.0  # this listen's audio stepped so far
        self.stt_q: asyncio.Queue | None = None
        self.stt_task: asyncio.Task | None = None
        self.spans = _Words()
        self._bcs: list[tuple[str, float]] = []  # this turn's backchannels: (word, capture s)
        self.resp: _Out | None = None
        self._mouth_lock = asyncio.Lock()  # one line (or filler) forced at a time
        self.ctx: dict = {}
        self.early: Early | None = None
        self._early_want = ""
        self._early_wake = asyncio.Event()
        self._bc_asked = -math.inf
        self.fired: Early | None = None  # this turn's decision came from the early words (its draft may be used)
        self._pf: tuple[str, dict] | None = None  # the prefill model's answer on this turn's final words (its line, the talker's)
        self._tasks: set[asyncio.Task] = set()
        self._spawn(self._loop())
        self._spawn(self._early_loop())
        self._emit({"type": "session.created", "session": {"type": "realtime", "molty_early": True}})

    # ---- the socket's face (realtime.py reads and writes it like the provider's WebSocket) ----

    async def send(self, raw: str) -> None:
        if self._closed:
            return
        ev = json.loads(raw)
        t = ev.get("type")
        if t == "session.update":
            ses = ev.get("session") or {}
            if isinstance(ses.get("instructions"), str):
                self.instructions = ses["instructions"]
                self._ready.set()
            inp = (ses.get("audio") or {}).get("input") or {}
            if "turn_detection" in inp:
                self.td = inp["turn_detection"]
                self.mouth.listen(self.td is not None and not self.item)
            self._emit({"type": "session.updated", "session": ses})
        elif t == "input_audio_buffer.append":
            x = pcm16_to_float(base64.b64decode(ev.get("audio") or ""))
            self.buf = np.concatenate([self.buf, x])
            if not self.item:
                await self._stt("audio", x)
                await self._between()
            self._wake.set()
        elif t == "input_audio_buffer.clear":
            self._new_turn()
        elif t == "input_audio_buffer.commit":
            await self._commit(by_box=True)
        elif t == "response.create":
            self._spawn(self._respond(ev.get("response") or {}))
        elif t == "response.cancel":
            self._cancel("cancelled by the front")
        elif t == "molty.filler":  # the front's opener sounds now (its clip): Haru says it too, so its own stream holds it
            self._spawn(self._fill(str(ev.get("text") or "")))
        elif t == "molty.context":
            self.ctx = {k: ev.get(k) for k in ("decide", "talk", "banned", "prefill")}
            self.mouth.banned = {i for w in ev.get("banned") or [] for i in self.h.tokens(w)[0][:1]}
        elif t == "molty.stall":  # the staged wait's moves, made by the prefill model while the holding line plays
            self._spawn(self._stall(ev))

    def __aiter__(self):
        return self._iter()

    async def _iter(self):
        while True:
            ev = await self._out.get()
            if ev is None:
                return
            yield json.dumps(ev, separators=(",", ":"))

    async def close(self, *a, **kw) -> None:
        if self._closed:
            return
        self._closed = True
        self._cancel("session closed")
        await self._stt("close")
        for t in list(self._tasks):
            t.cancel()
        self._out.put_nowait(None)
        log.info(self.h.summary())

    def _emit(self, ev: dict) -> None:
        if not self._closed:
            self._out.put_nowait(ev)

    def _spawn(self, coro) -> asyncio.Task:
        t = asyncio.get_running_loop().create_task(coro)
        self._tasks.add(t)
        t.add_done_callback(self._tasks.discard)
        return t

    def _settled(self) -> bool:
        """The meaning has settled: the early decision was made on exactly the words heard so far (config haru_ears gate)."""
        e = self.early
        return e is not None and e.kind not in ("rule", "know") and bool(words(self.partial)) and words(e.heard) == words(self.partial)

    def _early_ok(self) -> bool:
        """May the early pause signal end the turn now? gate: the meaning settled; guard sent3: the words so far end a
        sentence or are 3 or more (config haru_early_guard)."""
        from .kyutai import sentence_complete

        if self.cfg.haru_ears == "gate" and not self._settled():
            return False
        ws = self.partial.split()
        return self.cfg.haru_early_guard != "sent3" or bool(ws) and (sentence_complete(ws[-1]) or len(ws) >= 3)

    async def _early_end(self) -> None:
        """The STT's early pause signal (_EarlyPrs): "prs" ends the turn at once, "gate" only when the meaning settled."""
        mode = self.cfg.haru_ears
        if mode in ("prs", "gate") and self.cfg.haru_mouth == "kyutai":
            await self._turn_end(mode)

    def _id(self, p: str) -> str:
        self._n += 1
        return f"{p}_{self._n}"

    # ---- the frames ----

    async def _loop(self) -> None:
        try:
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._ready.wait(), 2.0)
            sess = await asyncio.to_thread(self.h.session, self.instructions, self.mouth)
            log.info("haru: session started")
            self.t_wall, self.t_haru = time.monotonic(), 0.0  # Haru's own clock (its frames) against the wall's
            while not self._closed:
                x = await self._input()
                if x is None:
                    continue
                listening = self.td is not None and not self.item
                if listening:
                    self.mouth.loud, self.mouth.quiet_s = loudness(x, self.mouth.quiet_s)
                    self.cap_s += FRAME_S
                    if self.mouth.loud and not self.speech:
                        self.speech = True
                        self._emit({"type": "input_audio_buffer.speech_started", "audio_start_ms": round(1000 * self.cap_s), "item_id": "pending"})
                    self._barge_in()
                f = await asyncio.to_thread(sess.step, x)
                self.t_haru += FRAME_S
                if isinstance(getattr(f, "seconds", None), float):
                    self.h.step_ms.append(1000 * f.seconds)
                await self._frame(f)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 - a broken step closes the session (the front opens a new one)
            log.warning("haru: the session failed: %s: %s", type(e).__name__, e)
            self._emit({"type": "error", "error": {"type": "server_error", "code": "haru_failed", "message": f"{type(e).__name__}: {e}"[:200]}})
            self.close_code = 1011
            await self.close()

    async def _input(self) -> np.ndarray | None:
        """The next frame of the person: their audio while a listen gives it (silence when it stalls); silence at once
        while a line is said and nobody listens (Haru runs ahead of the clock, about 4x); else silence at real time once
        the clock has caught up with Haru (it hears the real quiet between its lines and the person's: held at PAD with
        no time passing, it learns to wait and its wish to speak fades); None (after waiting) when there is nothing to do."""
        if self.buf.size >= FRAME:
            x, self.buf = self.buf[:FRAME], self.buf[FRAME:]
            return x
        if self.td is not None and not self.item or self.buf.size:
            self._wake.clear()
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._wake.wait(), WAIT_AUDIO_S)
            if self.buf.size >= FRAME or not self.buf.size and self.td is not None and self.resp is None and not self.speech:
                return None  # (a listen before anyone spoke: wait for its audio)
            x = np.zeros(FRAME, np.float32)
            n = min(FRAME, self.buf.size)
            x[:n], self.buf = self.buf[:n], self.buf[n:]
            return x
        if self.resp is not None or self.mouth.queue:
            return np.zeros(FRAME, np.float32)
        ahead = self.t_haru - (time.monotonic() - self.t_wall)
        if ahead <= 0:
            return np.zeros(FRAME, np.float32)
        self._wake.clear()
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(self._wake.wait(), min(ahead, 1.0))
        return None

    async def _between(self) -> None:
        """The turn's end between Haru's frames: Haru wanted to speak at its last frame and the audio that came since
        has kept the person quiet long enough (a chunk comes every 100 ms, a frame every 133)."""
        m = self.mouth
        if not (m.listening and self.td is not None and self.speech):
            return
        quiet = loudness(self.buf, m.quiet_s)[1] if self.buf.size else m.quiet_s  # (self.buf: the audio not stepped yet)
        if why := m.ears.over(quiet):
            await self._turn_end(why, quiet)

    async def _turn_end(self, why: str, quiet: float | None = None) -> None:
        """The person's turn is over: "stt" (Kyutai's pause rule after a sentence's end), "stt hold" (its mid-sentence
        hold), "haru" (earlier, Haru agreeing with the STT), "no words" (a hum, after the quiet hold)."""
        m = self.mouth
        if self.item or self.td is None or not (self.speech or m.ears.words):
            return
        if not self.speech:  # (the STT heard words before Haru's frames heard the voice: it was speech all the same)
            self.speech = True
            self._emit({"type": "input_audio_buffer.speech_started", "audio_start_ms": 0, "item_id": "pending"})
        m.listen(False)
        self.h.turns[why] = self.h.turns.get(why, 0) + 1
        log.info("haru: end of turn by %s (Haru's wish at its peak %.2f, quiet %.2f s, spoke %.1f s; its wish frame by frame: %s)", why,
                 m.ears.peak, m.quiet_s if quiet is None else quiet, m.ears.spoke_s, " ".join(m.ps))
        self._emit({"type": "input_audio_buffer.speech_stopped", "audio_end_ms": round(1000 * self.cap_s), "item_id": "pending"})
        await self._commit(by_box=False)

    def _barge_in(self) -> None:
        """The person speaks over a line still being forced: no more of it within 2 frames (PAD from the next one)."""
        r = self.resp
        if r is not None and not r.status and not r.mute and self.mouth.loud and r.k < len(r.seq):
            dropped = self.mouth.stop()
            log.info("haru: barge-in: the person spoke over %r at piece %d of %d: forcing stopped (%d dropped), PAD", r.text[:60], r.k,
                     len(r.seq), dropped)
            self._finish(r, "cancelled", "turn_detected")

    async def _frame(self, f) -> None:
        if self.mouth.events:
            for word, at in self.mouth.events:
                self._emit({"type": "molty.backchannel", "text": word, "at_s": round(at, 2), "cap_s": round(self.cap_s, 2)})
                self._bcs.append((word, self.cap_s))
            self.mouth.events.clear()
        if self.mouth.turn_ended:
            why, self.mouth.turn_ended = self.mouth.turn_ended, ""
            self.mouth.listening = True  # (so _turn_end sees the turn open; it closes it)
            await self._turn_end(why)
        r = self.resp
        if r is not None and not r.status:
            self._speak(r, f)

    def _speak(self, r: _Out, f) -> None:
        r.frames += 1
        if r.k < len(r.seq):
            r.k += 1
            done = "".join(r.pieces[: r.k]).split()
            n = len(done) if r.k == len(r.seq) else max(0, len(done) - 1)  # (a word is whole once the next one began)
            for w in ([] if r.mute else r.text.split()[r.sent_words:n]):
                self._emit({"type": "response.output_audio_transcript.delta", "response_id": r.rid, "item_id": r.item, "delta": w + " "})
            r.sent_words = max(r.sent_words, n)
        else:
            r.tail += 1
        voiced = _rms(f.audio) > VOICED_RMS
        if not r.started and not voiced and r.lead < LEAD_MAX:
            r.lead += 1  # Haru's audio follows its text: its quiet lead is not sent
            return
        if not r.started:
            r.started = True
            self.h.lags.append(r.lead)
            log.info("haru: %r: first sound %d frames after its first piece", r.text[:60], r.lead)
        pcm = (np.clip(f.audio, -1, 1) * 32767).astype("<i2").tobytes()
        if not r.mute:
                self._emit({"type": "response.output_audio.delta", "response_id": r.rid, "item_id": r.item, "delta": base64.b64encode(pcm).decode()})
        r.quiet = 0 if voiced else r.quiet + 1
        r.voiced += voiced
        spoken = r.voiced >= VOICED_PER_WORD * len(r.text.split())
        if r.k >= len(r.seq) and (spoken and r.quiet >= QUIET_FRAMES or r.tail >= TAIL_MAX):
            self._finish(r, "completed")

    def _finish(self, r: _Out, status: str, reason: str = "") -> None:
        if r.status:
            return
        r.status, r.reason = status, reason
        if r.mute:
            if self.resp is r:
                self.resp = None
            return r.done.set()
        if status == "completed":
            self._emit({"type": "response.output_audio_transcript.done", "response_id": r.rid, "item_id": r.item, "transcript": r.text})
        if self.resp is r:
            self.resp = None
        self._emit({"type": "response.done", "response": {"id": r.rid, "status": status, "metadata": r.meta, "output": [],
                                                          **({"status_details": {"reason": reason}} if reason else {}), "usage": {}}})
        r.done.set()

    def _cancel(self, why: str) -> None:
        r = self.resp
        if r is not None and not r.status:
            self.mouth.stop()
            log.info("haru: %r stopped at piece %d of %d (%s)", r.text[:60], r.k, len(r.seq), why)
            self._finish(r, "cancelled")

    # ---- the person's turn: the STT, the commit ----

    def _new_turn(self) -> None:
        if self.stt_q is not None and not self.item:
            self.stt_q.put_nowait(("close", None))
        self.stt_q = self.stt_task = None
        self.buf = np.zeros(0, np.float32)
        self.speech, self.item, self.partial, self.cap_s = False, None, "", 0.0
        self.early, self.fired, self._early_want, self._pf = None, None, "", None
        self.spans = _Words()
        self._bcs = []
        self.mouth.listen(self.td is not None)

    async def _stt(self, kind: str, x=None) -> None:
        if kind == "close":
            if self.stt_q is not None:
                self.stt_q.put_nowait(("close", None))
            return
        if self.stt_q is None:
            self.stt_q = asyncio.Queue()
            self.stt_task = self._spawn(self._stt_run(self.stt_q, self.spans))
        self.stt_q.put_nowait((kind, x))

    async def _stt_run(self, q: asyncio.Queue, spans: _Words) -> None:
        from .kyutai import SttSession, sentence_complete

        async def word(text: str) -> None:
            if q is self.stt_q and not self.item:
                self.partial = text
                self.mouth.ears.words = bool(text.split())
                self.mouth.ears.said_end = sentence_complete(text.split()[-1]) if text.split() else False
                self._emit({"type": "molty.partial", "text": text})
                self._early_kick(text)
                await self._between()

        async def end() -> None:  # the kyutai engine's own end of turn (bridge.py), on the same STT
            if q is self.stt_q and self.cfg.haru_ears != "haru":
                words = self.partial.split()
                await self._turn_end("stt" if words and sentence_complete(words[-1]) else "stt hold")

        s = SttSession(self.cfg.stt_url, self.cfg.api_key, flush_s=self.cfg.stt_flush_s, on_word=word, on_turn_end=end,
                       turn_end_threshold=self.cfg.turn_end, turn_end_skip_steps=self.cfg.turn_end_skip_steps,
                       turn_end_hold_s=self.cfg.turn_end_hold_s, connect=ws_connect, flush_pad_s=self.cfg.stt_flush_pad_s,
                       observer=_EarlyPrs(spans, self.cfg.haru_early_th, self.cfg.turn_end_skip_steps, lambda: self._spawn(self._early_end()),
                                          self._early_ok)
                       if self.cfg.haru_ears in ("prs", "gate") and self.cfg.haru_mouth == "kyutai" else spans)
        item = None
        try:
            await s.open()
            while True:
                kind, x = await q.get()
                if kind == "audio":
                    await s.feed_model(x)
                elif kind == "finish":
                    item = x
                    t0 = time.monotonic()
                    text = await s.finish()
                    log.info("haru: transcript in %.0f ms after the turn's end: %r", 1000 * (time.monotonic() - t0), text[:80])
                    # Never fabricate "Hmm." from short ambient noise with 0 words: in hands-free mode
                    # that loops "mm-hm?" -> listen -> room noise -> "mm-hm?" forever.
                    self._heard(item, text)
                    return
                else:
                    return
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 - a failed transcript is said so, never an empty one
            log.warning("haru: stt failed: %s: %s", type(e).__name__, e)
            if item is not None:
                self._emit({"type": "conversation.item.input_audio_transcription.failed", "item_id": item, "error": {"message": str(e)[:200]}})
                self._heard(item, "", emit=False)
        finally:
            await s.close()

    def _heard(self, item: str, text: str, emit: bool = True) -> None:
        self.heard[item] = text
        if emit:
            self._emit({"type": "conversation.item.input_audio_transcription.completed", "item_id": item, "content_index": 0, "transcript": text})
        self._heard_ev.setdefault(item, asyncio.Event()).set()
        self._place(text)

    async def _commit(self, by_box: bool) -> None:
        if self.item:
            return
        item = self.item = self.last_item = self._id("item")
        self.mouth.listen(False)
        self._emit({"type": "input_audio_buffer.committed", "item_id": item, "previous_item_id": None})
        if self.partial:
            self._emit({"type": "conversation.item.input_audio_transcription.delta", "item_id": item, "content_index": 0, "delta": self.partial})
        if self.stt_q is not None:
            self.stt_q.put_nowait(("finish", item))
        else:
            self._heard(item, self.partial)
        if by_box:
            log.info("haru: turn ended by Molty after %.1f s", self.cap_s)

    def _place(self, text: str) -> None:
        """Where this turn's backchannels landed (Kyutai's word spans), into the counters."""
        st, spans = self.h.bc, [tuple(x) for x in self.spans.spans]
        if self.speech:
            st.speech_s += self.mouth.ears.spoke_s
        for word, at in self._bcs:
            where = placement(at, spans)
            st.said += 1
            st.in_pause += where == "pause"
            st.over_words += where == "words"
            log.info("haru: backchannel %r at %.2f s of %r: %s", word, at, text[:60], "in a pause" if where == "pause" else "over their words")
        self._bcs = []

    async def _heard_text(self, item: str | None, wait_s: float = 3.0) -> str:
        if item is None:
            return ""
        ev = self._heard_ev.setdefault(item, asyncio.Event())
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(ev.wait(), wait_s)
        return self.heard.get(item, self.partial)

    # ---- the decision model, early and at the turn's end ----

    def _early_kick(self, heard: str) -> None:
        if self.cfg.haru_early_decide and self.ctx.get("decide") and heard.strip():
            self._early_want = heard
            self._early_wake.set()

    async def _early_loop(self) -> None:
        """While the person speaks: the decision (and the talker's draft when the turn looks like its own) on their
        words so far, the latest words only; and the allowed backchannels, now and then."""
        while not self._closed:
            await self._early_wake.wait()
            self._early_wake.clear()
            heard, ctx = self._early_want, dict(self.ctx)
            if not heard or self.item or (self.early and self.early.heard == heard):
                continue
            try:
                if self.cfg.haru_brain == "prefill":  # the decision and its line in one call
                    p, ms = await asyncio.to_thread(prefill.ask, self.h.llm, ctx.get("prefill"), "turn", heard)
                    out = prefill.head(p)
                    kind = brief.decision(out, heard)[0]
                    draft = (prefill.line(p["line"]) or None) if p["cls"] == "SELF" else None
                else:
                    out, ms = await asyncio.to_thread(self.h.llm.line, brief.CLASSIFY, decide_order(ctx["decide"] + heard), DECIDE_TOKENS)
                    kind = brief.decision(out, heard)[0]
                    draft = None
                    if ctx.get("talk") and (kind == "self" or brief.answers_alone(heard) or brief.asks_skills(heard) or brief.about_molty(heard)):
                        draft, ms2 = await asyncio.to_thread(self.h.llm.line, cache_order(ctx["talk"]), heard, TALK_TOKENS)
                        ms += ms2
                if not self.item or self._early_want == heard:
                    self.early = Early(heard, out, kind, draft, ctx.get("talk") or "")
                log.info("haru: early %s in %d ms on %r%s", kind.upper(), ms, heard[-60:], f", draft {draft!r}" if draft else "")
                if time.monotonic() - self._bc_asked >= BC_REFRESH_S and self.mouth.listening:
                    self._bc_asked = time.monotonic()
                    banned = set(self.ctx.get("banned") or [])
                    if self.cfg.haru_brain == "prefill":  # a sound or silence at this pause (Haru still picks the moment)
                        q, ms3 = await asyncio.to_thread(prefill.ask, self.h.llm, ctx.get("prefill"), "pause", heard)
                        bc = prefill.sound(q, banned)
                        self._set_backchannels([bc] if bc else [])
                        log.info("haru: pause in %d ms on %r: %s", ms3, heard[-60:], repr(bc) if bc else "silence")
                    else:
                        picked, _ = await asyncio.to_thread(self.h.llm.line, BC_PROMPT, heard, 10)
                        self._set_backchannels(backchannels(picked, banned))
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001 - the early words are a bonus: the turn is decided at its end anyway
                log.warning("haru: early decision failed: %s: %s", type(e).__name__, e)

    def _set_backchannels(self, ws: list[str]) -> None:
        bc = {}
        for w in ws:
            ids = list(self.h.tokens(w)[0])
            if ids and ids[0] not in bc and ids[0] not in self.mouth.banned:
                bc[ids[0]] = (w, ids[1:])
        self.mouth.bc = bc

    async def _decide(self, text: str) -> str:
        """The decision's line for the front's request: the early one when the gate lets it (the final words did not
        change it), else the decision model now."""
        heard = text.rsplit(PERSON_NOW, 1)[-1]
        e, st = self.early, self.h.gate
        st.turns += 1
        if e is not None and words(e.heard) == words(heard):
            st.exact += 1
            self.fired = e
            log.info("haru: decided on the early words, exactly the final ones: %r", e.out)
            return e.out
        if e is not None and e.kind not in ("rule", "know") and gate(e.heard, heard):
            st.fired += 1
            self.fired = e
            log.info("haru: gate fired: early %r for %r (final %r)", e.out, e.heard[-60:], heard[-60:])
            self._spawn(self._check(text, heard, e))
            return "AGENT" if e.kind == "agent" else e.out  # (a topic from the early words would be stale: theirs instead)
        out, ms = await self._decision(text, heard)
        log.info("haru: decided %r in %d ms on the final words%s", out, ms, f" (early {e.kind.upper()} on {e.heard[-40:]!r}: not taken)" if e else "")
        return out

    async def _decision(self, text: str, heard: str) -> tuple[str, int]:
        """The decision's line on the final words: brief.CLASSIFY on the front's text, or the prefill model (its line
        kept for the talker)."""
        if self.cfg.haru_brain != "prefill":
            return await asyncio.to_thread(self.h.llm.line, brief.CLASSIFY, decide_order(text), DECIDE_TOKENS)
        p, ms = await asyncio.to_thread(prefill.ask, self.h.llm, self.ctx.get("prefill"), "turn", heard)
        self._pf = (heard, p)
        return prefill.head(p), ms

    async def _check(self, text: str, heard: str, e: Early) -> None:
        """A fired gate, checked after the fact: the final words' own decision."""
        out, _ = await self._decision(text, heard)
        st = self.h.gate
        st.checked += 1
        if brief.decision(out, heard)[0] != e.kind:
            st.wrong += 1
            log.warning("haru: gate wrong: early %s for %r, the final words say %r", e.kind.upper(), e.heard[-60:], out)
        else:
            log.info("haru: gate right: the final words say %r too", out)

    async def _talk(self, req: dict) -> str:
        """The talker's line for the person's last turn: the early draft when its decision was taken and it was drafted
        with these instructions, else the decision model now."""
        heard = await self._heard_text(self.last_item)
        system = req.get("instructions") if isinstance(req.get("instructions"), str) else self.instructions
        e = self.fired or (self.early if self.early and gate(self.early.heard, heard) else None)
        if e is not None and e.draft and (e.talk == system or self.cfg.haru_brain == "prefill"):
            log.info("haru: the talker's line is the early draft (on %r): %r%s", e.heard[-60:], e.draft, _cues(e.draft))
            return e.draft
        if self.cfg.haru_brain == "prefill":  # its line on these words, else one call now; none of its own: today's talker
            p, ms = self._pf[1] if self._pf and words(self._pf[0]) == words(heard) else None, 0
            if p is None:
                p, ms = await asyncio.to_thread(prefill.ask, self.h.llm, self.ctx.get("prefill"), "turn", heard)
            if p.get("cls") != "SELF":  # the front gave the talker a turn it routed elsewhere: its answer after "SELF"
                log.info("haru: the prefill model said %r for a talker turn: its line after SELF", p.get("out", "")[:60])
                p, ms2 = await asyncio.to_thread(prefill.ask, self.h.llm, self.ctx.get("prefill"), "turn", heard, "SELF\n")
                ms += ms2
            if p.get("cls") == "SELF" and (got := prefill.line(p["line"])):
                log.info("haru: the prefill line%s: %r%s", f" in {ms} ms" if ms else "", got, _cues(got))
                return got
            log.info("haru: the prefill model gave no line (%r): the talker's prompt", p.get("out", "")[:80])
        out, ms = await asyncio.to_thread(self.h.llm.line, cache_order(system), heard or "(they said nothing you heard)", TALK_TOKENS)
        log.info("haru: the talker's line in %d ms: %r", ms, out)
        return out

    async def _stall(self, ev: dict) -> None:
        """One prefill-model line per requested wait move (stall.PREFIX): emitted as molty.stall {id, lines}."""
        tid, heard = ev.get("id"), str(ev.get("heard") or "")
        kinds = [k for k in (ev.get("kinds") or []) if k in stall.PREFIX]
        if not isinstance(tid, str) or not heard or not kinds or self.cfg.haru_brain != "prefill":
            return
        bg, lines = ev.get("prefill") or self.ctx.get("prefill"), {}
        for k in kinds:
            if self._closed:
                return
            try:
                p, ms = await asyncio.to_thread(prefill.ask, self.h.llm, bg, "turn", heard, stall.PREFIX[k])
                if p.get("cls") == "SELF" and (got := prefill.line(p["line"])):
                    lines[k] = got
                    log.info("haru: stall %s in %d ms: %r%s", k, ms, got, _cues(got))
            except Exception as e:  # noqa: BLE001
                log.warning("haru: stall %s failed: %s", k, e)
        if lines:
            self._emit({"type": "molty.stall", "id": tid, "lines": lines})

    # ---- responses ----

    async def _respond(self, req: dict) -> None:
        rid, meta = self._id("resp"), req.get("metadata")
        given = " ".join(c.get("text", "") for i in req.get("input") or [] for c in i.get("content") or [] if c.get("type") == "input_text")
        self._emit({"type": "response.created", "response": {"id": rid, "status": "in_progress", "metadata": meta}})
        try:
            if req.get("output_modalities") == ["text"]:
                out = await self._decide(given)
                self._emit({"type": "response.output_text.delta", "response_id": rid, "item_id": self._id("out"), "delta": out})
                self._emit({"type": "response.output_text.done", "response_id": rid, "text": out})
                return self._emit({"type": "response.done", "response": {"id": rid, "status": "completed", "metadata": meta, "output": [], "usage": {}}})
            raw = given if given else _clean(await self._talk(req))
            if not given and (m := prefill.marks(raw)):
                self._emit({"type": "molty.marks", "response_id": rid, "marks": m})
            text = brief.spoken(raw)
            async with self._mouth_lock:
                # forced as a sentence begins (a capital, a short run-in): lines after the opener begin lower case, and
                # forced so they came out garbled (research: HARU.md); its words as given, for the screen
                ids, pieces = self.h.tokens(text[:1].upper() + text[1:]) if text else ((), ())
                if not ids:
                    return self._emit({"type": "response.done", "response": {"id": rid, "status": "completed", "metadata": meta, "output": [], "usage": {}}})
                seq = layout(list(ids), list(pieces), self.h.pad, self.h.eop, run_in=RUN_IN)
                r = _Out(rid, self._id("out"), meta, text, [t for t, _ in seq], [p for _, p in seq], t0=time.monotonic())
                self.resp = r
                self.mouth.say(r.seq)
                self._wake.set()
                await r.done.wait()
            log.info("haru: said %r (%s%s): %d frames, %.0f ms", text[:80], r.status, f", {r.reason}" if r.reason else "", r.frames,
                     1000 * (time.monotonic() - r.t0))
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 - one failed response never stops the session
            log.warning("haru: response failed: %s: %s", type(e).__name__, e)
            self._emit({"type": "error", "error": {"type": "server_error", "code": "haru_response_failed", "message": f"{type(e).__name__}: {e}"[:200]}})
            self._emit({"type": "response.done", "response": {"id": rid, "status": "failed", "metadata": meta, "output": [], "usage": {}}})

    async def _fill(self, word: str) -> None:
        """The opener's word in Haru's own stream (its audio not sent: the front plays the rendered clip at once), so
        Haru's context holds a reply that came the instant the turn ended (held at PAD instead, it learns to wait)."""
        ids, pieces = self.h.tokens(word) if word.strip() else ((), ())
        if not ids:
            return
        async with self._mouth_lock:
            seq = layout(list(ids), list(pieces), self.h.pad, self.h.eop, run_in=RUN_IN)
            r = _Out("fill", "fill", None, word, [t for t, _ in seq], [p for _, p in seq], mute=True, t0=time.monotonic())
            self.resp = r
            self.mouth.say(r.seq)
            self._wake.set()
            # until Haru has said it and gone quiet: its voice lags its text, and the line forced right after it
            # began with it (heard twice: the clip, then Haru's own in the line's audio)
            await r.done.wait()


def _cues(line: str) -> str:
    """A line's cues for the log (the device gets none from a front reply yet: the relay passes marks for agent says only)."""
    m = prefill.marks(line)
    return f", cues {m}" if m else ""


def _clean(line: str) -> str:
    """A generated line as said: no quotes or markup, ends like a sentence."""
    t = re.sub(r"[*_\"#]+", "", line).strip()
    return t if not t or t[-1] in ".!?" else t + "."


class KyutaiSocket(HaruSocket):
    """The same front session with Kyutai TTS as the mouth (config haru_mouth kyutai): no Haru, so the ears are the STT
    (its rule, the early prs signal) and the quiet hold for a hum; each line streamed through moshi-server's TTS."""

    def _barge_in(self) -> None:
        return None

    async def _loop(self) -> None:
        """The person's audio, 133 ms at a time while a listen is open: their voice for the hum's quiet hold."""
        while not self._closed:
            if self.buf.size < FRAME or self.td is None or self.item:
                self._wake.clear()
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._wake.wait(), 0.2)
                if self.td is None or self.item:
                    self.buf = np.zeros(0, np.float32)
                continue
            x, self.buf = self.buf[:FRAME], self.buf[FRAME:]
            m = self.mouth
            m.loud, m.quiet_s = loudness(x, m.quiet_s)
            self.cap_s += FRAME_S
            if m.loud and not self.speech:
                self.speech = True
                self._emit({"type": "input_audio_buffer.speech_started", "audio_start_ms": round(1000 * self.cap_s), "item_id": "pending"})
            if m.listening and (why := m.ears.frame(m.loud, m.quiet_s, 0.0)):
                await self._turn_end(why)

    async def _respond(self, req: dict) -> None:
        from .kyutai import synthesize

        rid, meta = self._id("resp"), req.get("metadata")
        given = " ".join(c.get("text", "") for i in req.get("input") or [] for c in i.get("content") or [] if c.get("type") == "input_text")
        self._emit({"type": "response.created", "response": {"id": rid, "status": "in_progress", "metadata": meta}})
        try:
            if req.get("output_modalities") == ["text"]:
                out = await self._decide(given)
                self._emit({"type": "response.output_text.delta", "response_id": rid, "item_id": self._id("out"), "delta": out})
                self._emit({"type": "response.output_text.done", "response_id": rid, "text": out})
                return self._emit({"type": "response.done", "response": {"id": rid, "status": "completed", "metadata": meta, "output": [], "usage": {}}})
            raw = given if given else _clean(await self._talk(req))
            if not given and (m := prefill.marks(raw)):
                self._emit({"type": "molty.marks", "response_id": rid, "marks": m})
            text = brief.spoken(raw)
            if not text.strip():
                return self._emit({"type": "response.done", "response": {"id": rid, "status": "completed", "metadata": meta, "output": [], "usage": {}}})
            async with self._mouth_lock:
                r = _Out(rid, self._id("out"), meta, text, [], [], t0=time.monotonic())
                self.resp = r
                ws_ = text.split()

                async def audio(pcm: np.ndarray) -> None:
                    if r.status:
                        raise asyncio.CancelledError
                    if not r.started:
                        r.started = True
                        log.info("haru: %r: first TTS audio %.0f ms after the request", text[:60], 1000 * (time.monotonic() - r.t0))
                    b = (np.clip(pcm, -1, 1) * 32767).astype("<i2").tobytes()
                    self._emit({"type": "response.output_audio.delta", "response_id": rid, "item_id": r.item, "delta": base64.b64encode(b).decode()})

                async def word(w: str, start_s: float) -> None:
                    if r.sent_words < len(ws_):
                        self._emit({"type": "response.output_audio_transcript.delta", "response_id": rid, "item_id": r.item,
                                    "delta": ws_[r.sent_words] + " "})
                        r.sent_words += 1

                task = asyncio.ensure_future(synthesize(self.cfg.tts_url, self.cfg.api_key, text, self.cfg.default_voice, audio, on_word=word))
                with contextlib.suppress(asyncio.CancelledError):
                    await task
                self._finish(r, "cancelled" if r.status else "completed")
            log.info("haru: said %r via Kyutai TTS (%s): %.0f ms", text[:80], r.status, 1000 * (time.monotonic() - r.t0))
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 - one failed response never stops the session
            log.warning("haru: response failed: %s: %s", type(e).__name__, e)
            self._emit({"type": "error", "error": {"type": "server_error", "code": "haru_response_failed", "message": f"{type(e).__name__}: {e}"[:200]}})
            self._emit({"type": "response.done", "response": {"id": rid, "status": "failed", "metadata": meta, "output": [], "usage": {}}})

    async def _fill(self, word: str) -> None:
        return None
