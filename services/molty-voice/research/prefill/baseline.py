"""Baselines on the held-out set through Ollama (the GPU box's own models, read only: never loaded or unloaded here).

    uv run python research/prefill/baseline.py --model qwen3:1.7b --gpu 99 --prompt box   # today's prompts
    uv run python research/prefill/baseline.py --model qwen3:4b-instruct-2507-q4_K_M --gpu 0 --prompt box
    uv run python research/prefill/baseline.py --model qwen3:1.7b --gpu 99 --prompt new   # fmt.SYSTEM, untrained

`--prompt box` is today's pipeline, as the haru engine runs it: MODE turn = brief.CLASSIFY on classify_input
(decide_order), then for SELF / RULE / KNOW the talker (brief.talker + manners + last_turns, cache_order; the agent's
facts only when brief.asks_doings) and for AGENT the box's composed holding line (brief.holding_line on the checked
topic). MODE pause = haru.BC_PROMPT's first pick, said at every pause (today the moment is Haru's, not a text model's:
there is no "say nothing" from the text side). `--prompt new` is the prefiller's own format, one call.
`--gpu` must match the runner already loaded (the live box's qwen3:1.7b: 99), or Ollama reloads it.
Writes data/pred-<tag>.jsonl: {id, out, cls, topic, line, bc, ms}.
"""

from __future__ import annotations

import argparse
import os
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))
sys.path.insert(0, str(HERE))
from molty_voice import brief, manners  # noqa: E402
from molty_voice.haru import BC_PROMPT, DECIDE_TOKENS, TALK_TOKENS, Ollama, cache_order, decide_order  # noqa: E402

import fmt  # noqa: E402


def box_turn(llm: Ollama, r: dict, n: int) -> dict:
    bg, convo, heard = r["bg"], [tuple(x) for x in r["convo"]], r["heard"]
    text = brief.classify_input(bg["name"], bg["persona"], bg["facts"], bg["said"], convo, heard, bg["cards"], bg["known"])
    out, ms = llm.line(brief.CLASSIFY, decide_order(text), DECIDE_TOKENS)
    kind, topic = brief.decision(out, heard)
    if kind == "agent":
        return {"out": out, "cls": "AGENT", "topic": topic, "line": brief.holding_line(heard, n, topic or None), "ms": ms}
    system = (brief.talker(bg["name"], bg["persona"], bg["facts"] if brief.asks_doings(heard) else "", bg["said"], bg["body"],
                           bg["cards"], bg["known"]) + manners.instructions(bg["rules"]) + brief.last_turns(convo))
    line, ms2 = llm.line(cache_order(system), heard, TALK_TOKENS) if kind == "self" else ("", 0)
    return {"out": out, "cls": kind.upper(), "topic": "", "line": line, "ms": ms + ms2}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--gpu", type=int, default=0)
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--url", default=os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434"))
    ap.add_argument("--prompt", choices=("box", "new"), default="box")
    ap.add_argument("--data", default=str(HERE / "data/heldout.jsonl"))
    ap.add_argument("--tag", default="")
    ap.add_argument("--no-think", action="store_true", help="the model's template has no empty think block (Qwen3-4B-Instruct-2507)")
    ap.add_argument("--split", choices=("file", "val"), default="file",
                    help="val: the training run's val conversations (train.py's split of train.jsonl, never trained on)")
    ap.add_argument("--bc-threshold", type=float, default=-1.0,
                    help="MODE pause, --prompt new: a sound when P(first token is BC) >= this (-1: greedy text)")
    a = ap.parse_args()
    rows = [json.loads(x) for x in open(a.data)]
    if a.split == "val":  # (train.py: conversations sorted, Random(5) shuffle, the first 10%)
        import random
        convs = sorted({r["conv"] for r in rows})
        random.Random(5).shuffle(convs)
        val = set(convs[:max(1, round(0.1 * len(convs)))])
        rows = [r for r in rows if r["conv"] in val and r["mode"] == "pause"]
    llm = Ollama(a.url, a.model, a.threads, a.gpu)
    tag = a.tag or f"{a.model.split(':')[0]}-{a.model.split(':')[1].split('-')[0]}-{a.prompt}"
    out = HERE / f"data/pred-{tag}.jsonl"
    done = {json.loads(x)["id"] for x in open(out)} if out.exists() else set()
    with open(out, "a") as f:
        for i, r in enumerate(rows):
            if r["id"] in done:
                continue
            if a.prompt == "new":
                text, ms, p_bc = raw_chat(a, fmt.SYSTEM, r["prompt"], logprobs=r["mode"] == "pause")
                p = fmt.parse(r["mode"], text)
                if r["mode"] == "pause" and a.bc_threshold >= 0:
                    if p_bc >= a.bc_threshold and not p.get("bc"):  # the sound's word: the answer continued after "BC:"
                        more, ms2, _ = raw_chat(a, fmt.SYSTEM, r["prompt"], prefix="BC:")
                        p, ms = fmt.parse("pause", "BC:" + more), ms + ms2
                    elif p_bc < a.bc_threshold:
                        p = {"ok": True, "bc": ""}
                pred = {"out": text, "ms": ms, "p_bc": p_bc} | {k: p.get(k, "") for k in ("cls", "topic", "line", "bc")} | {"ok": p["ok"]}
            elif r["mode"] == "turn":
                pred = box_turn(llm, r, i)
            else:
                picked, ms = llm.line(BC_PROMPT, r["heard"], 10)
                first = (picked.split(",")[0] if picked else "").strip().lower().strip(".!\"'")
                pred = {"out": picked, "bc": first or "mm", "ms": ms}
            f.write(json.dumps({"id": r["id"], "mode": r["mode"]} | pred) + "\n")
            f.flush()
            print(f"{i:3d} {r['mode']:5} {pred.get('ms', 0):5d} ms  want {r['target'][:50]!r:52} got {pred.get('cls', '')} {pred.get('line') or pred.get('bc', '')!r}"[:200], flush=True)


def raw_chat(a, system: str, user: str, logprobs: bool = False, prefix: str = "") -> tuple[str, int, float]:
    """The model's whole answer; with `logprobs`, also P(its first token is "BC"); with `prefix`, the answer continued
    after that assistant text (Ollama continues a last assistant message)."""
    import math
    import time
    import urllib.request
    opts = {"num_gpu": a.gpu, "temperature": 0, "num_predict": 60, "num_thread": a.threads, "num_ctx": 4096}
    if prefix:  # raw: the trained template written out, then the prefix (no chat template can continue an answer)
        think = "" if a.no_think else "<think>\n\n</think>\n\n"
        body = {"model": a.model, "stream": False, "raw": True, "keep_alive": "30m", "options": opts | {"stop": ["<|im_end|>"]},
                "prompt": f"<|im_start|>system\n{system}<|im_end|>\n<|im_start|>user\n{user}<|im_end|>\n<|im_start|>assistant\n{think}{prefix}"}
        t0 = time.monotonic()
        req = urllib.request.Request(f"{a.url}/api/generate", json.dumps(body).encode(), {"content-type": "application/json"})
        with urllib.request.urlopen(req, timeout=120) as r:
            out = json.loads(r.read())
        return out.get("response") or "", round(1000 * (time.monotonic() - t0)), 0.0
    msgs = [{"role": "system", "content": system}, {"role": "user", "content": user}]
    body = {"model": a.model, "stream": False, "think": False, "keep_alive": "30m", "messages": msgs, "options": opts}
    if logprobs:
        body |= {"logprobs": True, "top_logprobs": 10}
    t0 = time.monotonic()
    req = urllib.request.Request(f"{a.url}/api/chat", json.dumps(body).encode(), {"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        out = json.loads(r.read())
    p_bc = 0.0
    if logprobs and out.get("logprobs"):
        p_bc = sum(math.exp(t["logprob"]) for t in out["logprobs"][0].get("top_logprobs") or [] if t["token"].strip().startswith("BC"))
    return (out.get("message") or {}).get("content") or "", round(1000 * (time.monotonic() - t0)), round(p_bc, 4)


if __name__ == "__main__":
    main()
