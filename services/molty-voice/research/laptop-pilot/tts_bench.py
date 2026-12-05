"""Item 2b/2c: open TTS models, time to first audio for a 12-word line, warm.
   .venv/bin/python tts_bench.py <engine> [runs]     engines: kokoro-mlx kokoro-onnx pocket piper
One engine per process, so peak RSS is that engine's own. Prints one JSON line per run and a summary line;
saves the last run to samples/<engine>.wav. Models download on first use into models/ or the Hugging Face cache."""
import json, os, resource, sys, time
from pathlib import Path

import numpy as np
import soundfile as sf

LINE = "Okay, your calendar is clear today, so let me check the rest."  # 12 words
HERE = Path(__file__).parent
MODELS = HERE / "models"


def espeak_fix():
    """The pip espeak-ng build (espeakng-loader 0.2.x, macOS) ignores the data path it is given: it checks that
    <path>/espeak-ng-data exists, then reads <path>/phontab. A folder that satisfies both makes it work."""
    import espeakng_loader
    import misaki.espeak  # noqa: F401  (sets its own, ignored, data path at import)
    from phonemizer.backend.espeak.wrapper import EspeakWrapper
    data, farm = Path(espeakng_loader.get_data_path()), MODELS / "espeak-data"
    if not farm.exists():
        farm.mkdir(parents=True)
        for e in data.iterdir():
            (farm / e.name).symlink_to(e)
        (farm / "espeak-ng-data").symlink_to(data)
    EspeakWrapper.set_data_path(str(farm))
    return str(farm)


def kokoro_mlx():
    espeak_fix()
    from mlx_audio.tts.utils import load_model
    m = load_model("prince-canuma/Kokoro-82M")
    def gen():  # one sentence = one segment, so first audio = the whole line
        for r in m.generate(LINE, voice="af_heart", lang_code="a"):
            yield np.asarray(r.audio)
    return gen, 24000


def kokoro_onnx():
    farm = espeak_fix()
    from kokoro_onnx import EspeakConfig, Kokoro
    k = Kokoro(str(MODELS / "kokoro-v1.0.onnx"), str(MODELS / "voices-v1.0.bin"), espeak_config=EspeakConfig(data_path=farm))
    def gen():
        audio, _ = k.create(LINE, voice="af_heart", speed=1.0, lang="en-us")
        yield audio
    return gen, 24000


def pocket():
    from pocket_tts import TTSModel
    m = TTSModel.load_model()
    state = m.get_state_for_audio_prompt("alba")
    def gen():  # streams audio frames as they are decoded
        for chunk in m.generate_audio_stream(state, LINE):
            yield chunk.numpy()
    return gen, m.sample_rate


def piper():
    from piper import PiperVoice
    v = PiperVoice.load(str(MODELS / "en_US-lessac-medium.onnx"))
    def gen():
        for c in v.synthesize(LINE):
            yield c.audio_float_array
    return gen, v.config.sample_rate


ENGINES = {"kokoro-mlx": kokoro_mlx, "kokoro-onnx": kokoro_onnx, "pocket": pocket, "piper": piper}


def once(gen):
    t0, first, parts = time.perf_counter(), None, []
    c0 = time.process_time()
    for a in gen():
        if first is None:
            first = time.perf_counter() - t0
        parts.append(np.asarray(a, dtype=np.float32).reshape(-1))
    return first * 1000, (time.perf_counter() - t0) * 1000, time.process_time() - c0, np.concatenate(parts)


def pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, round(q * (len(xs) - 1)))]


if __name__ == "__main__":
    name, runs = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 10
    t = time.perf_counter()
    gen, sr = ENGINES[name]()
    load_s = time.perf_counter() - t
    for _ in range(2):
        once(gen)  # warm-up
    firsts, totals, cpus = [], [], []
    for _ in range(runs):
        f, tot, cpu, audio = once(gen)
        firsts.append(f); totals.append(tot); cpus.append(cpu)
        print(json.dumps({"engine": name, "first_ms": round(f, 1), "total_ms": round(tot, 1), "cpu_s": round(cpu, 3), "audio_s": round(len(audio) / sr, 2)}))
    (HERE / "samples").mkdir(exist_ok=True)
    sf.write(HERE / "samples" / f"{name}.wav", audio, sr)
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 2**20  # bytes on macOS
    audio_s = len(audio) / sr
    print(f"SUMMARY {name}: first audio p50 {pct(firsts, .5):.0f} p90 {pct(firsts, .9):.0f} ms, whole line p50 {pct(totals, .5):.0f} ms, "
          f"audio {audio_s:.2f} s, real-time factor {pct(totals, .5) / 1000 / audio_s:.3f}, CPU {np.median(cpus):.2f} s/line "
          f"({np.median(cpus) / (pct(totals, .5) / 1000):.1f} cores busy), peak RSS {rss:.0f} MB, load {load_s:.1f} s")
