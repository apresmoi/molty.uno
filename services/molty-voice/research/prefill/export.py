"""A trained adapter to an Ollama model: merged into its full-precision base (CPU), GGUF f16 by llama.cpp's converter,
Q4_K_M by llama-quantize (the size of Ollama's own qwen3 builds), and its Modelfile (hub.py modelfile).

    python export.py --base Qwen/Qwen3-1.7B --repo apresmoi/molty-prefill --adapter qwen3-1.7b/adapter-f1.0 \
        --llama-cpp <llama.cpp checkout, llama-quantize built> --out <dir> --name molty-prefill-qwen3-1.7b

Run it in a venv with torch, transformers, peft, huggingface_hub and llama.cpp's convert requirements (not the box's
uv env). Writes <out>/<name>-q4_K_M.gguf and <out>/<name>.Modelfile (FROM ./<name>-q4_K_M.gguf).
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import fmt  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("--base", required=True)
ap.add_argument("--repo", required=True)
ap.add_argument("--adapter", required=True, help="the adapter folder inside --repo")
ap.add_argument("--llama-cpp", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("--name", required=True)
ap.add_argument("--no-think", action="store_true", help="an instruct-only base (Qwen3-4B-Instruct-2507): no empty think block in the template")
a = ap.parse_args()

import torch  # noqa: E402
from huggingface_hub import snapshot_download  # noqa: E402
from peft import PeftModel  # noqa: E402
from transformers import AutoModelForCausalLM, AutoTokenizer  # noqa: E402

out = Path(a.out)
out.mkdir(parents=True, exist_ok=True)
ad = Path(snapshot_download(a.repo, allow_patterns=[f"{a.adapter}/*"])) / a.adapter
merged = out / f"{a.name}-merged"
model = AutoModelForCausalLM.from_pretrained(a.base, torch_dtype=torch.bfloat16)
model = PeftModel.from_pretrained(model, str(ad)).merge_and_unload()
model.save_pretrained(merged, safe_serialization=True)
AutoTokenizer.from_pretrained(a.base).save_pretrained(merged)
del model
lc = Path(a.llama_cpp)
f16 = out / f"{a.name}-f16.gguf"
q4 = out / f"{a.name}-q4_K_M.gguf"
subprocess.run([sys.executable, str(lc / "convert_hf_to_gguf.py"), str(merged), "--outfile", str(f16), "--outtype", "f16"], check=True)
subprocess.run([str(lc / "build/bin/llama-quantize"), str(f16), str(q4), "Q4_K_M"], check=True, capture_output=True)
f16.unlink()
shutil.rmtree(merged)
text = (HERE / "Modelfile").read_text().replace("{SYSTEM}", fmt.SYSTEM)
if a.no_think:
    text = text.replace("<|im_start|>assistant\n<think>\n\n</think>\n\n\"\"\"", "<|im_start|>assistant\n\"\"\"")
    assert "<think>" not in text
text = "\n".join(f"FROM ./{q4.name}" if x.startswith("FROM ") else x for x in text.splitlines()) + "\n"
(out / f"{a.name}.Modelfile").write_text(text)
print(f"{q4} ({q4.stat().st_size / 1e9:.2f} GB), {out / f'{a.name}.Modelfile'}")
