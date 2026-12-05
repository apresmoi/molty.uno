#!/bin/sh
# Reruns every measurement in REPORT.md and writes the raw output to results/.
# Needs: macOS 26 on Apple Silicon, swiftc (Xcode command line tools), uv, ffmpeg, Ollama running.
# First run downloads models: Kokoro (Hugging Face + GitHub release), Piper voice, Pocket TTS, two Ollama models.
set -e
cd "$(dirname "$0")"
[ -x .venv/bin/python ] || { uv venv -q --python 3.12 .venv && uv pip install -q --python .venv/bin/python \
  faster-whisper soundfile psutil numpy kokoro-onnx piper-tts mlx-lm mlx-audio "misaki[en]" pocket-tts; }
mkdir -p results models bin samples
M=models
[ -f $M/kokoro-v1.0.onnx ] || curl -sSL -o $M/kokoro-v1.0.onnx https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
[ -f $M/voices-v1.0.bin ] || curl -sSL -o $M/voices-v1.0.bin https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
for f in en_US-lessac-medium.onnx en_US-lessac-medium.onnx.json; do
  [ -f $M/$f ] || curl -sSL -o $M/$f https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/$f
done

# 1. speech to text (builds bin/stt_stream)
python3 stt_bench.py 3 | tee results/stt.txt
./offline_check.sh | tee results/stt_offline.txt

# 2a. Apple synthesizer, best installed English voice on this Mac (only compact voices are installed here)
swiftc -O -swift-version 5 tts_apple.swift -o bin/tts_apple
/usr/bin/time -l bin/tts_apple com.apple.voice.compact.en-US.Samantha 10 \
  "Okay, your calendar is clear today, so let me check the rest." samples/apple-samantha.wav > results/tts_apple.txt 2> results/tts_apple_time.txt
python3 - <<'PY' | tee -a results/tts_apple.txt
import json
r = [json.loads(l) for l in open("results/tts_apple.txt") if l.startswith("{")]
f = sorted(x["first_ms"] for x in r); t = sorted(x["total_ms"] for x in r)
p = lambda xs, q: xs[min(len(xs) - 1, round(q * (len(xs) - 1)))]
print(f"SUMMARY apple: first audio p50 {p(f,.5):.0f} p90 {p(f,.9):.0f} ms, whole line p50 {p(t,.5):.0f} ms, audio {r[0]['audio_s']:.2f} s")
PY
grep -E "maximum resident|user|sys" results/tts_apple_time.txt | head -3

# 2b/2c. open models
for e in kokoro-mlx kokoro-onnx pocket piper; do
  .venv/bin/python tts_bench.py $e 10 2>/dev/null | tee results/tts_$e.txt | grep SUMMARY
done
.venv/bin/python tts_roundtrip.py | tee results/tts_roundtrip.txt

# 3. quick line
for m in qwen3:1.7b qwen3:4b-instruct; do ollama pull $m > /dev/null 2>&1; .venv/bin/python llm_bench.py ollama $m | tee results/llm_ollama_$m.txt | grep SUMMARY; done
HF_HUB_OFFLINE=1 .venv/bin/python llm_bench.py mlx Qwen/Qwen3-1.7B 2>/dev/null | tee results/llm_mlx_qwen3-1.7b.txt | grep SUMMARY
