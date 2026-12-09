"""Replay identical simulated mic frames against Android final-pass recognizers."""

import argparse
import asyncio
import json
from pathlib import Path
import tempfile
import time

from molty_voice import phone
from molty_voice.config import Config
from molty_sim.metrics import stats
from molty_sim.scenario import load
from molty_sim.spanish_wer import edits, tokens
from molty_sim.voice import Mic, Synth

DEVICE_FOLDER = "/data/local/tmp/molty-phone/whisper-study"
baseline = phone.PhoneListen._refine


async def replay(mode, output, cache, pilot, audio_context):
    process = None
    used = False
    cfg = phone.adapt(Config(engine="phone", tts=False))
    engine = phone.Phone(cfg)
    await engine.warm()
    scene = load("tools/sim/scenarios/phone.yaml")
    synth = Synth("", cache)
    turns = [t for t in scene.turns if t.id.startswith("es-")]
    if pilot:
        turns = [turns[i] for i in (0, 8, 12)]
    rows = []
    try:
        if mode != "parakeet":
            process = await asyncio.create_subprocess_exec(
                "adb", "shell", "-T",
                f"cd {DEVICE_FOLDER} && exec taskset f8 ./whisper-probe {mode}.bin {audio_context}",
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            )
            if (await asyncio.wait_for(process.stdout.readline(), 30)).strip() != b"ready":
                raise RuntimeError("Whisper did not start on Android")

            async def whisper(self, command, timeout):
                if command != b"Q":
                    return await baseline(self, command, timeout)
                nonlocal used
                used = True
                process.stdin.write(phone.framed(self.pcm))
                await process.stdin.drain()
                async with asyncio.timeout(timeout):
                    size, = phone.HEADER.unpack(await process.stdout.readexactly(phone.HEADER.size))
                    if size > phone.MAX_PACKET:
                        raise ValueError("Invalid Whisper reply size")
                    return (await process.stdout.readexactly(size)).decode().strip()

            phone.PhoneListen._refine = whisper

        for turn in turns:
            used = False
            clip = await synth.clip(turn)
            pcm = Mic(clip).read(round((clip.speech_end_s + .25) * 16000)).tobytes()
            listen = engine.listen()
            await listen.open()
            try:
                for offset in range(0, len(pcm), 9600):
                    await listen.feed(pcm[offset:offset+9600])
                start = time.monotonic()
                heard = await listen.finish(timeout=60 if audio_context == 0 else 20)
                ms = (time.monotonic() - start) * 1000
                expected = tokens(turn.text)
                word_edits = edits(expected, tokens(heard))
                raw_edits = edits(tokens(turn.text, normalize=False), tokens(heard, normalize=False))
                row = dict(id=turn.id, text=turn.text, heard=heard, ms=round(ms, 1),
                           errors=len(word_edits), words=len(expected), used=used,
                           word_edits=word_edits, raw_edits=raw_edits)
                rows.append(row)
                print(row, flush=True)
            finally:
                await listen.close()
        if output:
            output.write_text(json.dumps(rows, ensure_ascii=False))
        for group in (rows, [r for r in rows if "human" in r["id"]], [r for r in rows if "human" not in r["id"]]):
            print(stats([r["ms"] for r in group]), sum(r["errors"] for r in group),
                  sum(r["words"] for r in group), sum(r["used"] for r in group), flush=True)
    finally:
        if process:
            process.stdin.close()
            await process.wait()
        phone.PhoneListen._refine = baseline


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__ or "Replay the phone's Spanish final pass.")
    parser.add_argument("mode", choices=("parakeet", "small", "turbo"))
    parser.add_argument("--out", type=Path)
    parser.add_argument("--pilot", action="store_true")
    parser.add_argument("--audio-context", type=int, default=-1, help="Whisper context frames (0 for model default)")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temporary:
        asyncio.run(replay(args.mode, args.out, Path(temporary), args.pilot, args.audio_context))
