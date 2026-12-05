"""The haru engine's numbers from sim drives (tools/sim `molty-sim front --drive --engine haru`), on the GPU box:

    python research/haru_bench.py RUN_DIR [RUN_DIR ...]     # run dirs as the sim prints them ("logs: ...")

- first sound: the `sound` column of `molty-voice report` (ms from the person's last word to Molty's first sound)
- WER of every forced line, both sides through Whisper's English normaliser (numbers, casing, "okay"): Whisper large-v3-turbo (HF cache, offline) on the line's own audio from the drive's
  provider record (record/session-*.jsonl: each response's audio deltas and its forced text)
- the gate, the backchannels and Haru's per-frame step: the bridge log's last `haru: ...` summary line per run
Run it with Haru stopped (Whisper needs the GPU room).
"""

from __future__ import annotations

import base64
import json
import re
import statistics
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from molty_voice.report import report  # noqa: E402

ROW = re.compile(r"^\s*(\d+)\s{2}.{34}\s{2}\s*(-|\d+)\s+(-|\d+)\s+(-|\d+)\s+(-|\d+)\s")


def first_sounds(run: Path) -> tuple[list[int], bool]:
    text, ok = report(run / "record", run / "device-log.txt")
    return [int(m.group(5)) for line in text.splitlines() if (m := ROW.match(line)) and m.group(5) != "-"], ok


def lines(run: Path) -> list[tuple[str, np.ndarray]]:
    """Each forced line of the drive: (its text, its audio at 16 kHz)."""
    out = []
    for p in sorted((run / "record").glob("session-*.jsonl")):
        audio: dict[str, list[bytes]] = {}
        for raw in p.read_text().splitlines()[1:]:
            r = json.loads(raw)
            ev = r.get("ev") or {}
            if r.get("dir") != "in":
                continue
            if ev.get("type") == "response.output_audio.delta":
                audio.setdefault(ev["response_id"], []).append(base64.b64decode(ev["delta"]))
            elif ev.get("type") == "response.output_audio_transcript.done" and ev.get("response_id") in audio:
                x = np.frombuffer(b"".join(audio.pop(ev["response_id"])), "<i2").astype(np.float32) / 32768
                out.append((ev["transcript"], _to16k(x)))
    return out


def _to16k(x: np.ndarray) -> np.ndarray:
    from scipy.signal import resample_poly

    return resample_poly(x, 2, 3).astype(np.float32)


_SAME = {"yup": "yep", "yeah": "yep", "ok": "okay"}
_HUM = re.compile(r"[hm]+(?:-?h?m+)*|uh-?huh|aha")


def _norm(t: str) -> list[str]:
    """Words, with the spellings of one sound made one: a hum ("mm-hm", "mmhmm", "hmm"), "yup" for "yep"."""
    out = []
    for x in re.sub(r"[^a-z0-9' -]+", " ", t.lower().replace("\u2019", "'")).split():
        out += ["hmm"] if _HUM.fullmatch(x) else [_SAME.get(w, w) for w in x.split("-") if w]
    return out


def wer(ref: str, hyp: str) -> float:
    r, h = _norm(ref), _norm(hyp)
    d = list(range(len(h) + 1))
    for i, rw in enumerate(r, 1):
        prev, d[0] = d[0], i
        for j, hw in enumerate(h, 1):
            prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (rw != hw))
    return d[len(h)] / max(1, len(r))


def main(runs: list[str]) -> None:
    import torch
    from transformers import pipeline

    asr = pipeline("automatic-speech-recognition", model="openai/whisper-large-v3-turbo", torch_dtype=torch.float16, device="cuda")
    sounds, wers, oks = [], [], []
    for run in map(Path, runs):
        fs, ok = first_sounds(run)
        sounds += fs
        oks.append(ok)
        for text, x in lines(run):
            if len(text.split()) < 2:
                continue  # the one-word fillers and clips: Whisper drops or doubles a lone word
            hyp = asr({"raw": x, "sampling_rate": 16000}, generate_kwargs={"language": "en", "task": "transcribe"})["text"]
            wers.append(wer(asr.tokenizer.normalize(text), asr.tokenizer.normalize(hyp)))  # Whisper's English normaliser: "ten" is "10"
            print(f"  WER {wers[-1]:.2f}  {text!r} -> {hyp.strip()!r}")
        log = (run / "molty-voice.log").read_text(errors="replace")
        summary = [x for x in log.splitlines() if " haru: " in x and "decisions" in x]
        print(f"{run.name}: report {'PASS' if ok else 'FAIL'}, first sound {fs}; {summary[-1].split(' haru: ')[-1] if summary else ''}")
    s = sorted(sounds)
    p = lambda q: s[min(len(s) - 1, int(q * len(s)))] if s else None  # noqa: E731
    print(json.dumps({"turns": len(s), "first_sound_p50_ms": statistics.median(s) if s else None, "first_sound_p90_ms": p(0.9),
                      "lines": len(wers), "wer_median": round(statistics.median(wers), 3) if wers else None,
                      "wer_mean": round(sum(wers) / len(wers), 3) if wers else None, "wer_over_0.3": sum(1 for w in wers if w > 0.3),
                      "reports_passed": f"{sum(oks)}/{len(oks)}"}))


if __name__ == "__main__":
    main(sys.argv[1:])
