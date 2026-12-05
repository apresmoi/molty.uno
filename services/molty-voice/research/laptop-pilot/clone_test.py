"""Pocket TTS voice cloning on the Mac CPU: a short reference clip in, the Molty line out."""
import sys, time, numpy as np, soundfile as sf
from pocket_tts import TTSModel
LINE = "Hey! Your build passed. Want me to open the pull request?"
m = TTSModel.load_model()
for name in sys.argv[1:]:
    t = time.monotonic(); st = m.get_state_for_audio_prompt(f"samples/clone/ref-{name}.wav"); tp = time.monotonic() - t
    t = time.monotonic(); first = None; out = []
    for c in m.generate_audio_stream(st, LINE):
        if first is None: first = time.monotonic() - t
        out.append(c.numpy())
    a = np.concatenate(out); sf.write(f"samples/clone/{name}-molty.wav", a, m.sample_rate)
    print(f"{name}: voice prompt {tp*1000:.0f} ms, first audio {first*1000:.0f} ms, line {len(a)/m.sample_rate:.1f}s in {(time.monotonic()-t)*1000:.0f} ms")
