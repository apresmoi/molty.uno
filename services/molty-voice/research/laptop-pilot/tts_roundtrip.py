"""Intelligibility check for the TTS samples: each samples/<engine>.wav is resampled to 16 kHz and heard back by
Apple's on-device recognizer (bin/stt_stream, run stt_bench.py first). Word error rate vs the 12-word line.
   .venv/bin/python tts_roundtrip.py"""
import json, subprocess
from pathlib import Path
from stt_bench import edits, words
from tts_bench import LINE

HERE = Path(__file__).parent
out = HERE / "samples" / "16k"
out.mkdir(exist_ok=True)
files = []
for w in sorted((HERE / "samples").glob("*.wav")):
    f = out / w.name
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(w), "-ac", "1", "-ar", "16000", str(f)], check=True)
    files.append(str(f))
res = subprocess.run([str(HERE / "bin/stt_stream"), "analyzer", "300", "1", *files], capture_output=True, text=True).stdout
for r in map(json.loads, filter(None, res.splitlines())):
    e = edits(words(LINE), words(r["text"]))
    print(f"{Path(r['file']).stem:12} WER {100 * e / len(words(LINE)):4.0f}%  heard: {r['text']}")
