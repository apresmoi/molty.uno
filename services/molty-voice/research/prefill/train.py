#!/usr/bin/env python
"""The prefiller's QLoRA run on a Colab GPU through colab-harness (README "Train"), resumable:

    node colab.mjs --session prefill script research/prefill/train.py --supervise --resume-env RESUME=1 \
        --args "--model Qwen/Qwen3-1.7B --data-sub full --push-repo apresmoi/molty-prefill"

- data: the private HF dataset `--data-repo`, folder `--data-sub` (train.jsonl, heldout.jsonl, system.txt from build.py
  and hub.py; each row has `prompt` and `target`)
- a data ladder (colab-harness recipe): a FRESH adapter per fraction of the training conversations; val loss on 10% of
  the training conversations (never the held-out set) every quarter epoch; the best-val adapter is kept and predicts
  the held-out set (greedy)
- bf16 where the GPU has it, else fp16 with a grad scaler (T4)
- off the VM, in the private `--push-repo` under <tag>/: every `--ckpt-every` steps the adapter, optimizer, scaler and
  progress (checkpoint/); each finished rung's adapter, predictions and numbers (adapter-f<frac>/, pred-f<frac>.jsonl,
  rung-f<frac>.json). With RESUME=1 a finished rung is taken from the hub and an unfinished one restarts from its
  checkpoint, in the same batch order (batches seeded per epoch), so a reclaimed VM costs at most --ckpt-every steps.
Outputs in $HARNESS_JOB_DIR: pred-<tag>-f<frac>.jsonl, results-<tag>.json; ends with "=== TRAIN COMPLETE ===".
"""
import argparse
import json
import math
import os
import random
import subprocess
import sys
import time
from pathlib import Path

p = argparse.ArgumentParser()
p.add_argument("--model", default="Qwen/Qwen3-1.7B")
p.add_argument("--data-repo", default="apresmoi/molty-prefill-data")
p.add_argument("--data-sub", default="")
p.add_argument("--push-repo", default="")
p.add_argument("--fractions", default="0.25,0.5,1.0")
p.add_argument("--epochs", type=float, default=2)
p.add_argument("--lr", type=float, default=2e-4)
p.add_argument("--rank", type=int, default=16)
p.add_argument("--bs", type=int, default=8)
p.add_argument("--micro", type=int, default=2, help="examples per forward; bs/micro steps of accumulation")
p.add_argument("--max-len", type=int, default=2304)
p.add_argument("--ckpt-every", type=int, default=40)
p.add_argument("--val-max", type=int, default=0, help="at most this many val examples (whole conversations, in order)")
p.add_argument("--evals-per-epoch", type=int, default=4)
p.add_argument("--squash", action="store_true", help="squash the push repo's history after each checkpoint (storage)")
p.add_argument("--limit", type=int, default=0, help="smoke test: this many train and held-out rows only")
p.add_argument("--tag", default="")
a = p.parse_args()
TAG = a.tag or a.model.split("/")[-1].lower()
RESUME = os.environ.get("RESUME") == "1"

subprocess.run([sys.executable, "-m", "pip", "install", "-q", "peft", "bitsandbytes", "accelerate"], check=True)
subprocess.run([sys.executable, "-m", "pip", "uninstall", "-q", "-y", "torchao"], check=False)

import torch  # noqa: E402
from huggingface_hub import HfApi, hf_hub_download, snapshot_download  # noqa: E402
from peft import LoraConfig, PeftModel, get_peft_model, prepare_model_for_kbit_training, set_peft_model_state_dict  # noqa: E402
from peft import get_peft_model_state_dict  # noqa: E402
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig  # noqa: E402

OUT = Path(os.environ.get("HARNESS_JOB_DIR", ".")).resolve()
TOKEN = os.environ.get("HF_TOKEN")
api = HfApi(token=TOKEN) if TOKEN else None
T0 = time.time()
BF16 = torch.cuda.get_device_capability()[0] >= 8  # (a T4 reports bf16 "supported" but emulates it: fp16 there)
DT = torch.bfloat16 if BF16 else torch.float16
print(f"model={a.model} gpu={torch.cuda.get_device_name(0)} dtype={DT} resume={RESUME} out={OUT}", flush=True)

data = Path(snapshot_download(a.data_repo, repo_type="dataset", token=TOKEN, allow_patterns=[f"{a.data_sub}/*" if a.data_sub else "*"]))
data = data / a.data_sub if a.data_sub else data
SYSTEM = (data / "system.txt").read_text()
train_all = [json.loads(x) for x in open(data / "train.jsonl")]
held = [json.loads(x) for x in open(data / "heldout.jsonl")]
if a.limit:
    train_all, held = train_all[:a.limit], held[:max(8, a.limit // 4)]
convs = sorted({r["conv"] for r in train_all})
random.Random(5).shuffle(convs)
val_convs = set(convs[:max(1, round(0.1 * len(convs)))])
train = [r for r in train_all if r["conv"] not in val_convs]
val = [r for r in train_all if r["conv"] in val_convs]
tr_convs = [c for c in convs if c not in val_convs]
if a.val_max and len(val) > a.val_max:  # (a smaller val set: each eval costs a forward pass over all of it)
    keep_v, n = set(), 0
    for c in sorted(val_convs):
        k = sum(r["conv"] == c for r in val)
        if n + k > a.val_max and keep_v:
            break
        keep_v.add(c)
        n += k
    val = [r for r in val if r["conv"] in keep_v]
assert not ({r["conv"] for r in held} & {r["conv"] for r in train_all}), "held-out conversation in train"
print(f"train {len(train)} ({len(tr_convs)} conversations), val {len(val)}, held-out {len(held)}", flush=True)

tok = AutoTokenizer.from_pretrained(a.model)
tok.padding_side = "left"
if tok.pad_token is None:
    tok.pad_token = tok.eos_token


def head(prompt: str) -> str:
    return tok.apply_chat_template([{"role": "system", "content": SYSTEM}, {"role": "user", "content": prompt}],
                                   tokenize=False, add_generation_prompt=True, enable_thinking=False)


print("TEMPLATE_TAIL", repr(head("X")[-60:]), flush=True)
_enc: dict = {}


def encode(r: dict) -> tuple[list[int], list[int]]:
    if r["id"] not in _enc:
        h = tok(head(r["prompt"]), add_special_tokens=False)["input_ids"]
        t = tok(r["target"] + "<|im_end|>\n", add_special_tokens=False)["input_ids"]
        _enc[r["id"]] = ((h + t)[-a.max_len:], ([-100] * len(h) + t)[-a.max_len:])
    return _enc[r["id"]]


lens = sorted(len(encode(r)[0]) for r in train_all + held)
print(f"tokens per example: median {lens[len(lens) // 2]}, max {lens[-1]}, total train {sum(len(encode(r)[0]) for r in train)}", flush=True)


def plan(rows: list[dict], epoch: int) -> list[list[dict]]:
    """An epoch's batches: by length (little padding), the batch order shuffled with the epoch's seed (reproducible)."""
    rows = sorted(rows, key=lambda r: (len(encode(r)[0]), r["id"]))
    bs = [rows[i:i + a.bs] for i in range(0, len(rows), a.bs)]
    random.Random(100 + epoch).shuffle(bs)
    return bs


def tensors(rows: list[dict]):
    enc = [encode(r) for r in rows]
    n = max(len(x) for x, _ in enc)
    ids = torch.full((len(enc), n), tok.pad_token_id)
    lab = torch.full((len(enc), n), -100)
    att = torch.zeros((len(enc), n), dtype=torch.long)
    for j, (x, y) in enumerate(enc):  # (right padding for training)
        ids[j, :len(x)], lab[j, :len(y)], att[j, :len(x)] = torch.tensor(x), torch.tensor(y), 1
    return ids.cuda(), lab.cuda(), att.cuda()


def base():
    q = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=DT, bnb_4bit_use_double_quant=True)
    return AutoModelForCausalLM.from_pretrained(a.model, quantization_config=q, torch_dtype=DT, device_map={"": 0})


@torch.no_grad()
def val_loss(model) -> float:
    model.eval()
    tot, n = 0.0, 0
    for b in plan(val, 0):
        for i in range(0, len(b), a.micro):
            ids, lab, att = tensors(b[i:i + a.micro])
            with torch.autocast("cuda", dtype=DT):
                out = model(input_ids=ids, attention_mask=att, labels=lab)
            k = int((lab[:, 1:] != -100).sum())
            tot, n = tot + float(out.loss) * k, n + k
    model.train()
    return tot / max(n, 1)


@torch.no_grad()
def predict(model, path: Path) -> float:
    model.eval()
    t0 = time.time()
    rows = sorted(held, key=lambda r: len(encode(r)[0]))
    with open(path, "w") as f:
        for i in range(0, len(rows), 16):
            chunk = rows[i:i + 16]
            enc = tok([head(r["prompt"]) for r in chunk], return_tensors="pt", padding=True, add_special_tokens=False).to("cuda")
            with torch.autocast("cuda", dtype=DT):
                gen = model.generate(**enc, max_new_tokens=64, do_sample=False, pad_token_id=tok.pad_token_id,
                                     eos_token_id=tok.convert_tokens_to_ids("<|im_end|>"))
            for r, g in zip(chunk, gen[:, enc["input_ids"].shape[1]:]):
                f.write(json.dumps({"id": r["id"], "mode": r["mode"], "out": tok.decode(g, skip_special_tokens=True).strip()}) + "\n")
    model.train()
    return time.time() - t0


def push(folder: Path | None, sub: str, msg: str, file: Path | None = None) -> None:
    if not (api and a.push_repo):
        return
    for attempt in range(3):
        try:
            api.create_repo(a.push_repo, private=True, exist_ok=True)
            if file:
                api.upload_file(path_or_fileobj=str(file), path_in_repo=sub, repo_id=a.push_repo, commit_message=msg)
            else:
                api.upload_folder(folder_path=str(folder), repo_id=a.push_repo, path_in_repo=sub, commit_message=msg)
            print("PUSHED", sub, flush=True)
            return
        except Exception as e:  # noqa: BLE001 - a failed push must not kill the run
            print("PUSH_FAILED", sub, type(e).__name__, str(e)[:160], flush=True)
            time.sleep(10)


def hub_files() -> set[str]:
    try:
        return set(api.list_repo_files(a.push_repo)) if (api and a.push_repo) else set()
    except Exception:  # noqa: BLE001 - no repo yet
        return set()


def fetch(path: str) -> Path:
    return Path(hf_hub_download(a.push_repo, path, token=TOKEN))


results = {"model": a.model, "tag": TAG, "args": vars(a), "dtype": str(DT), "gpu": torch.cuda.get_device_name(0), "rungs": [],
           "train_n": len(train), "val_n": len(val), "held_n": len(held), "resumed": []}
fracs = [float(x) for x in a.fractions.split(",")]
have = hub_files() if RESUME else set()
for frac in fracs:
    rj = f"{TAG}/rung-f{frac}.json"
    if rj in have:  # finished on an earlier VM: its numbers and predictions from the hub
        results["rungs"].append(json.loads(fetch(rj).read_text()))
        (OUT / f"pred-{TAG}-f{frac}.jsonl").write_text(fetch(f"{TAG}/pred-f{frac}.jsonl").read_text())
        results["resumed"].append(f"rung f{frac} from the hub")
        print(f"RUNG f={frac}: done on an earlier VM, taken from the hub", flush=True)
        continue
    keep = set(tr_convs[:max(1, round(frac * len(tr_convs)))])
    rows = [r for r in train if r["conv"] in keep]
    steps_ep = math.ceil(len(rows) / a.bs)
    total = max(1, int(steps_ep * a.epochs))
    every = max(1, steps_ep // a.evals_per_epoch)
    torch.manual_seed(0)
    model = prepare_model_for_kbit_training(base(), use_gradient_checkpointing=True)
    model = get_peft_model(model, LoraConfig(r=a.rank, lora_alpha=2 * a.rank, lora_dropout=0.05, task_type="CAUSAL_LM",
                                             target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"]))
    params = [q for q in model.parameters() if q.requires_grad]
    opt = torch.optim.AdamW(params, lr=a.lr, weight_decay=0.0)
    warm = max(1, int(0.06 * total))
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda s: min(1.0, (s + 1) / warm) * 0.5 * (1 + math.cos(math.pi * min(1.0, s / total))))
    scaler = torch.amp.GradScaler("cuda", enabled=not BF16)
    step, curve, best = 0, [], (float("inf"), 0, None)
    ck = f"{TAG}/checkpoint/progress.json"
    if RESUME and ck in have and json.loads(fetch(ck).read_text()).get("frac") == frac:
        prog = json.loads(fetch(ck).read_text())
        sd = __import__("safetensors.torch", fromlist=["load_file"]).load_file(str(fetch(f"{TAG}/checkpoint/adapter_model.safetensors")))
        set_peft_model_state_dict(model, sd)
        st = torch.load(fetch(f"{TAG}/checkpoint/state.pt"), map_location="cuda", weights_only=False)
        opt.load_state_dict(st["opt"])
        sched.load_state_dict(st["sched"])
        scaler.load_state_dict(st["scaler"])
        step, curve = prog["step"], prog["curve"]
        if st.get("best") is not None:
            best = (prog["best_val"], prog["best_step"], st["best"])
        results["resumed"].append(f"rung f{frac} from step {step}")
        print(f"RESUMED f={frac} at step {step}", flush=True)
    if not curve:
        curve = [{"step": 0, "val_loss": val_loss(model)}]
    print(f"RUNG f={frac}: {len(rows)} examples, {total} steps, val_loss@0 {curve[0]['val_loss']:.4f}", flush=True)
    model.train()
    t0, t_step = time.time(), time.time()
    while step < total:
        ep, i0 = divmod(step, steps_ep)
        for b in plan(rows, ep)[i0:]:
            if step >= total:
                break
            tl = 0.0
            for i in range(0, len(b), a.micro):
                ids, lab, att = tensors(b[i:i + a.micro])
                with torch.autocast("cuda", dtype=DT):
                    loss = model(input_ids=ids, attention_mask=att, labels=lab).loss * len(b[i:i + a.micro]) / len(b)
                scaler.scale(loss).backward()
                tl += float(loss.detach())
            scaler.unscale_(opt)
            torch.nn.utils.clip_grad_norm_(params, 1.0)
            scaler.step(opt)
            scaler.update()
            sched.step()
            opt.zero_grad(set_to_none=True)
            step += 1
            if step % every == 0 or step == total:
                v = val_loss(model)
                curve.append({"step": step, "train_loss": tl, "val_loss": v})
                if v < best[0]:
                    best = (v, step, {k: x.detach().cpu().clone() for k, x in get_peft_model_state_dict(model).items()})
                print(f"  step {step}/{total} train {tl:.4f} val {v:.4f} ({time.time() - t0:.0f} s, {(time.time() - t_step) / every:.1f} s/step)", flush=True)
                t_step = time.time()
            if a.ckpt_every and step % a.ckpt_every == 0 and step < total:
                d = OUT / f"ckpt-{TAG}"
                model.save_pretrained(d)
                torch.save({"opt": opt.state_dict(), "sched": sched.state_dict(), "scaler": scaler.state_dict(), "best": best[2]}, d / "state.pt")
                (d / "progress.json").write_text(json.dumps({"frac": frac, "step": step, "total": total, "curve": curve,
                                                             "best_val": best[0], "best_step": best[1]}))
                push(d, f"{TAG}/checkpoint", f"{TAG} f{frac} step {step}")
                if a.squash and api:  # (each push keeps the old state.pt in history: the 4B run filled the account's
                    try:              #  private storage at 8.6 GB and pushes failed with BadRequest until squashed)
                        api.super_squash_history(a.push_repo, commit_message=f"{TAG} f{frac} step {step} (squashed)")
                    except Exception as e:  # noqa: BLE001
                        print("SQUASH_FAILED", type(e).__name__, str(e)[:120], flush=True)
                if os.environ.get("DIE_AT_STEP") == str(step):  # (the resume test: a VM lost right after a checkpoint)
                    print("DYING ON PURPOSE at step", step, flush=True)
                    sys.exit(3)
    train_s = time.time() - t0
    if best[2] is not None:
        set_peft_model_state_dict(model, best[2])  # the best-val step's adapter (recipe: keep that checkpoint)
    ad = OUT / f"adapter-{TAG}-f{frac}"
    model.save_pretrained(ad)
    tok.save_pretrained(ad)
    pred = OUT / f"pred-{TAG}-f{frac}.jsonl"
    gen_s = predict(model, pred)
    rung = {"frac": frac, "examples": len(rows), "steps": total, "train_s": round(train_s), "gen_s": round(gen_s), "curve": curve,
            "best_val": best[0], "best_step": best[1]}
    results["rungs"].append(rung)
    (OUT / f"rung-f{frac}.json").write_text(json.dumps(rung))
    push(ad, f"{TAG}/adapter-f{frac}", f"{TAG} adapter f{frac} (best val step {best[1]})")
    push(None, f"{TAG}/pred-f{frac}.jsonl", f"{TAG} predictions f{frac}", pred)
    push(None, rj, f"{TAG} rung f{frac} done", OUT / f"rung-f{frac}.json")
    (OUT / f"results-{TAG}.json").write_text(json.dumps(results, indent=1))
    print(f"RUNG_DONE f={frac} train {train_s:.0f} s, predict {gen_s:.0f} s for {len(held)}, best val {best[0]:.4f} at step {best[1]}", flush=True)
    del model, opt, best
    torch.cuda.empty_cache()

results["wall_s"] = round(time.time() - T0)
(OUT / f"results-{TAG}.json").write_text(json.dumps(results, indent=1))
push(None, f"{TAG}/results.json", f"{TAG} results", OUT / f"results-{TAG}.json")
for d in OUT.glob("ckpt-*"):
    subprocess.run(["rm", "-rf", str(d)])
print("SUMMARY", json.dumps({k: results[k] for k in ("model", "train_n", "held_n", "wall_s", "resumed")}), flush=True)
print("=== TRAIN COMPLETE ===", flush=True)
