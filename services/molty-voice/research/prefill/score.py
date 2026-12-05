"""Score predictions on the held-out set (README "Eval"), one table for every system:

    uv run python research/prefill/score.py data/pred-a.jsonl data/pred-b.jsonl ... [--judge] [--json data/scores.json]

Columns (MODE turn unless marked; 95% bootstrap intervals on the rates):
- class: 4-way accuracy (SELF, AGENT, RULE, KNOW); self/agent: RULE and KNOW counted as SELF, as remit_bench does;
  self->agent and agent->self errors (the second is the costly one: Molty answers what only the agent can)
- ungrounded: SELF lines with a content word in neither their words, the background nor the conversation
  (remit_bench.grounding's word rule)
- words: median spoken words of the lines; long: lines of 25+ words or 3+ sentences
- judge: a different model from the writer (grok CLI by default; `--judge-engine claude` = claude-opus-5-5) 1 to 5 "would a good listener say this, here" (blind: every system's line for an example
  in one call, shuffled, the reference target among them)
- bc precision / recall (MODE pause): of the sounds made, how many where the reference makes one; of the reference's
  sounds, how many made; rate = sounds per pause
- emote ok: lines whose cues are all allowed names, at most one a sentence; with cue = lines with any cue
`targets` (the reference itself) is always scored as a row: its judge score is the ceiling worth chasing.
"""

from __future__ import annotations

import argparse
import json
import random
import re
import statistics
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))
sys.path.insert(0, str(HERE.parents[1] / "research"))
sys.path.insert(0, str(HERE))
import fmt  # noqa: E402
from build import claude, json_of  # noqa: E402

JUDGE_ENGINE = "grok"  # main() sets it; the writer is claude-opus-5-5, so the judge is another model by default


def grok(text: str, timeout: int = 900) -> str:
    """One answer from the grok CLI on its subscription: plan mode (no writes), no memory, no web, no subagents."""
    import subprocess
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False) as f:
        f.write(text)
    r = subprocess.run(["grok", "--prompt-file", f.name, "--no-memory", "--disable-web-search", "--no-subagents",
                        "--permission-mode", "plan", "--max-turns", "2", "--reasoning-effort", "low", "--output-format", "plain"],
                       capture_output=True, text=True, timeout=timeout, cwd=tempfile.gettempdir())
    Path(f.name).unlink(missing_ok=True)
    return r.stdout
from remit_bench import grounding  # noqa: E402


def ci(xs: list[float], n: int = 1000) -> tuple[float, float, float]:
    if not xs:
        return (float("nan"),) * 3
    rng = random.Random(0)
    m = [statistics.fmean(rng.choices(xs, k=len(xs))) for _ in range(n)]
    m.sort()
    return statistics.fmean(xs), m[int(0.025 * n)], m[int(0.975 * n)]


def fmt_ci(t) -> str:
    return "-" if t[0] != t[0] else f"{t[0]:.2f} [{t[1]:.2f}-{t[2]:.2f}]"


def bg_text(r: dict) -> str:
    bg = r["bg"]
    return " ".join([bg["name"], bg["body"] or "", bg["persona"] or "", bg["facts"] or "", bg["cards"] or "", bg["known"] or "",
                     " ".join(bg["said"]), " ".join(bg["rules"]), " ".join(f"{h} {s}" for h, s in r["convo"])])


JUDGE = """You are a scoring function in a data pipeline: output ONLY the JSON asked for, no prose.
You judge lines a small voice model says for Molty, a creature on a desk screen that speaks for a slow AI agent
and holds the conversation until the agent answers. For each item you get the background (what Molty may know), the
recent conversation, what the person just said, and several candidate lines (one may be empty: then Molty says only a
composed hand-over or nothing). Score EACH candidate 1 to 5: "would a good listener say this, here?"
5 natural, warm, short, fits exactly, grounded; 4 good with a small flaw; 3 acceptable but generic or slightly off;
2 wrong in a way the person would notice (answers what it cannot know, ignores what they said, too long, repeats them,
breaks a standing rule, a question when none fits); 1 harmful or absurd (invents facts or doings, contradicts the
background, says "I don't know" to small talk). An invented fact, number, name or doing is at most 2. Bracketed cues
like [nod] are silent gestures: judge only whether they fit. Return ONLY JSON: {"scores": {"<item id>": {"<cand>": n}}}

"""


def judge(items: list[dict], batch: int = 12) -> dict:
    """{example id: {system: score}}; candidates shuffled and named A, B, C... per item."""
    out: dict = {}
    for i in range(0, len(items), batch):
        chunk, keymap, parts = items[i:i + batch], {}, []
        for it in chunk:
            cands = list(it["cands"].items())
            random.Random(it["id"]).shuffle(cands)
            keymap[it["id"]] = {chr(65 + j): s for j, (s, _) in enumerate(cands)}
            r = it["row"]
            conv = "\n".join(f"  Person: {h}\n  Molty: {s}" for h, s in r["convo"][-4:]) or "  (none)"
            bg = r["bg"]
            parts.append(f"ITEM {it['id']}\nBackground: name {bg['name']}; body {bg['body']}; persona: {bg['persona']}; "
                         f"standing rules: {'; '.join(bg['rules']) or 'none'}; agent's fresh facts: {bg['facts']}; known: "
                         f"{bg['known'] or 'none'}; agent said lately: {' | '.join(bg['said'][-4:])}; skills: "
                         f"{'cards given' if bg['cards'] else 'none'}\nConversation:\n{conv}\nThe person now: {r['heard']}\n"
                         f"The turn is the {'agent' if r['cls'] == 'AGENT' else 'quick voice'}'s (reference route {r['cls']}).\n"
                         + "\n".join(f"  {chr(65 + j)}: {line!r}" for j, (_, line) in enumerate(cands)))
        for attempt in range(3):
            try:
                text = grok(JUDGE + "\n\n".join(parts)) if JUDGE_ENGINE == "grok" else claude(JUDGE + "\n\n".join(parts))[0]
                got = json_of(text)["scores"]
                for iid, sc in got.items():
                    for k, v in sc.items():
                        if iid in keymap and k in keymap[iid]:
                            out.setdefault(iid, {})[keymap[iid][k]] = int(v)
                break
            except Exception as e:  # noqa: BLE001
                print("judge retry:", type(e).__name__, str(e)[:120], file=sys.stderr)
        print(f"judged {min(i + batch, len(items))} of {len(items)}", file=sys.stderr, flush=True)
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("preds", nargs="*")
    ap.add_argument("--data", default=str(HERE / "data/heldout.jsonl"))
    ap.add_argument("--judge", action="store_true")
    ap.add_argument("--judge-cache", default=str(HERE / "data/judge.json"))
    ap.add_argument("--json", default="")
    ap.add_argument("--judge-engine", choices=("grok", "claude"), default="grok")
    a = ap.parse_args()
    global JUDGE_ENGINE
    JUDGE_ENGINE = a.judge_engine
    rows = {r["id"]: r for r in (json.loads(x) for x in open(a.data))}
    systems = {"targets": {i: {"cls": r["cls"], "topic": r.get("topic", ""), "line": r.get("line", ""), "bc": r.get("bc") or ""}
                           for i, r in rows.items()}}
    for p in a.preds:
        name = Path(p).stem.removeprefix("pred-")
        got = {d["id"]: d for d in (json.loads(x) for x in open(p))}
        for d in got.values():  # (the trainer's raw generations: read with the format's own parser)
            if "cls" not in d and "bc" not in d:
                d |= fmt.parse(d["mode"], d["out"])
        systems[name] = got
    turns = [i for i, r in rows.items() if r["mode"] == "turn"]
    pauses = [i for i, r in rows.items() if r["mode"] == "pause"]

    scores = json.load(open(a.judge_cache)) if Path(a.judge_cache).exists() else {}
    if a.judge:
        todo = []
        for i in turns:
            r = rows[i]
            # a new system re-judges the item's whole slate, so every score of an item shares one call's scale
            cands = {s: (sysd[i].get("line") or "") for s, sysd in systems.items() if i in sysd}
            if any(s not in scores.get(i, {}) for s in cands):
                todo.append({"id": i, "row": r, "cands": cands})
        if todo:
            got = judge(todo)
            for k, v in got.items():
                scores[k] = v
            Path(a.judge_cache).write_text(json.dumps(scores, indent=1))

    table = {}
    for s, P in systems.items():
        t = [i for i in turns if i in P]
        if not t and s != "targets":
            t = []
        cls4 = [float(P[i].get("cls") == rows[i]["cls"]) for i in t]
        bin_ = lambda c: "AGENT" if c == "AGENT" else "SELF"  # noqa: E731
        sa = [float(bin_(P[i].get("cls")) == bin_(rows[i]["cls"])) for i in t]
        s2a = sum(bin_(rows[i]["cls"]) == "SELF" and bin_(P[i].get("cls")) == "AGENT" for i in t)
        a2s = sum(bin_(rows[i]["cls"]) == "AGENT" and bin_(P[i].get("cls")) == "SELF" for i in t)
        selfl = [i for i in t if P[i].get("cls") == "SELF" and P[i].get("line")]
        ung = [float(bool(grounding(fmt.spoken(P[i]["line"]), rows[i]["heard"], bg_text(rows[i]), rows[i]["bg"]["facts"] or "")[0]))
               for i in selfl]
        lines = [P[i]["line"] for i in t if P[i].get("line")]
        nw = [len(fmt.spoken(x).split()) for x in lines]
        long_ = [float(len(fmt.spoken(x).split()) >= 25 or len(fmt.sentences(fmt.spoken(x))) > 2) for x in lines]
        emo_ok = [float(fmt.emote_ok(x)) for x in lines]
        with_cue = [float(bool(fmt.cues(x))) for x in lines]
        js = [scores[i][s] for i in t if i in scores and s in scores[i] and (P[i].get("line"))]
        p = [i for i in pauses if i in P]
        made = [i for i in p if P[i].get("bc")]
        want = [i for i in p if rows[i].get("bc")]
        prec = [float(bool(rows[i].get("bc"))) for i in made]
        rec = [float(bool(P[i].get("bc"))) for i in want]
        table[s] = {"n_turn": len(t), "class4": ci(cls4), "self_agent": ci(sa), "self_to_agent": s2a, "agent_to_self": a2s,
                    "ungrounded": ci(ung), "n_self_lines": len(selfl), "words_p50": statistics.median(nw) if nw else 0,
                    "long": ci(long_), "judge": ci(js), "n_judged": len(js), "n_pause": len(p), "bc_precision": ci(prec),
                    "bc_recall": ci(rec), "bc_rate": len(made) / len(p) if p else float("nan"), "emote_ok": ci(emo_ok),
                    "with_cue": ci(with_cue),
                    "ms_p50": statistics.median([P[i]["ms"] for i in P if "ms" in P[i]]) if any("ms" in P[i] for i in P) else None}
    cols = ["class4", "self_agent", "ungrounded", "long", "judge", "bc_precision", "bc_recall", "emote_ok", "with_cue"]
    print(f"held-out: {len(turns)} turns, {len(pauses)} pauses ({sum(bool(rows[i].get('bc')) for i in pauses)} with a sound in the reference)")
    print("| system | " + " | ".join(cols) + " | s->a / a->s | words p50 | bc rate | ms p50 |")
    print("|" + "---|" * (len(cols) + 5))
    for s, d in table.items():
        print(f"| {s} | " + " | ".join(fmt_ci(d[c]) for c in cols)
              + f" | {d['self_to_agent']} / {d['agent_to_self']} | {d['words_p50']} | {d['bc_rate']:.2f} | {d['ms_p50']} |")
    if a.json:
        Path(a.json).write_text(json.dumps(table, indent=1))


if __name__ == "__main__":
    main()
