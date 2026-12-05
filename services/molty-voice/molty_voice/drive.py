"""`molty-voice run --fake --drive`: the whole conversation at the real Molty, nobody talking to it.

The person's side is synthetic: each front listen the relay opens gets the script's next turn as its audio (a WAV
`<wav dir>/t<n>.wav`, else macOS speech of its words, else a voiced buzz), after the turn's `pause_s`, at real time,
straight into the front's microphone path; Molty's own microphone is ignored. Everything else is as live: the front
hears, decides and speaks through the relay to the device, the script's agent (molty_voice/fake_agent.py) answers, the
front reads it out, Molty listens again. The drive opens the conversation with an agent `listen` (the fake agent's
token: the box's voice token is refused on agent calls) and is done when the conversation ends. Its turns go to the
box log (record.BoxLog): when each turn's speech began and ended.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import wave
from pathlib import Path

import numpy as np

from . import say
from .audio import DEVICE_RATE

log = logging.getLogger("molty_voice")
CHUNK = DEVICE_RATE // 10  # 100 ms, as the device streams
TAIL_S = 8.0  # quiet after the speech, at most, while the front ends the turn
AFTER_LAST_S = 30.0  # the script's last turn said: the conversation's end is waited for this long at most


def _wav(path: Path) -> np.ndarray:
    with wave.open(str(path)) as w:
        x = np.frombuffer(w.readframes(w.getnframes()), "<i2").astype(np.float32) / 32768
        if w.getnchannels() > 1:
            x = x.reshape(-1, w.getnchannels()).mean(axis=1)
        return say.resample(x, w.getframerate(), DEVICE_RATE)


def turn_audio(heard: str, n: int, wav_dir: str | None, voice: str) -> np.ndarray:
    """The person saying turn n (1-based), 16 kHz float."""
    if wav_dir and (Path(wav_dir) / f"t{n}.wav").exists():
        return _wav(Path(wav_dir) / f"t{n}.wav")
    got = say.render(heard) if voice == "say" else None
    if got is not None:
        return got[0]
    t = np.arange(int(max(0.6, 0.32 * len(heard.split())) * DEVICE_RATE)) / DEVICE_RATE
    return (0.25 * (0.5 + 0.5 * np.sin(2 * np.pi * 4 * t)) * np.sign(np.sin(2 * np.pi * 140 * t))).astype(np.float32)


class Driver:
    def __init__(self, front, turns: list[dict], *, wav_dir: str | None = None, voice: str = "say", note=None, start=None,
                 release_ms: int | None = None):
        self.front, self.turns, self.wav_dir, self.voice = front, turns, wav_dir, voice
        self.note = note or (lambda k, v: None)
        self.start = start  # async () -> None: opens the conversation (an agent listen)
        # the person ends each turn themselves (a button release, a tap) this long after their speech: the box hears
        # Molty's end (stt.end) then, whatever its own ears say; None: the box's ears end every turn
        self.release_ms = release_ms
        self.next = 0  # the script's next turn
        self.failed = ""  # why the drive stopped early (the provider refused it), "" when it ran
        self.done = asyncio.Event()
        self._feeds: dict[str, asyncio.Task] = {}

    async def run(self, timeout_s: float = 600) -> None:
        """Opens the conversation and waits for its end: the conversation's, AFTER_LAST_S after the script's last turn,
        or the timeout, whichever comes first."""
        log.info("drive: %d scripted turns; Molty's microphone is ignored", len(self.turns))
        loop = asyncio.get_running_loop()
        end, last = loop.time() + timeout_s, None
        await self.start()
        while not self.done.is_set() and loop.time() < min(end, last or end):
            if getattr(self.front, "fatal", ""):
                self.failed = f"provider: {self.front.fatal}"
                self.note("drive", {"died": self.failed})
                log.warning("drive: stopped at turn %d of %d: %s", self.next, len(self.turns), self.failed)
                return
            if last is None and self.next >= len(self.turns):
                last = loop.time() + AFTER_LAST_S
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self.done.wait(), 0.5)
        if not self.done.is_set():
            log.warning("drive: stopped without the conversation's end, at turn %d of %d", self.next, len(self.turns))
        log.info("drive: done, %d of %d turns spoken", self.next, len(self.turns))

    def listen(self, mid: str) -> None:
        self._feeds[mid] = asyncio.get_running_loop().create_task(self._feed(mid))

    def stop(self, mid: str) -> None:
        task = self._feeds.pop(mid, None)
        if task:
            task.cancel()

    def ended(self, reason: str) -> None:
        self.note("drive", {"ended": reason})
        self.done.set()

    async def _feed(self, mid: str) -> None:
        k = self.next
        turn = self.turns[k] if k < len(self.turns) else None
        speech = turn_audio(turn["heard"], k + 1, self.wav_dir, self.voice) if turn else np.zeros(0, np.float32)
        pause = np.zeros(int((turn or {}).get("pause_s", 0.6) * DEVICE_RATE), np.float32)
        x = np.concatenate([pause, speech, np.zeros(int(TAIL_S * DEVICE_RATE), np.float32)])
        pcm = (np.clip(x, -1, 1) * 32767).astype("<i2").tobytes()
        loop = asyncio.get_running_loop()
        t0, said, start, end = loop.time(), False, pause.size, pause.size + speech.size
        for i, at in enumerate(range(0, len(pcm), CHUNK * 2)):
            await asyncio.sleep(max(0.0, t0 + (i + 1) * 0.1 - loop.time()))  # each chunk once it is "recorded", as Molty's
            if turn and i * CHUNK <= start < (i + 1) * CHUNK:
                self.note("drive", {"turn": k + 1, "listen": mid, "heard": turn["heard"], "speech_start": round(t0 + start / DEVICE_RATE, 4)})
            await self.front.listen_audio(mid, pcm[at:at + CHUNK * 2])
            if turn and not said and (i + 1) * CHUNK >= end:
                said, self.next = True, k + 1
                # (loop time is time.monotonic: the box log's clock)
                self.note("drive", {"turn": k + 1, "listen": mid, "speech_end": round(t0 + end / DEVICE_RATE, 4)})
                log.info("drive: turn %d said (%r)", k + 1, turn["heard"])
                if self.release_ms is not None:
                    asyncio.get_running_loop().create_task(self._release(mid, k + 1))

    async def _release(self, mid: str, n: int) -> None:
        """Molty's explicit end, as a release or tap ends the listen: the relay is told the turn is over (the device stops
        listening) and the front gets its stt.end at once."""
        await asyncio.sleep(self.release_ms / 1000)
        lst = getattr(self.front, "_listen", None)
        if lst is None or lst.mid != mid or lst.turned or lst.ended:
            return
        self.note("drive", {"turn": n, "listen": mid, "release": round(asyncio.get_running_loop().time(), 4)})
        log.info("drive: turn %d released (the explicit end)", n)
        await self.front._send_json({"t": "stt.turn_end", "id": mid})
        await self.front.listen_end(mid)
