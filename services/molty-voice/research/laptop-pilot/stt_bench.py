"""Item 1: streaming on-device STT latency and accuracy on the recorded turns.
   python3 stt_bench.py [runs]   (builds bin/stt_stream from stt_stream.swift if needed; stdlib only)
Writes stt_results.jsonl and prints p50/p90 of text_ms / final_ms per engine and tail, plus word error rate."""
import json, re, subprocess, sys
from pathlib import Path

HERE = Path(__file__).parent
WAVS = sorted(Path("/Users/apresmoi/Documents/molty.uno/research/voice-front-live/wav2").glob("*.wav"))
REF = json.loads((HERE / "reference.json").read_text())
RUNS = sys.argv[1] if len(sys.argv) > 1 else "3"
EXE = HERE / "bin/stt_stream"
def words(s):
    s = s.lower().replace("ok ", "okay ")
    return re.sub(r"[^a-z0-9' ]", " ", s).split()

def edits(a, b):
    d = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        p, d[0] = d[0], i
        for j, y in enumerate(b, 1):
            p, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, p + (x != y))
    return d[-1]

def pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, round(q * (len(xs) - 1)))]

if __name__ == "__main__":
    if not EXE.exists() or EXE.stat().st_mtime < (HERE / "stt_stream.swift").stat().st_mtime:
        EXE.parent.mkdir(exist_ok=True)
        subprocess.run(["swiftc", "-O", "-swift-version", "5", str(HERE / "stt_stream.swift"), "-o", str(EXE),
                        "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", str(HERE / "Info.plist")], check=True)
    rows = []
    for engine in ("analyzer", "dictation", "sf"):
        for tail in ("0", "300"):
            out = subprocess.run([str(EXE), engine, tail, RUNS, *map(str, WAVS)], capture_output=True, text=True)
            got = [json.loads(l) for l in out.stdout.splitlines() if l.startswith("{")]
            ok = [r for r in got if r["final_ms"] >= 0 and r["text"]]
            if not ok:
                err = [l for l in out.stderr.splitlines() if "error" in l][:1]
                print(f"{engine:9} tail {tail:>3}: no results  {err}")
                continue
            rows += ok
            ref_w = hyp_e = 0
            for r in ok:
                name = Path(r["file"]).name
                if name == "t3.wav":
                    continue
                ref, hyp = words(REF[name]), words(r["text"])
                ref_w, hyp_e = ref_w + len(ref), hyp_e + edits(ref, hyp)
            tm = [r["text_ms"] for r in ok if r["text_ms"] is not None]
            fm = [r["final_ms"] for r in ok]
            fin = [r["final_ms"] - int(tail) for r in ok]  # from the finalize call (end of the silence tail)
            print(f"{engine:9} tail {tail:>3}: n={len(ok):2}  text ready p50 {pct(tm, .5):5.0f} p90 {pct(tm, .9):5.0f} ms   "
                  f"final p50 {pct(fm, .5):5.0f} p90 {pct(fm, .9):5.0f} ms (finalize->final p50 {pct(fin, .5):3.0f} p90 {pct(fin, .9):3.0f})   n_files_ok={len(ok)}/{len(got)}   WER {100 * hyp_e / ref_w:4.1f}% ({hyp_e}/{ref_w})")
    with open(HERE / "stt_results.jsonl", "w") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")
    for name in sorted({Path(r["file"]).name for r in rows}):
        seen = {(r["engine"], r["text"]) for r in rows if Path(r["file"]).name == name and r["tail_ms"] == 0}
        print(name, "|", REF[name], "|", " / ".join(f"{e}: {t}" for e, t in sorted(seen)))
