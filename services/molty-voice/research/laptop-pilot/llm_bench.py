"""Item 3: a small local model for the quick first line. Time to first token and to the end of the first sentence.
   .venv/bin/python llm_bench.py ollama qwen3:1.7b        (Ollama must be running; thinking off)
   .venv/bin/python llm_bench.py mlx Qwen/Qwen3-1.7B      (MLX, from the Hugging Face cache)
Each of the 8 recorded turns (reference.json) is asked twice, after one warm-up; one-sentence replies."""
import json, re, statistics, sys, time, urllib.request
from pathlib import Path

HERE = Path(__file__).parent
SYSTEM = ("You are Molty, a small creature on the user's desk that speaks for their AI agent. "
          "Answer the user's spoken words with one short, warm spoken sentence. No lists, no emoji.")
TURNS = [v for k, v in json.loads((HERE / "reference.json").read_text()).items() if k.endswith(".wav")]
SENT = re.compile(r"[.!?](\s|$)")


def ollama(model):
    def ask(text):
        body = json.dumps({"model": model, "stream": True, "think": False, "keep_alive": "30m",
                           "options": {"num_predict": 40, "temperature": 0.7},
                           "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": text}]}).encode()
        req = urllib.request.Request("http://127.0.0.1:11434/api/chat", body, {"Content-Type": "application/json"})
        with urllib.request.urlopen(req) as r:
            for line in r:
                d = json.loads(line)
                if d.get("message", {}).get("content"):
                    yield d["message"]["content"]
    return ask


def mlx(repo):
    from mlx_lm import load, stream_generate
    from mlx_lm.sample_utils import make_sampler
    model, tok = load(repo)
    def ask(text):
        prompt = tok.apply_chat_template([{"role": "system", "content": SYSTEM}, {"role": "user", "content": text}],
                                         add_generation_prompt=True, enable_thinking=False)
        for r in stream_generate(model, tok, prompt, max_tokens=40, sampler=make_sampler(temp=0.7)):
            yield r.text
    return ask


def once(ask, text):
    t0, first, sentence, out = time.perf_counter(), None, None, ""
    for piece in ask(text):
        if first is None and piece.strip():
            first = time.perf_counter() - t0
        out += piece
        if sentence is None and SENT.search(out):
            sentence = time.perf_counter() - t0
    end = time.perf_counter() - t0
    return first * 1000, (sentence or end) * 1000, out.strip()


def pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, round(q * (len(xs) - 1)))]


if __name__ == "__main__":
    kind, model = sys.argv[1], sys.argv[2]
    ask = {"ollama": ollama, "mlx": mlx}[kind](model)
    once(ask, "Hello there.")  # warm-up: load + compile
    firsts, sents = [], []
    for _ in range(2):
        for t in TURNS:
            f, s, out = once(ask, t)
            firsts.append(f); sents.append(s)
            print(json.dumps({"model": model, "turn": t, "first_token_ms": round(f), "first_sentence_ms": round(s), "reply": out}))
    print(f"SUMMARY {kind} {model}: first token p50 {pct(firsts, .5):.0f} p90 {pct(firsts, .9):.0f} ms, "
          f"first sentence p50 {pct(sents, .5):.0f} p90 {pct(sents, .9):.0f} ms (n={len(firsts)})")
