"""The laptop engine (docs/VOICE-TIERS.md tier 3): ears and mouth for the relay on a Mac, no GPU, no key.

It plays the kyutai engine's part (bridge.py serves the relay exactly as with Kyutai: stt.partial, stt.turn_end,
stt.final, tts audio and tts.word), with both halves on this machine:

- Ears: Apple's on-device SpeechAnalyzer + SpeechTranscriber (macOS 26, offline once its model is installed), in a
  small Swift helper (ears.swift, built once with swiftc like say_marks.swift) that runs every listen of the box.
  `Listen` has SttSession's interface. Apple has no pause predictor, so the turn ends by silence: `SilenceRule`,
  laptop_silence_ms of quiet audio once the person spoke (research/laptop-pilot/REPORT.md: ~300 ms). A pause that long
  inside a sentence ends the turn too: there is no mid-sentence hold (Apple's partials carry no punctuation).
- Mouth: Kyutai's Pocket TTS on the CPU, streaming (`Mouth.synthesize` has kyutai.synthesize's interface). Pocket
  gives no word timing: each sentence is made on its own and its words are placed on its audio once it is all made
  (the forced aligner, ctc.py, when installed, else the envelope, cues.py), while the next one is made. Pocket runs
  ~13x faster than it plays, so a sentence's cues come before its sound, but the first one's may come a little after
  its first words (the device shows a late word at once).

Needs `molty-voice[laptop]` (Pocket TTS, the aligner), Apple Silicon, macOS 26 and swiftc (Xcode command line tools).
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import re
import shutil
import subprocess
import sys
import threading
from pathlib import Path

import numpy as np

from . import cues
from .audio import DEVICE_RATE, MODEL_RATE, Resampler, float_to_pcm16, pcm16_to_float
from .config import Config
from .kyutai import EnergyGate

log = logging.getLogger("molty_voice")

CACHE = Path.home() / ".cache" / "molty-voice" / "ears"
PLIST = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>uno.molty.voice.ears</string>
<key>CFBundleName</key><string>molty-voice ears</string>
<key>NSSpeechRecognitionUsageDescription</key><string>Molty hears you on this Mac.</string>
</dict></plist>
"""
READY_S = 600.0  # the helper's first start may download Apple's speech model
GATE_FRAME = DEVICE_RATE * 80 // 1000  # the silence rule looks at 80 ms frames (EnergyGate's floor is tuned for them)
_SENTENCE_END = re.compile(r"[.!?…][\"')\]”’]*$")


class LaptopError(RuntimeError):
    pass


# ---------------- ears ----------------


class SilenceRule:
    """End of turn by silence: `turn_end` once the person spoke (a word heard, or VOICE_S of loud audio: Apple writes a
    short turn's words only about a second after it, or at the end) and the audio has been quiet `silence_s` since its
    last loud frame; `no_speech` (when asked) once nobody spoke for `no_speech_s` of audio. Loud is kyutai.EnergyGate's
    rule (12 dB over the tracked noise floor, over -55 dBFS); time is the audio fed (the device's clock)."""

    VOICE_S = 0.24  # three loud 80 ms frames: a short "yes", never a knock

    def __init__(self, silence_s: float, no_speech_s: float | None = None):
        self.silence_s, self.no_speech_s = silence_s, no_speech_s
        self.gate = EnergyGate()
        self.words = 0
        self.loud = 0  # loud frames so far
        self._word_at = 0  # the frame a word first came at, when nothing was loud yet (a voice under the gate)
        self.last_word = ""
        self.fired = self.no_speech_fired = False
        self._tail = np.zeros(0, np.float32)

    def audio(self, x: np.ndarray) -> None:
        x = np.concatenate([self._tail, np.asarray(x, np.float32)])
        n = len(x) // GATE_FRAME * GATE_FRAME
        for i in range(0, n, GATE_FRAME):
            self.gate.frame(x[i : i + GATE_FRAME])
            self.loud += self.gate.last_loud == self.gate.frames
        self._tail = x[n:]

    def heard(self, text: str) -> None:
        w = text.split()
        if w and not self.words and not self.loud:
            self._word_at = self.gate.frames
        self.words, self.last_word = len(w), (w[-1] if w else "")

    def quiet_s(self) -> float:
        return (self.gate.frames - max(self.gate.last_loud, self._word_at, 0)) * GATE_FRAME / DEVICE_RATE

    def spoke(self) -> bool:
        return self.words > 0 or self.loud * GATE_FRAME / DEVICE_RATE >= self.VOICE_S - 1e-9

    def check(self) -> str | None:
        """"turn_end", "no_speech" or None; each fires once, and never one after the other."""
        if self.fired or self.no_speech_fired:
            return None
        if self.spoke() and self.silence_s > 0 and self.quiet_s() >= self.silence_s - 1e-9:
            self.fired = True
            return "turn_end"
        if not self.spoke() and self.no_speech_s and self.quiet_s() >= self.no_speech_s - 1e-9:
            self.no_speech_fired = True
            return "no_speech"
        return None


def _build_helper() -> Path:
    """ears.swift built once into the cache (again when the source is newer), Info.plist embedded."""
    src, exe = Path(__file__).with_name("ears.swift"), CACHE / "ears"
    if exe.exists() and exe.stat().st_mtime >= src.stat().st_mtime:
        return exe
    if sys.platform != "darwin" or shutil.which("swiftc") is None:
        raise LaptopError("the laptop engine's ears need macOS 26 and swiftc (xcode-select --install)")
    CACHE.mkdir(parents=True, exist_ok=True)
    plist = CACHE / "Info.plist"
    plist.write_text(PLIST)
    r = subprocess.run(["swiftc", "-O", "-swift-version", "5", str(src), "-o", str(exe), "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT",
                        "-Xlinker", "__info_plist", "-Xlinker", str(plist)], capture_output=True, text=True)
    if r.returncode != 0:
        raise LaptopError(f"building the ears failed (macOS 26 SDK needed): {r.stderr.strip()[-300:]}")
    return exe


class Ears:
    """The Swift helper, one process for every listen, started on first use and again after it died."""

    def __init__(self, locale: str = "en-US", exe: Path | None = None):
        self.locale, self.exe = locale, exe
        self.proc: asyncio.subprocess.Process | None = None
        self.listens: dict[str, Listen] = {}
        self._start_lock = asyncio.Lock()
        self._reader: asyncio.Task | None = None
        self._n = 0

    async def start(self) -> None:
        async with self._start_lock:
            if self.proc is not None and self.proc.returncode is None and self._reader is not None and not self._reader.done():
                return
            await self.stop()  # a helper that died: gone for good, a new one starts
            exe = self.exe or await asyncio.to_thread(_build_helper)
            self.proc = await asyncio.create_subprocess_exec(str(exe), self.locale, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                                                             limit=1 << 20)
            try:
                first = await asyncio.wait_for(self.proc.stdout.readline(), READY_S)
                m = json.loads(first or b"{}")
            except (TimeoutError, ValueError) as e:
                await self.stop()
                raise LaptopError(f"the ears did not start: {type(e).__name__}") from e
            if m.get("t") != "ready":
                await self.stop()
                raise LaptopError(f"the ears did not start: {m.get('error') or 'no answer'}"[:300])
            self._reader = asyncio.create_task(self._read(self.proc))
            log.info("laptop ears ready (Apple SpeechAnalyzer, %s, on this Mac)", self.locale)

    async def _read(self, proc) -> None:
        try:
            while line := await proc.stdout.readline():
                try:
                    m = json.loads(line)
                except ValueError:
                    continue
                lst = self.listens.get(m.get("id")) if isinstance(m, dict) else None
                if lst is not None:
                    await lst._on(m)
                elif isinstance(m, dict) and m.get("t") == "error":
                    log.warning("laptop ears: %s", str(m.get("error"))[:200])
        finally:
            for lst in list(self.listens.values()):
                lst._fail("the ears stopped")

    async def send(self, obj: dict) -> None:
        p = self.proc
        if p is None or p.returncode is not None or p.stdin is None:
            raise LaptopError("the ears are not running")
        try:
            p.stdin.write(json.dumps(obj, separators=(",", ":")).encode() + b"\n")
            await p.stdin.drain()
        except (BrokenPipeError, ConnectionResetError) as e:
            raise LaptopError("the ears stopped") from e

    def new_id(self) -> str:
        self._n += 1
        return f"l{self._n}"

    async def stop(self) -> None:
        p, self.proc = self.proc, None
        if p is not None and p.returncode is None:
            with contextlib.suppress(Exception):
                p.stdin.close()
            try:
                await asyncio.wait_for(p.wait(), 2)
            except TimeoutError:
                p.kill()
                await p.wait()
        if self._reader is not None:
            self._reader.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._reader
            self._reader = None


class Listen:
    """One streaming transcription by the ears, with SttSession's interface: open(), feed() PCM16 @16 kHz as it
    arrives, finish() -> text, close(). Partials go to on_word (the whole text so far), the silence rule's verdicts
    to on_turn_end / on_no_speech, and its end-of-turn decision to the turn trace (`observer.end` / `.ns`)."""

    def __init__(self, ears: Ears, silence_s: float, *, on_word=None, on_turn_end=None, on_no_speech=None, no_speech_s: float | None = None,
                 observer=None, **_kyutai):  # the kyutai engine's tuning (pause threshold, hold, prompt, ...) has no meaning here
        self.ears, self.on_word, self.on_turn_end, self.on_no_speech, self.observer = ears, on_word, on_turn_end, on_no_speech, observer
        self.rule = SilenceRule(silence_s, no_speech_s if on_no_speech else None)
        self.id = ears.new_id()
        self.text = ""
        self.words: list[str] = []
        self._final: asyncio.Future | None = None
        self._failure: str | None = None
        self._finishing = False
        self._done = False
        self._rs: Resampler | None = None

    async def open(self) -> None:
        await self.ears.start()
        self._final = asyncio.get_running_loop().create_future()
        self.ears.listens[self.id] = self
        await self.ears.send({"t": "start", "id": self.id})

    def _check(self) -> None:
        if self._failure:
            raise LaptopError(self._failure)

    def _fail(self, why: str) -> None:
        self._failure = self._failure or why
        if self._final is not None and not self._final.done():
            self._final.set_exception(LaptopError(self._failure))
            self._final.exception()  # retrieved: never "exception was never retrieved" when nobody waits

    async def _on(self, m: dict) -> None:
        t = m.get("t")
        if t == "partial" and isinstance(m.get("text"), str):
            self.text = m["text"]
            self.words = self.text.split()
            self.rule.heard(self.text)
            if self.on_word and self.text:
                await self.on_word(self.text)
            await self._decide()
        elif t == "final" and self._final is not None and not self._final.done():
            self._final.set_result(str(m.get("text") or "").strip())
        elif t == "error":
            self._fail(f"the ears failed: {str(m.get('error'))[:160]}")

    async def _decide(self) -> None:
        verdict = None if self._finishing else self.rule.check()
        if verdict and self.observer is not None:
            at = round(self.rule.gate.frames * GATE_FRAME / DEVICE_RATE, 2)
            with contextlib.suppress(Exception):  # the trace is best effort, never the turn
                if verdict == "turn_end":
                    self.observer.end = {"at": at, "rule": "silence", "word": self.rule.last_word[:24], "held_s": round(self.rule.quiet_s(), 2), "ema": 0.0}
                else:
                    self.observer.ns = {"at": at, "quiet_s": round(self.rule.quiet_s(), 2), "ema": 0.0, "why": "no word, no loud audio"}
        if verdict == "turn_end" and self.on_turn_end:
            await self.on_turn_end()
        elif verdict == "no_speech" and self.on_no_speech:
            await self.on_no_speech()

    async def feed(self, pcm16: bytes) -> None:
        self._check()
        if not pcm16:
            return
        await self.ears.send({"t": "audio", "id": self.id, "pcm": base64.b64encode(pcm16).decode()})
        if not self._finishing:
            self.rule.audio(pcm16_to_float(pcm16))
            await self._decide()

    async def feed_model(self, x: np.ndarray) -> None:
        """Audio at the TTS's rate (float32 @24 kHz), e.g. a line to check."""
        self._rs = self._rs or Resampler(MODEL_RATE, DEVICE_RATE)
        await self.feed(float_to_pcm16(self._rs.process(np.asarray(x, np.float32))))

    async def finish(self, timeout: float = 5.0) -> str:
        self._check()
        self._finishing = True
        if self._rs is not None:
            await self.feed(float_to_pcm16(self._rs.flush()))
        await self.ears.send({"t": "end", "id": self.id})
        try:
            text = await asyncio.wait_for(asyncio.shield(self._final), timeout)
        except TimeoutError as e:
            raise LaptopError("the ears' final did not come in time") from e
        self._done = True
        return text

    async def close(self) -> None:
        self.ears.listens.pop(self.id, None)
        if not self._done:
            self._done = True
            with contextlib.suppress(Exception):
                await self.ears.send({"t": "cancel", "id": self.id})


# ---------------- mouth ----------------


def sentences(text: str) -> list[list[str]]:
    """The text's whitespace tokens (the device's words, tts.word's i), grouped into sentences in order."""
    out: list[list[str]] = [[]]
    for w in text.split():
        out[-1].append(w)
        if _SENTENCE_END.search(w):
            out.append([])
    return [s for s in out if s]


def place(x16: np.ndarray, words: list[str], ctc=None) -> list[int]:
    """Each word's start in `x16` (16 kHz float), in samples: the forced aligner's when it hears them, else the
    envelope's (cues.Aligner on the whole line), else spread by syllables. One per word, in order."""
    if ctc is not None:
        with contextlib.suppress(Exception):  # a line it cannot place: the envelope
            got = ctc.starts(x16, words)
            if got is not None and len(got) == len(words):
                return [int(s) for s in got]
    a = cues.Aligner()
    a.text(words, final=True)
    a.feed(x16)
    a.step()
    a.finish()
    a.step()
    if len(a.starts) == len(words):
        return [int(s) for s in a.starts]
    syl = np.cumsum([0.0] + [max(cues.syllables(w), 0.5) for w in words])
    return [int(x16.size * s / syl[-1]) for s in syl[:-1]]


class Mouth:
    """Pocket TTS, loaded once; one line made at a time (the model is not thread safe)."""

    def __init__(self):
        self.model = None
        self.ctc = None
        self._states: dict[str, object] = {}
        self._gen = threading.Lock()

    def load(self, voice: str) -> None:
        if self.model is None:
            try:
                from pocket_tts import TTSModel
            except ImportError as e:
                raise LaptopError("the laptop engine's mouth needs Pocket TTS: install molty-voice[laptop]") from e
            logging.getLogger("pocket_tts").setLevel(logging.WARNING)
            self.model = TTSModel.load_model()
            from . import ctc

            self.ctc, why = ctc.load()
            log.info("laptop mouth: Pocket TTS on the CPU; word cues by %s", "forced alignment" if self.ctc else f"the envelope ({why})")
        self.state(voice)

    def state(self, voice: str):
        if voice not in self._states:
            with self._gen:
                self._states[voice] = self.model.get_state_for_audio_prompt(voice)
        return self._states[voice]

    @property
    def rate(self) -> int:
        return int(self.model.sample_rate) if self.model is not None else MODEL_RATE

    async def synthesize(self, text: str, voice: str, on_audio, *, on_word=None) -> int:
        """kyutai.synthesize's interface: on_audio gets float32 @24 kHz chunks as they are made, on_word(word, start_s)
        once per whitespace token of `text`, in order (start_s into this line's audio). Returns samples made."""
        if self.model is None:
            await asyncio.to_thread(self.load, voice)
        state = await asyncio.to_thread(self.state, voice)
        if self.rate != MODEL_RATE:
            raise LaptopError(f"Pocket TTS makes {self.rate} Hz audio, the box expects {MODEL_RATE}")
        loop = asyncio.get_running_loop()
        total, cued = 0, None  # cued: the last sentence's cues, sent after the ones before (tts.word's i is the text's)

        async def cue(before, words: list[str], x: np.ndarray, at: float) -> None:
            if before is not None:
                await before
            starts = [0] * len(words)
            if x.size:
                rs = Resampler(MODEL_RATE, DEVICE_RATE)
                starts = await asyncio.to_thread(place, np.concatenate([rs.process(x), rs.flush()]), words, self.ctc)
            for w, s in zip(words, starts):
                await on_word(w, at + s / DEVICE_RATE)

        try:
            for words in sentences(text):
                q: asyncio.Queue = asyncio.Queue()
                stop = threading.Event()

                def run(line=" ".join(words), q=q, stop=stop) -> None:
                    try:
                        with self._gen:
                            for c in self.model.generate_audio_stream(state, line, stop=stop):
                                loop.call_soon_threadsafe(q.put_nowait, c.numpy().astype(np.float32))
                        loop.call_soon_threadsafe(q.put_nowait, None)
                    except Exception as e:  # noqa: BLE001 - surfaced as the line's error
                        loop.call_soon_threadsafe(q.put_nowait, e)

                job = loop.run_in_executor(None, run)
                parts: list[np.ndarray] = []
                try:
                    while (c := await q.get()) is not None:
                        if isinstance(c, Exception):
                            raise LaptopError(f"Pocket TTS failed: {type(c).__name__}: {c}"[:200])
                        parts.append(c)
                        await on_audio(c)
                finally:
                    stop.set()  # a cancelled line stops being made at once (the lock keeps the next one waiting till then)
                await job
                x = np.concatenate(parts) if parts else np.zeros(0, np.float32)
                if on_word is not None:  # placed while the next sentence is made: its audio never waits on them
                    cued = asyncio.create_task(cue(cued, words, x, total / MODEL_RATE))
                total += x.size
            if cued is not None:
                await cued
        finally:
            if cued is not None and not cued.done():
                cued.cancel()
        if total == 0:
            raise LaptopError("Pocket TTS made no audio")
        return total


# ---------------- the engine ----------------


CHECK_LINE = "The quick brown fox jumps over the lazy dog."  # `check`: no contraction, no name Apple may spell its own way


def adapt(cfg: Config) -> Config:
    """The box's config as the laptop engine reads it: its voice is laptop_voice, its voices Pocket's catalog; the STT
    anchor line (Kyutai's, unused here) is only `check`'s round trip."""
    from dataclasses import replace

    voices = [cfg.laptop_voice] + [v for v in cfg.laptop_voices if v != cfg.laptop_voice]
    return replace(cfg, default_voice=cfg.laptop_voice, voices=voices, stt_prompt=CHECK_LINE)


class Laptop:
    def __init__(self, cfg: Config, ears_exe: Path | None = None):
        self.cfg = cfg
        self.ears = Ears(cfg.laptop_locale, ears_exe)
        self.mouth = Mouth()

    async def warm(self) -> None:
        """Both halves up before the box offers anything (the first start builds the ears and fetches the models)."""
        await asyncio.gather(self.ears.start() if self.cfg.stt else asyncio.sleep(0),
                             asyncio.to_thread(self.mouth.load, self.cfg.default_voice) if self.cfg.tts else asyncio.sleep(0))

    def listen(self, **kw) -> Listen:
        return Listen(self.ears, self.cfg.laptop_silence_ms / 1000, **kw)

    async def synthesize(self, text: str, voice: str, on_audio, *, on_word=None) -> int:
        return await self.mouth.synthesize(text, voice, on_audio, on_word=on_word)

    async def close(self) -> None:
        await self.ears.stop()
