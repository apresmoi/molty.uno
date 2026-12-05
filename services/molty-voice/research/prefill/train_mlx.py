"""The same QLoRA pilot as train.py, on Apple silicon with MLX (used for the pilot when Colab's Google sign-in had
expired: README "Results"). The base is quantised to 4 bits (mlx_lm convert -q), LoRA on top: QLoRA.

    python train_mlx.py --base q17-4bit --hf Qwen/Qwen3-1.7B --tag qwen3-1.7b --push-repo apresmoi/molty-prefill-pilot \
        --data <dir with train.jsonl, heldout.jsonl, system.txt> --out runs/

Run it from a venv with mlx-lm and huggingface_hub (not the box's uv env). Same choices as train.py: a data ladder of
fresh adapters on 25/50/100% of the training conversations, val = 10% of the training conversations (never the
held-out set), rank 16 on every linear layer of every block, lr 2e-4 cosine, batch 8, 3 epochs, loss on the answer
only, the chat template with enable_thinking=False. Each rung's adapter (with its checkpoints) goes to the private HF
repo. Writes <out>/pred-<tag>-f<frac>.jsonl and results-<tag>.json.
"""

from __future__ import annotations

import argparse
import json
import math
import random
import re
import subprocess
import sys
import time
from pathlib import Path

p = argparse.ArgumentParser()
p.add_argument("--base", required=True, help="the 4-bit MLX base (mlx_lm convert -q)")
p.add_argument("--hf", default="Qwen/Qwen3-1.7B")
p.add_argument("--tag", default="qwen3-1.7b")
p.add_argument("--data", required=True)
p.add_argument("--out", required=True)
p.add_argument("--push-repo", default="")
p.add_argument("--fractions", default="0.25,0.5,1.0")
p.add_argument("--epochs", type=float, default=3)
p.add_argument("--lr", type=float, default=2e-4)
p.add_argument("--rank", type=int, default=16)
p.add_argument("--bs", type=int, default=8)
p.add_argument("--max-len", type=int, default=2304)
a = p.parse_args()

DATA, OUT = Path(a.data), Path(a.out)
OUT.mkdir(parents=True, exist_ok=True)
SYSTEM = (DATA / "system.txt").read_text()
train_all = [json.loads(x) for x in open(DATA / "train.jsonl")]
held = [json.loads(x) for x in open(DATA / "heldout.jsonl")]
convs = sorted({r["conv"] for r in train_all})
random.Random(5).shuffle(convs)
val_convs = set(convs[:max(1, round(0.1 * len(convs)))])
train = [r for r in train_all if r["conv"] not in val_convs]
val = [r for r in train_all if r["conv"] in val_convs]
tr_convs = [c for c in convs if c not in val_convs]
assert not ({r["conv"] for r in held} & {r["conv"] for r in train_all}), "held-out conversation in train"
print(f"train {len(train)} ({len(tr_convs)} conversations), val {len(val)}, held-out {len(held)}", flush=True)


def msgs(r: dict) -> dict:
    return {"messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": r["prompt"]},
                         {"role": "assistant", "content": r["target"]}]}


def push(folder: Path, sub: str, msg: str) -> None:
    if not a.push_repo:
        return
    try:
        from huggingface_hub import HfApi
        api = HfApi()
        api.create_repo(a.push_repo, private=True, exist_ok=True)
        assert api.repo_info(a.push_repo).private, "the model repo must be private"
        api.upload_folder(folder_path=str(folder), repo_id=a.push_repo, path_in_repo=sub, commit_message=msg)
        print("PUSHED", sub, flush=True)
    except Exception as e:  # noqa: BLE001
        print("PUSH_FAILED", sub, type(e).__name__, str(e)[:200], flush=True)


def parse_log(text: str) -> tuple[list[dict], list[str]]:
    """The val curve from mlx_lm's log, either style: "Iter 10: Val loss 0.8" or the table ("  10  val 0.843",
    "  10  0.392 ▼"), colours stripped."""
    t = re.sub(r"\x1b\[[0-9;]*m", "", text)
    val, tr = {}, {}
    for rx, d in ((r"Iter (\d+): Val loss ([\d.]+)", val), (r"^\s*(\d+)\s+val\s+([\d.]+)", val),
                  (r"Iter (\d+): Train loss ([\d.]+)", tr), (r"^\s*(\d+)\s+([\d.]+)\s+[\u25bc\u25b2=]", tr)):
        d.update({int(m.group(1)): float(m.group(2)) for m in re.finditer(rx, t, re.M)})
    return [{"step": s, "val_loss": v, "train_loss": tr.get(s)} for s, v in sorted(val.items())], re.findall(r"Peak mem ([\d.]+) GB", t)


def predict(adapter: Path, path: Path) -> float:
    from mlx_lm import generate, load
    from mlx_lm.sample_utils import make_sampler
    model, tok = load(a.base, adapter_path=str(adapter))
    t0 = time.time()
    with open(path, "w") as f:
        for r in held:
            prompt = tok.apply_chat_template([{"role": "system", "content": SYSTEM}, {"role": "user", "content": r["prompt"]}],
                                             tokenize=False, add_generation_prompt=True, enable_thinking=False)
            out = generate(model, tok, prompt, max_tokens=64, sampler=make_sampler(temp=0.0), verbose=False)
            f.write(json.dumps({"id": r["id"], "mode": r["mode"], "out": out.split("<|im_end|>")[0].strip()}) + "\n")
    return time.time() - t0


results = {"model": a.hf, "base": a.base, "tag": a.tag, "args": vars(a), "rungs": [], "train_n": len(train), "val_n": len(val),
           "held_n": len(held), "device": "Apple silicon, MLX"}
T0 = time.time()
for frac in [float(x) for x in a.fractions.split(",")]:
    keep = set(tr_convs[:max(1, round(frac * len(tr_convs)))])
    rows = [r for r in train if r["conv"] in keep]
    d = OUT / f"data-f{frac}"
    d.mkdir(exist_ok=True)
    (d / "train.jsonl").write_text("".join(json.dumps(msgs(r)) + "\n" for r in rows))
    (d / "valid.jsonl").write_text("".join(json.dumps(msgs(r)) + "\n" for r in val))
    iters = int(math.ceil(len(rows) / a.bs) * a.epochs)
    every = max(1, math.ceil(len(rows) / a.bs) // 4)
    ad = OUT / f"adapter-{a.tag}-f{frac}"
    cfg = OUT / f"lora-f{frac}.yaml"
    cfg.write_text(json.dumps({
        "model": a.base, "train": True, "data": str(d), "fine_tune_type": "lora", "mask_prompt": True, "num_layers": -1,
        "batch_size": a.bs, "iters": iters, "val_batches": -1, "learning_rate": a.lr, "steps_per_report": every,
        "steps_per_eval": every, "save_every": max(every * 4, 10), "adapter_path": str(ad), "max_seq_length": a.max_len,
        "grad_checkpoint": True, "seed": 0,
        "lr_schedule": {"name": "cosine_decay", "warmup": max(1, int(0.06 * iters)), "warmup_init": 0.0,
                        "arguments": [a.lr, iters, 0.0]},
        "lora_parameters": {"rank": a.rank, "scale": 2.0, "dropout": 0.05,
                            "keys": ["self_attn.q_proj", "self_attn.k_proj", "self_attn.v_proj", "self_attn.o_proj",
                                     "mlp.gate_proj", "mlp.up_proj", "mlp.down_proj"]}}))  # (JSON is YAML)
    print(f"RUNG f={frac}: {len(rows)} examples, {iters} iters", flush=True)
    t0 = time.time()
    log = subprocess.run([sys.executable, "-m", "mlx_lm", "lora", "-c", str(cfg)], capture_output=True, text=True)
    train_s = time.time() - t0
    (OUT / f"train-f{frac}.log").write_text(log.stdout + log.stderr)
    if log.returncode:
        print(log.stdout[-2000:], log.stderr[-3000:])
        sys.exit(1)
    curve, peak = parse_log(log.stdout)
    print("  curve", [(c["step"], c["val_loss"]) for c in curve], f"{train_s:.0f} s, peak {peak[-1] if peak else '?'} GB", flush=True)
    push(ad, f"{a.tag}/adapter-f{frac}", f"{a.tag} mlx adapter f{frac}")
    gen_s = predict(ad, OUT / f"pred-{a.tag}-f{frac}.jsonl")
    results["rungs"].append({"frac": frac, "examples": len(rows), "steps": iters, "train_s": round(train_s), "gen_s": round(gen_s),
                             "per_example_ms": round(1000 * gen_s / len(held)), "curve": curve,
                             "best_val": min((c["val_loss"] for c in curve), default=None), "peak_gb": peak[-1] if peak else None})
    (OUT / f"results-{a.tag}.json").write_text(json.dumps(results, indent=1))
    print(f"RUNG_DONE f={frac} train {train_s:.0f} s, predict {gen_s:.0f} s", flush=True)
results["wall_s"] = round(time.time() - T0)
(OUT / f"results-{a.tag}.json").write_text(json.dumps(results, indent=1))
print("=== TRAIN COMPLETE ===", flush=True)
