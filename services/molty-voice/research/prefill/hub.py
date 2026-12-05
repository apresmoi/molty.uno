"""The dataset to its private HF repo (the trainer reads it there), and the Ollama Modelfile with fmt.SYSTEM filled in.

    uv run python research/prefill/hub.py data [--repo apresmoi/molty-prefill-data]
    uv run python research/prefill/hub.py modelfile [--gguf PATH] > Modelfile.local
"""

from __future__ import annotations

import argparse
import shutil
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import fmt  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=("data", "modelfile"))
    ap.add_argument("--repo", default="apresmoi/molty-prefill-data")
    ap.add_argument("--gguf", default="")
    ap.add_argument("--sub", default="", help="the folder in the dataset repo (the pilot is at its root, the full run in full/)")
    a = ap.parse_args()
    if a.cmd == "modelfile":
        text = (HERE / "Modelfile").read_text().replace("{SYSTEM}", fmt.SYSTEM)
        if a.gguf:
            text = "\n".join(f"FROM {a.gguf}" if x.startswith("FROM ") else x for x in text.splitlines()) + "\n"
        sys.stdout.write(text)
        return
    from huggingface_hub import HfApi
    api = HfApi()
    api.create_repo(a.repo, repo_type="dataset", private=True, exist_ok=True)
    assert api.repo_info(a.repo, repo_type="dataset").private, "the dataset repo must be private"
    with tempfile.TemporaryDirectory() as d:
        for f in ("train.jsonl", "heldout.jsonl", "stats.json", "remit.jsonl"):
            shutil.copy(HERE / "data" / f, d)
        (Path(d) / "system.txt").write_text(fmt.SYSTEM)
        api.upload_folder(folder_path=d, repo_id=a.repo, repo_type="dataset", path_in_repo=a.sub or ".",
                          commit_message=f"prefill dataset {a.sub or 'pilot'}")
    print(f"pushed to {a.repo}/{a.sub} (private)")


if __name__ == "__main__":
    main()
