# Laptop voice box pilot (no GPU card, no paid key)

Measured 2026-12-05 on an Apple M5 Pro, 64 GB, macOS 26.5.1, under normal background load (load average 12 to 17). Every number comes from `./run_all.sh`; raw output in `results/`.

## Numbers

| Stage | Engine | p50 | p90 | Notes |
|---|---|---|---|---|
| STT, finalize to final text | SpeechAnalyzer + SpeechTranscriber | 31 ms | 49 ms | WER 2.4% ("Molty" heard "Malty"); 24/24 turns |
| STT, same | SpeechAnalyzer + DictationTranscriber | 15 ms | 30 ms | WER 2.6%; drops the two shortest turns without a silence tail |
| STT | SFSpeechRecognizer on-device | n/a | n/a | refused: needs Siri and Dictation switched on |
| TTS first audio, 12 words | Apple synthesizer, Samantha compact | 10 ms | 11 ms | 45 MB; robotic; only compact voices installed |
| TTS first audio | Kokoro-82M, MLX | 114 ms | 133 ms | 775 MB, 1 core; most natural by reputation |
| TTS first audio | Kokoro-82M, ONNX CPU | 486 ms | 503 ms | 668 MB, 8 cores busy |
| TTS first audio | Kyutai Pocket TTS, CPU streaming | 24 ms | 25 ms | 963 MB, 1.7 cores; whole line 263 ms |
| TTS first audio | Piper lessac-medium, CPU | 46 ms | 49 ms | 262 MB; clear but flat |
| Quick line, first sentence | Qwen3-1.7B, MLX | 141 ms | 367 ms | first token 44 ms |
| Quick line, first sentence | qwen3:1.7b, Ollama | 226 ms | 463 ms | first token 58 ms |
| Quick line, first sentence | qwen3:4b-instruct, Ollama | 336 ms | 496 ms | first token 88 ms |

All TTS samples were transcribed back word for word (0% WER, `tts_roundtrip.py`). Naturalness is the models' reputation plus that check, not listening. Listen to `samples/`.

## Method

- STT (`stt_bench.py`, `stt_stream.swift`): the 8 recorded turns streamed in 20 ms chunks at real time, 3 runs after a warm-up, finalized at once or after 300 ms of silence. Reference: Whisper large-v3 (`reference.py`), hand-corrected. 123 words only: a sanity check.
- Offline (`offline_check.sh`): transcribes with the client's network denied; recognition runs in Apple's local service, which held no sockets.
- TTS (`tts_apple.swift`, `tts_bench.py`): 2 warm-ups, 10 timed runs. Quick line (`llm_bench.py`): 8 turns twice, thinking off.

## Estimated laptop tier (excludes relay and device transport)

| | p50 | p90 |
|---|---|---|
| First sound, pre-rendered cue | ~330 ms | ~350 ms |
| Reply line, 1.7B MLX + Pocket | ~500 ms | ~740 ms |
| Reply line, 1.7B MLX + Kokoro MLX | ~590 ms | ~850 ms |
| Reply line, Ollama 1.7B + Kokoro MLX | ~670 ms | ~940 ms |

Sum of 300 ms end-of-turn silence, STT finalize, first sentence and first audio (the p90 column adds p90s, so it is pessimistic). GPU box: 350 to 650 ms and 700 to 1000 ms, so parity on this Mac. The 300 ms is assumed: Apple has no pause predictor like Kyutai's.

## Requirements

- Apple Silicon, macOS 26 or later (SpeechAnalyzer). About 3 GB RAM with a 1.7B model: 8 GB works, 16 GB is comfortable. Cap Ollama's context: its default reserved 24 GB.
- Only the M5 Pro was measured; base M1/M2 will be slower, not measured.
- The 1.7B model invents facts; keep it to cues, small talk and holding lines.
- Linux/Windows: no Apple STT, voices or MLX. Pocket, Piper, Kokoro ONNX and Ollama run on CPU. They need an open streaming STT, not measured and the likely bottleneck.

## Recommendation

Build for macOS 26 first: SpeechAnalyzer, Pocket TTS (Kokoro MLX as the quality option), Qwen3-1.7B on MLX. Pilot an open streaming STT on a CPU-only Linux laptop before promising other platforms.
