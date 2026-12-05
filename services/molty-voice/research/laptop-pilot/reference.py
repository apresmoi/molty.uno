"""Reference transcripts for the recorded turns: Whisper large-v3 (faster-whisper, CPU, cached model).
   .venv/bin/python reference.py <wav>...  ->  whisper_ref.json  (then hand-checked into reference.json)"""
import json, sys, time
import soundfile as sf
from faster_whisper import WhisperModel

m = WhisperModel("large-v3", device="cpu", compute_type="int8")
out = {}
for f in sys.argv[1:]:
    t = time.time()
    segs, _ = m.transcribe(sf.read(f, dtype="float32")[0], language="en", beam_size=5)
    out[f.rsplit("/", 1)[-1]] = " ".join(s.text.strip() for s in segs)
    print(f, f"{time.time() - t:.2f}s", out[f.rsplit('/', 1)[-1]])
json.dump(out, open("whisper_ref.json", "w"), indent=1)
