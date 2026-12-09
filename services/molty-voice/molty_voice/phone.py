"""The Android voice box over adb-forwarded loopback ports."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import struct
import time
import urllib.request
from dataclasses import replace
from functools import cache

import numpy as np
from py3langid.langid import MODEL_FILE, LanguageIdentifier

from .audio import DEVICE_RATE, MODEL_RATE, Resampler, float_to_pcm16, pcm16_to_float
from .laptop import CHECK_LINE, LaptopError, Listen

log = logging.getLogger(__name__)
HOST = "127.0.0.1"
SPEECH_PORT = 18081
TALKER = f"http://{HOST}:18082"
HEADER = struct.Struct("<I")
MAX_PACKET = 8 << 20
REFINE_BYTES = 10 * DEVICE_RATE * 2
TALKER_DEADLINE = 0.125
PREFILL_DEADLINE = 0.2
HOLD_DEADLINE = 0.65
VOICES = {"en": "alba", "es": "daniela"}
HOLDING_LINES = {
    "en": ("I hear you.", "Let me think.", "One moment."),
    "es": ("Te escucho.", "A ver.", "Un momento."),
}
MASK_FALLBACK = {
    "en": ("Let me think.", "One moment.", "Let me look into that.", "Give me a second.",
           "Let me go through it.", "Let me get my thoughts together."),
    "es": ("Un momento.", "Dejame pensar.", "Dame un segundo.",
           "Dejame revisar eso.", "A ver.", "Ya lo miro."),
}

AMBIGUOUS = {"ok", "okay", "o k", "dale", "no", "ah", "oh", "hm", "hmm", "mm", "mhm", "mm hm"}
# Common one-word lines that the text model cannot confidently identify.
SHORT_LANGUAGE = {"hello": "en", "hi": "en", "hey": "en", "hola": "es", "bien": "es", "decime": "es"}


async def receive(reader):
    size, = HEADER.unpack(await asyncio.wait_for(reader.readexactly(HEADER.size), 15))
    if size > MAX_PACKET:
        raise LaptopError("oversized phone speech packet")
    return await asyncio.wait_for(reader.readexactly(size), 15)


def framed(data: bytes) -> bytes:
    return HEADER.pack(len(data)) + data


@contextlib.asynccontextmanager
async def speech(command: bytes):
    reader, writer = await asyncio.wait_for(asyncio.open_connection(HOST, SPEECH_PORT), 3)
    try:
        writer.write(command)
        await writer.drain()
        yield reader, writer
    finally:
        writer.close()
        with contextlib.suppress(OSError):
            await writer.wait_closed()


def request(path: str, data: dict | None = None, *, deadline: float | None = None) -> dict:
    body = None if data is None else json.dumps(data).encode()
    req = urllib.request.Request(TALKER + path, body, {"Content-Type": "application/json"})
    timeout = 5 if data is None else TALKER_DEADLINE if data["n_predict"] else PREFILL_DEADLINE
    with urllib.request.urlopen(req, timeout=deadline or timeout) as response:
        return json.load(response)


def request_completion(data: dict, timings: dict) -> str:
    data = {**data, "stream": True}
    req = urllib.request.Request(TALKER + "/completion", json.dumps(data).encode(), {"Content-Type": "application/json"})
    started = time.monotonic()
    text = ""
    with urllib.request.urlopen(req, timeout=TALKER_DEADLINE) as response:
        for raw in response:
            if not raw.startswith(b"data:") or raw[5:].strip() == b"[DONE]":
                continue
            token = json.loads(raw[5:]).get("content", "")
            if token.strip():
                ms = round((time.monotonic() - started) * 1000)
                timings.setdefault("first_token_ms", ms)
                timings.setdefault("first_clause_ms", ms)
                text += token
    return text


def complete(text: str, language: str, *, prefill: bool = False, timings: dict | None = None) -> str:
    # The stage 4 model expects the stage 3 user wrapper and a closed Qwen thinking block.
    sentence = text.replace("<|", "").replace("|>", "")[:1000]
    lang = "Rioplatense Spanish" if language == "es" else "English"
    prompt = (f"<|im_start|>system\nYou are Molty. Choose a brief {lang} holding line while the agent thinks. "
              "Use 0 for an acknowledgement, 1 for a question that needs thought, and 2 for a request that "
              "needs time. Output only the digit.<|im_end|>\n"
              "<|im_start|>user\nCONVERSATION:\n(none)\n\nTHE PERSON NOW: " + sentence)
    if not prefill:
        prompt += "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
    data = {"prompt": prompt, "n_predict": 0 if prefill else 1, "cache_prompt": True,
            "id_slot": 0, "temperature": 0}
    if not prefill:
        data["grammar"] = 'root ::= "0" | "1" | "2"'
    raw = request("/completion", data).get("content", "") if timings is None else request_completion(data, timings)
    choice = raw.strip()
    return HOLDING_LINES[language][int(choice)] if choice in ("0", "1", "2") else ""


async def holding_reply(text: str, language: str, timings: dict | None = None) -> tuple[str, bool]:
    if not text.strip():
        return "", False
    started = time.monotonic()
    measured = {} if timings is not None else None
    try:
        line = await asyncio.wait_for(
            asyncio.to_thread(complete, text, language, timings=measured), TALKER_DEADLINE
        )
    except (OSError, ValueError, TimeoutError) as e:
        log.debug("phone holding line fell back: %s", type(e).__name__)
        line = ""
    if timings is not None:
        timings.update(measured)
        if not line:
            timings["first_clause_ms"] = round((time.monotonic() - started) * 1000)
    return (line, True) if line else (HOLDING_LINES[language][2], False)


# The Stage 4 adapter was trained on this prompt layout and these special tokens.
TALKER_SYSTEM = """You are Molty, a quick voice creature. Reply with ONE short, natural spoken line (5 to 12 words) OR ONE exact special token while the slow thinker works.
- Spoken line (5 to 12 words): buy time naturally without repeating or restating what the person just said, and vary your opening every turn. Use specifics ONLY when they come from BRIEF MAY SAY or recent CONVERSATION; otherwise give a fresh, natural holding line or brief reaction (at most an occasional tiny topic tag). Never answer from your own knowledge, never hint at the answer, never invent names, numbers, dates, prices, or yes/no verdicts, and never leak NEVER.
- <handoff> : action/tool request, world knowledge, missing/NEVER fact, unverified status, or off-topic shift.
- <recall>1 to 3 words</recall> : owner memory, saved note, or earlier chat not in MAY SAY.
- <quiet> : person stopped mid-sentence or barely hummed.
Output ONLY the line or token."""


def contextual_hold(text: str, history: list[dict], brief: str = "") -> str:
    lines = []
    for message in history[-6:]:
        who = "Human" if message.get("role") == "human" else "Molty"
        lines.append(f"{who}: {str(message.get('text', ''))[:240]}")
    context = "\n".join(lines) or "(none)"
    brief_prefix = f"BRIEF:\n{brief.strip()}\n\n" if brief.strip() else ""
    prompt = (f"<|im_start|>system\n{TALKER_SYSTEM}<|im_end|>\n"
              f"<|im_start|>user\n{brief_prefix}CONVERSATION:\n{context}\n\nTHE PERSON NOW: {text[:400]}"
              "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n")
    data = {"prompt": prompt, "n_predict": 18, "cache_prompt": True, "id_slot": 0,
            "temperature": 0.35, "stop": ["\n", "<|im_end|>"]}
    data["stream"] = True
    payload = json.dumps(data).encode()
    req = urllib.request.Request(TALKER + "/completion", payload, {"Content-Type": "application/json"})
    raw = ""
    with urllib.request.urlopen(req, timeout=HOLD_DEADLINE) as response:
        for record in response:
            if not record.startswith(b"data:") or record[5:].strip() == b"[DONE]":
                continue
            raw += json.loads(record[5:]).get("content", "")
            clean = re.sub(r"^molty:\s*", "", raw.strip(), flags=re.IGNORECASE)
            if clean in ("<quiet>", "<handoff>") or clean.endswith("</recall>"):
                return clean
            if len(words(clean)) >= 5 and clean.endswith((".", "!", "?")):
                return clean
    return re.sub(r"^molty:\s*", "", raw.strip(), flags=re.IGNORECASE)


@cache
def language_identifier() -> LanguageIdentifier:
    identifier = LanguageIdentifier.from_model_file(MODEL_FILE, norm_probs=True)
    identifier.set_languages(list(VOICES))
    return identifier


def words(text: str) -> list[str]:
    return re.findall(r"[^\W\d_]+", text.casefold())


def text_language(text: str) -> str | None:
    normalized = " ".join(words(text))
    if not normalized or normalized in AMBIGUOUS:
        return None
    if normalized in SHORT_LANGUAGE:
        return SHORT_LANGUAGE[normalized]
    lang, confidence = language_identifier().classify(text)
    return lang if confidence >= 0.8 else None


def speech_chunks(text: str) -> tuple[str, ...]:
    words = list(re.finditer(r"\S+", text))
    if len(words) < 3:
        return (text,)
    end = next(
        (word.end() for word in words[1:4] if word.end() < words[-1].end() and word.group()[-1] in ",.!?;:"),
        words[1 if len(words) <= 4 else 2].end(),
    )
    return text[:end], text[end:].lstrip()


def select_transcript(english: str, spanish: str, previous: str) -> tuple[str, str]:
    """Choose one streaming hypothesis, keeping the previous language when evidence is weak."""
    en_words, es_words = words(english), words(spanish)
    if max(len(en_words), len(es_words)) <= 2:
        for text, tokens in ((spanish, es_words), (english, en_words)):
            if " ".join(tokens) in AMBIGUOUS:
                return text, previous

    spanish_language = text_language(spanish)
    if spanish_language == "es":
        return spanish, "es"
    if text_language(english) == "en":
        return english, "en"
    if spanish_language == "en":
        return spanish, "en"
    preferred, alternate = (english, spanish) if previous == "en" else (spanish, english)
    return preferred or alternate, previous


def adapt(cfg):
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}", cfg.phone_spanish_voice):
        raise LaptopError("phone_spanish_voice must be a voice directory name")
    english_voice = cfg.default_voice if cfg.default_voice != "alba-mackenna/casual.wav" else VOICES["en"]
    return replace(cfg, default_voice=english_voice, voices=[english_voice, cfg.phone_spanish_voice], stt_prompt=CHECK_LINE)


class PhoneListen(Listen):
    def __init__(self, phone, **kw):
        super().__init__(phone, phone.cfg.phone_silence_ms / 1000, **kw)
        self.phone = phone
        self.previous_language = phone.lang
        self.lang = phone.lang
        self.pcm: bytearray | None = bytearray() if phone.final_commands else None
        self.tail = b""
        self.connection = speech(b"L")
        self.prefill = None
        self.opened = False

    async def open(self):
        self.reader, self.writer = await self.connection.__aenter__()
        self.opened = True

    async def _exchange(self, pcm):
        self.writer.write(framed(pcm))
        await self.writer.drain()
        english, spanish = [json.loads(await receive(self.reader))["text"].strip() for _ in range(2)]
        return select_transcript(english, spanish, self.previous_language)

    def refine_command(self) -> bytes | None:
        command = self.phone.final_commands.get(self.lang)
        if command and self.pcm and text_language(self.text) == self.lang:
            return command
        return None

    async def feed(self, pcm16):
        if self.pcm is not None:
            if len(self.pcm) + len(pcm16) <= REFINE_BYTES:
                self.pcm.extend(pcm16)
            else:
                self.pcm = None
        for offset in range(0, len(pcm16), 16384):
            chunk = pcm16[offset:offset + 16384]
            was_ended = self.rule.fired
            if not self._finishing:
                self.rule.audio(pcm16_to_float(chunk))
                # Once words exist, the energy gate can stop the mic while Android decodes the final chunk.
                if self.text:
                    await self._decide()
            if not was_ended and self.rule.fired and self.on_turn_end and self.refine_command():
                # The final decoder receives the complete buffered turn. Hold the tail for streaming fallback.
                self.tail = chunk
                continue
            if self.tail:
                await self._exchange(self.tail)
                self.tail = b""
            text, lang = await self._exchange(chunk)
            if self._finishing:
                continue
            self.lang = lang
            if text and text != self.text:
                await self._on({"t": "partial", "text": text})
                if not self.rule.fired and (self.prefill is None or self.prefill.done()):
                    self.prefill = asyncio.create_task(self.phone.prefill(text, lang))
            await self._decide()

    async def finish(self, timeout=5.0):
        self._finishing = True
        if self._rs is not None:
            await self.feed(float_to_pcm16(self._rs.flush()))
        command = self.refine_command()
        text = await self._refine(command, timeout) if command else ""
        if text:
            lang = self.lang
        else:
            if self.tail:
                await self._exchange(self.tail)
            text, lang = await asyncio.wait_for(self._exchange(b""), timeout)
            # A short streaming partial can be undecided until the final chunk.
            spanish = self.phone.final_commands.get("es")
            if spanish and spanish != command and self.pcm and lang == "es" and text_language(text) == "es":
                text = await self._refine(spanish, timeout) or text
        self.tail = b""
        if text:
            self.phone.lang = lang
        return text

    async def _refine(self, command, timeout):
        try:
            async with speech(command + framed(self.pcm)) as (reader, _):
                text = (await asyncio.wait_for(receive(reader), timeout)).decode().strip()
                log.debug("phone final pass %s: %s", command.decode(), "ready" if text else "empty")
                return text
        except (OSError, EOFError, TimeoutError) as e:
            log.debug("phone final pass failed: %s", type(e).__name__)
            return ""

    async def close(self):
        if self.opened:
            self.opened = False
            await self.connection.__aexit__(None, None, None)
        if self.prefill is not None:
            self.prefill.cancel()


class Phone:
    def __init__(self, cfg):
        self.cfg = cfg
        self.hold_fallback = 0
        self.lang = "en"
        self.clips: dict[tuple[str, str], np.ndarray] = {}
        self.final_commands: dict[str, bytes] = {}

    def new_id(self):
        return "phone"  # Each listen owns its own socket.

    async def warm(self):
        try:
            async with speech(b"H") as (reader, _):
                protocol = await receive(reader)
                if protocol not in (b"phone-2", b"phone-3", b"phone-4", b"phone-5"):
                    raise LaptopError("Android speech needs the current build from android/prepare.sh")
                self.final_commands = {
                    b"phone-2": {}, b"phone-3": {"en": b"R"}, b"phone-4": {"en": b"R", "es": b"Q"},
                    b"phone-5": {"en": b"Q", "es": b"Q"},
                }[protocol]
            await asyncio.gather(asyncio.to_thread(request, "/health"), asyncio.to_thread(language_identifier))
            if self.cfg.tts:
                async with speech(b"V" + framed(self.cfg.phone_spanish_voice.encode())) as (reader, _):
                    if await receive(reader) != b"ready":
                        raise LaptopError("the configured Spanish voice is not staged on Android")
                if not self.clips:
                    await self.warm_clips()
        except (OSError, EOFError, TimeoutError, ValueError) as e:
            raise LaptopError(f"phone services unavailable ({type(e).__name__}); start android/run.sh") from e

    async def prefill(self, text, lang):
        try:
            await asyncio.to_thread(complete, text, lang, prefill=True)
        except (OSError, ValueError) as e:
            log.debug("phone prefill failed: %s", type(e).__name__)

    async def opener(self, text, history=None, brief=""):
        start = time.monotonic()
        move = "line"
        if self.cfg.phone_mask_holds:
            try:
                line = await asyncio.wait_for(
                    asyncio.to_thread(contextual_hold, text, history or [], brief), HOLD_DEADLINE)
                if line.startswith("<recall>") and line.endswith("</recall>"):
                    move = line
                    topic = set(words(line[8:-9]))
                    may_say = re.search(r"^MAY SAY:[ \t]*(.*)$", brief, re.MULTILINE)
                    facts = re.split(r"[.;]", may_say[1]) if may_say else []
                    line = next((fact.strip() for fact in facts
                                 if topic.intersection(words(fact)) and 2 <= len(words(fact)) <= 12), "")
                elif line.startswith("<") or not line:
                    move, line = line or "<quiet>", ""
                if line and text_language(line) != self.lang:
                    line = ""
            except (OSError, ValueError, TimeoutError):
                move = "deadline"
                lines = MASK_FALLBACK[self.lang]
                line = lines[self.hold_fallback % len(lines)]
                self.hold_fallback += 1
        else:
            line, _ = await holding_reply(text, self.lang)
        return {"text": line, "move": move, "ms": round((time.monotonic() - start) * 1000), "model": "qwen3-0.6b-s4"}

    def listen(self, **kw):
        return PhoneListen(self, **kw)

    async def warm_clips(self):
        clips = {}
        for lang in HOLDING_LINES:
            for line in dict.fromkeys(self.holding_lines(lang)):
                for _ in range(2):
                    chunks = []

                    async def keep(samples):
                        chunks.append(samples)

                    await self._synthesize(line, lang, keep)
                    if not chunks:
                        continue
                    clip = np.concatenate(chunks)
                    if clip.size >= self.max_speech_samples(line):
                        log.warning("discarded an overlong phone holding clip")
                        continue
                    clip.flags.writeable = False
                    clips[lang, line] = clip
                    break
        self.clips = clips

    @staticmethod
    def max_speech_samples(text: str) -> int:
        return int(max(4, len(text.split()) * 0.7 + 1) * MODEL_RATE)

    def holding_lines(self, lang):
        return (*HOLDING_LINES[lang], *MASK_FALLBACK[lang]) if self.cfg.phone_mask_holds else HOLDING_LINES[lang]

    def language_for(self, text: str) -> str:
        # Cached and live speech share the same routing and voice models.
        holding = next((lang for lang in HOLDING_LINES if text in self.holding_lines(lang)), None)
        return holding or text_language(text) or self.lang

    async def synthesize(self, text, voice, on_audio, *, on_word=None):
        lang = self.language_for(text)
        clip = self.clips.get((lang, text))
        if clip is not None:
            await on_audio(clip)
            return clip.size
        if lang == "en":
            # Pocket already streams PCM during synthesis.
            return await self._synthesize(text, lang, on_audio)
        total = 0
        # The device can play the first chunk while the phone renders the rest.
        for chunk in speech_chunks(text):
            total += await self._synthesize(chunk, lang, on_audio)
        return total

    async def _synthesize(self, text, lang, on_audio):
        command = b"S" if lang == "es" else b"E"
        async with speech(command + framed(text.encode())) as (reader, _):
            rate, = HEADER.unpack(await receive(reader))
            resample = Resampler(rate, MODEL_RATE) if rate != MODEL_RATE else None
            total = 0
            limit = self.max_speech_samples(text)
            while chunk := await receive(reader):
                audio = np.frombuffer(chunk, dtype="<f4")
                if resample is not None:
                    audio = resample.process(audio)
                audio = audio[:limit - total]
                if audio.size:
                    await on_audio(audio)
                    total += audio.size
                if total >= limit:
                    log.warning("stopped overlong phone speech after %.1f s", total / MODEL_RATE)
                    return total
            if resample is not None:
                tail = resample.flush()[:limit - total]
                if tail.size:
                    await on_audio(tail)
                    total += tail.size
            if not total:
                raise LaptopError("phone TTS made no audio")
            return total

    async def close(self):
        pass  # The foreground Android runner owns both processes.
