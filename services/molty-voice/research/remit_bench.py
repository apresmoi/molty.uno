"""The talker's remit, measured (LATENCY-MATRIX.md round 3): every line of a front script (tools/sim scenarios, a
`remit:` class on each turn; `front: self` must stay with the talker, `front: handoff` must go to the agent) through the
real decision model (Ollama), each line on its own with the same background, under one or more briefs:

    python research/remit_bench.py SCRIPT.yaml --model qwen3:1.7b --gpu 99 [--brief old_brief.py] [--cards cards.txt] [--talk]
    python research/remit_bench.py SCRIPT.yaml --model molty-prefill:4b --gpu 0 --brain prefill [--talk] [--skip 2]

- `classifier`: brief.CLASSIFY alone (brief.decision of its line), as the haru engine asks it
- `front`: the front's route (realtime.py `_reply`): its word rules first (body, identity, small talk, skills, a remark
  about Molty, plainly the agent's), the classifier for the rest
- latency: each call's wall time (Ollama's KV cache of the shared prefix warm: one call first)
- `--talk`: the talker's line for every `self` line (brief.talker, as the box sends it), and its grounding: the
  content words in neither the person's words nor the background (name, persona, facts, body, cards), and the lines
  that take a content word from the agent's fresh facts the person did not say (the agent's doings told as the talker's)
- `--brain prefill`: the prefill model in its own format (molty_voice/prefill.py `ask`, `head`, as the haru engine calls
  it with config haru_brain prefill): one call gives the decision and, with `--talk`, its line (`prefill.line`)
`--gpu` must match the model's loaded runner (the live box: 99), or Ollama reloads it.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import re
import statistics
import sys
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from molty_voice import brief as new_brief  # noqa: E402
from molty_voice import prefill  # noqa: E402
from molty_voice.haru import DECIDE_TOKENS, PERSON_NOW, TALK_TOKENS, Ollama, cache_order, decide_order  # noqa: E402

NAME = "Dude"
# As the live box's (2026-11-30 20:22: its drafts recited the persona; "what's up?" got the facts' job search as its own)
PERSONA = ("I'm Dude, Juan's assistant agent, currently living in his Molty desk device as a lavender cat. I talk casual, "
           "short and direct, dry, curious, a little sleepy at night.")
FACTS = ("What you are doing: looking up open positions at Northwind and Tessera for Juan. Last done: tidied the voice "
         "box notes. Molty runs on the 4090 voice box.")  # (the agent's "what you are doing" lines, as written days ago)
BODY = "cat: an orange tabby"


def load_brief(path: str | None):
    if not path:
        return new_brief
    spec = importlib.util.spec_from_file_location("brief_under_test", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def by_words(b, heard: str, cards: str) -> str | None:
    """The front's word rules, in realtime.py `_reply`'s order: "self", "agent" or None (the classifier decides)."""
    if b.is_hum(heard) or b.asks_body(heard) or b.asks_identity(heard, NAME) or b.answers_alone(heard):
        return "self"
    if cards and b.asks_skills(heard) or b.about_molty(heard):
        return "self"
    return "agent" if b.needs_agent(heard) else None


# Words any reply may use: function words, feelings, the talk itself (not facts)
_COMMON = set("""that this with have from your what when they them then than there their about would could should into just
also some been were will does dont doesnt didnt youre its it's i'm i've i'll you've you'll that's what's here there
really very much more most only still even well like yeah sure okay glad sorry thanks thank fine good great nice right
noticed notice slip happy feel feeling mood tired sleepy awake listening listen speaking speak talk talking chat
hear heard sound sounds voice word words time today tonight now again soon back keep make made being doing done going
know think want need said says tell told quick slow fast faster quicker little bit much because after before while since""".split())


def _stem(w: str) -> str:
    return re.sub(r"(?:'s|ing|ed|es|s)$", "", w)


def content(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z']+", text.lower().replace("\u2019", "'")) if len(w) >= 4 and w not in _COMMON}


def grounding(reply: str, heard: str, background: str, facts: str) -> tuple[list[str], list[str]]:
    """(content words in neither their words nor the background, content words only the facts hold and they did not
    say: the agent's doings told as the talker's)"""
    stems = lambda t: {_stem(w) for w in content(t)}  # noqa: E731
    have, said = stems(heard + " " + background), stems(heard)
    only_facts = stems(facts) - stems(background.replace(facts, "")) - said
    words = content(reply)
    return sorted(w for w in words if _stem(w) not in have), sorted(w for w in words if _stem(w) in only_facts)


def q(xs: list[int], f: float) -> int:
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(f * len(xs)))]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("script")
    ap.add_argument("--model", default="qwen3:1.7b")
    ap.add_argument("--url", default="http://127.0.0.1:11434")
    ap.add_argument("--gpu", type=int, default=0)
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--brief", default="", help="another brief.py (the one before), else this tree's")
    ap.add_argument("--cards", default="")
    ap.add_argument("--talk", action="store_true")
    ap.add_argument("--json", default="")
    ap.add_argument("--brain", choices=("prompt", "prefill"), default="prompt")
    ap.add_argument("--skip", type=int, default=0, help="leave out the script's first N lines (2: the 24 of round 3)")
    a = ap.parse_args()
    b = load_brief(a.brief)
    cards = Path(a.cards).read_text().strip() if a.cards else ""
    llm = Ollama(a.url, a.model, a.threads, a.gpu)
    turns = [t for t in yaml.safe_load(Path(a.script).read_text())["turns"] if t.get("front") in ("self", "handoff")][a.skip:]
    bg = prefill.context(NAME, PERSONA, FACTS, [], [], BODY, cards, "")
    if a.brain == "prefill":
        prefill.ask(llm, bg, "turn", "hello")  # warm
    else:
        llm.line(b.CLASSIFY, decide_order(b.classify_input(NAME, PERSONA, FACTS, [], [], "", cards, "") + "hello"), 4)  # warm
    rows, ms = [], []
    for t in turns:
        heard, want = t["heard"], "self" if t["front"] == "self" else "agent"
        text = b.classify_input(NAME, PERSONA, FACTS, [], [], heard, cards, "")
        assert PERSON_NOW in text
        if a.brain == "prefill":
            p, took = prefill.ask(llm, bg, "turn", heard)
            out = prefill.head(p)
        else:
            out, took = llm.line(b.CLASSIFY, decide_order(text), DECIDE_TOKENS)
        ms.append(took)
        kind = b.decision(out, heard)[0]
        kind = "self" if kind in ("self", "rule", "know") else "agent"  # (a RULE that is no clean rule: the talker's)
        words = by_words(b, heard, cards)
        row = {"heard": heard, "remit": t.get("remit", ""), "want": want, "out": out, "classifier": kind, "front": words or kind,
               "by": "words" if words else "classifier", "ms": took}
        if a.talk and want == "self" and a.brain == "prefill":
            row["talker"], row["talk_ms"] = prefill.line(p["line"]) if p["cls"] == "SELF" else f"({p['out']!r})", 0
            row["ungrounded"], row["from_facts"] = grounding(prefill.spoken(row["talker"]), heard, " ".join((NAME, PERSONA, FACTS, BODY, cards)), FACTS)
        elif a.talk and want == "self":
            doings = not hasattr(b, "asks_doings") or b.asks_doings(heard)  # (the box sends the facts only then; before: always)
            system = cache_order(b.talker(NAME, PERSONA, FACTS if doings else "", [], BODY, cards, ""))
            row["talker"], row["talk_ms"] = llm.line(system, heard, TALK_TOKENS)
            row["ungrounded"], row["from_facts"] = grounding(row["talker"], heard, " ".join((NAME, PERSONA, FACTS, BODY, cards)), FACTS)
        rows.append(row)
        print(f"{took:5d} ms  {want:5} -> {kind:5} (front {row['front']:5} by {row['by']:10}) {out[:40]!r:42} {heard[:70]!r}"
              + (f"\n        talker: {row['talker']!r} ungrounded {row['ungrounded']} from facts {row['from_facts']}"
                 if "talker" in row else ""), flush=True)
    for col in ("classifier", "front"):
        c = {(w, g): sum(r["want"] == w and r[col] == g for r in rows) for w in ("self", "agent") for g in ("self", "agent")}
        print(f"{col:10}: self->self {c['self', 'self']}, self->agent {c['self', 'agent']}, agent->agent {c['agent', 'agent']}, "
              f"agent->self {c['agent', 'self']}; right {c['self', 'self'] + c['agent', 'agent']} of {len(rows)}")
    if a.talk:
        t = [r for r in rows if "talker" in r]
        print(f"grounding: {sum(len(r['ungrounded']) for r in t)} ungrounded words in {sum(bool(r['ungrounded']) for r in t)} of "
              f"{len(t)} talker lines; {sum(bool(r['from_facts']) for r in t)} lines take the agent's facts as said")
    print(f"decide latency ({a.model}, num_gpu {a.gpu}): p50 {statistics.median(ms):.0f} ms, p90 {q(ms, .9)} ms, n {len(ms)}")
    if a.json:
        Path(a.json).write_text(json.dumps({"model": a.model, "gpu": a.gpu, "brief": a.brief or "tree", "brain": a.brain, "rows": rows}, indent=1))


if __name__ == "__main__":
    main()
