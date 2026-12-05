"""Synthesise the prefiller's dataset (README "Dataset"): conversations written by a strong model around seed lines,
exploded into one example per turn (MODE turn) and per pause (MODE pause), checked, deduped, split by conversation.

    cd services/molty-voice
    uv run python research/prefill/build.py seeds --owner /path/to/utterances.json   # -> data/seeds.json (scrubbed)
    uv run python research/prefill/build.py gen --n 60 --jobs 6                       # -> data/raw/cNNN.json (resumable)
    uv run python research/prefill/build.py explode                                   # -> data/{train,heldout}.jsonl, stats.json

The generator is the `claude` CLI on the owner's subscription (no API key): `--model claude-opus-5-5`, no tools, no
MCP, no session kept. molty_voice/ is read only: brief.CLASSIFY is quoted to the generator word for word, and
brief.decision / brief.invented / brief.doesnt_know / known.looks_secret check what it wrote.
"""

from __future__ import annotations

import argparse
import concurrent.futures as cf
import glob
import hashlib
import json
import os
import random
import re
import subprocess
import sys
import time
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]  # services/molty-voice
REPO = HERE.parents[3]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))
from molty_voice import brief, known  # noqa: E402

import fmt  # noqa: E402

DATA = HERE / "data"
MODEL = "claude-opus-5-5"

# Real names to scrub (the owner's, private companies): a local, git-ignored map in data/scrub.json, never in the repo.
SCRUB = json.loads((HERE / "data" / "scrub.json").read_text()) if (HERE / "data" / "scrub.json").exists() else {}
# front-remit.yaml stays out: it is the remit bench's independent test (LATENCY-MATRIX round 3).
HELD_SCENARIOS = {"front-remit.yaml"}

NAMES = ["Dude", "Pip", "Nova", "Ori", "Mochi", "Sable", "Kit", "Juno", "Bix", "Wren", "Tavi", "Otto"]
PEOPLE = ["Lena", "Sam", "Marco", "Aiko", "Priya", "Tom", "Ines", "Kofi", "Mara", "Dev", "Noor", "Felix"]
BODIES = ["cat: an orange tabby", "cat: a lavender cat", "duck: a small yellow duck", "octopus: a pink octopus",
          "cat: a grey cat with one white paw", "duck: a green-headed duck", "octopus: a teal octopus"]
RULES = ["stop saying you are a {kind} unless I ask", "call me {person}", "be shorter", "you can swear",
         "don't say 'let me check' every time", "stop calling me buddy", "no more jokes about coffee",
         "never mention the weather unless I ask", "talk slower", "don't say 'awesome'"]
KNOWN = ["Birthday: {y}-{m:02d}-{d:02d}.", "Name: {person}.", "Name: {person}.\nBirthday: {y}-{m:02d}-{d:02d}."]
THEMES = ["a quick check-in at the start of the day", "a late-night chat while they code", "they test Molty's voice and "
          "listening after a change", "they ask for things from their day (mail, calendar, reminders)", "they think aloud "
          "about a technical problem in long turns", "small talk that drifts into a request", "they set rules for how Molty "
          "talks", "they are tired or a bit down and talk about it", "they share good news", "they ask what Molty and its "
          "skills can do", "they give feedback about how Molty talks (slow, cut off, lost words, good)",
          "they talk about the sky and astrology (the astro skill)", "they ask about something the agent did earlier"]


def cards() -> list[str]:
    return [(REPO / "skills/molty/TALKER.md").read_text().strip(), (REPO / "skills/molty-astro/TALKER.md").read_text().strip()]


def scrub(text: str, person: str = "the person") -> str:
    for rx, to in SCRUB.items():
        text = re.sub(rx, to, text)
    return text.replace("{person}", person)


# ---------------- seeds ----------------

def cmd_seeds(a) -> None:
    seeds: list[dict] = []
    for f in sorted(glob.glob(str(REPO / "tools/sim/scenarios/*.yaml"))):
        name = Path(f).name
        if name in HELD_SCENARIOS:
            continue
        for t in (yaml.safe_load(open(f)) or {}).get("turns") or []:
            if not isinstance(t, dict):
                continue
            text = t.get("heard") or t.get("text") or t.get("user")
            if isinstance(text, str) and text.strip():
                seeds.append({"src": f"sim:{name}", "text": re.sub(r"\s*\{pause [\d.]+\}\s*", " ", text).strip(),
                              "long": t.get("kind") == "explain"})
    owner = json.load(open(a.owner)) if a.owner else []
    for u in owner:
        if u["src"].startswith("boxlog"):  # (the rest are the sim scripts, already above)
            seeds.append({"src": "owner", "text": u["heard"].strip(), "cut": bool(u.get("truncated"))})
    out, seen, dropped = [], set(), 0
    for s in seeds:
        s["text"] = scrub(s["text"], "{person}")
        k = re.sub(r"[^a-z ]", "", s["text"].lower()).strip()
        if k in seen or known.looks_secret(s["text"]):
            dropped += 1
            continue
        seen.add(k)
        out.append(s)
    DATA.mkdir(exist_ok=True)
    (DATA / "seeds.json").write_text(json.dumps(out, indent=1))
    print(f"seeds: {len(out)} ({sum(s['src'] == 'owner' for s in out)} owner, {dropped} duplicates or secret-looking dropped)")


# ---------------- generation ----------------

GEN = """You write training data for Molty's "prefiller": a small local model that holds a spoken conversation for a
slow AI agent. Molty is a creature on a small round screen that talks with its owner; the agent behind it does the real
work (mail, calendar, memory, code, facts) and answers seconds later.

Write ONE conversation of {nturns} turns between the person and Molty, with this background:

NAME (the agent's name, which Molty speaks as): {name}
BODY: {body}
CARDS (what Molty and its skills can do): {cards}
STANDING RULES the person set earlier: {rules}
KNOWN about the person: {known}
THEME: {theme}

You also invent, and return:
- "persona": 1 or 2 sentences, the agent describing itself and how it talks (casual, its own voice; may name the person
  {person}). Never a password, key, address or phone number.
- "facts": 2 or 3 fresh facts about what the agent did or is doing, with rough times ("this morning: ..."), as the
  agent wrote them: background Molty may quote only as the agent's, only when asked.
- "said": 2 to 4 lines the agent said lately (earlier answers), short.

The person's turns MUST include these seed lines, word for word (you may lowercase or drop punctuation as speech-to-text
would), each as a whole turn, in a sensible place; a seed marked CUT was cut by a log, complete it plausibly:
{seeds}

The rest of the person's turns: in the style of this owner (real lines, as speech-to-text heard them; casual, a
non-native English speaker, "man", "dude", run-ons, self-corrections, STT slips like "Malty" for Molty or "wars" for
"words"):
{style}

For EACH person turn give the label and the target output of the prefiller:

1. "cls": route it exactly as this router does (its rules are the spec; follow them, not your own taste):
<<<
{classify}
>>>
   RULE only for a real standing rule with content ("from now on be shorter"); a bare "from now on..." is SELF.
2. "topic": AGENT only, 1 to 4 of the person's own words naming the topic (a noun phrase, never the question).
3. "line": what Molty says the moment they stop (SELF and AGENT only; empty for RULE and KNOW, the box confirms those):
   - one or two short sentences, under 25 words in all, plain and warm, sounding like the persona;
   - SELF: answer from the background or their words ONLY (name, body only when asked what or where it is, cards, known,
     the conversation; a fresh fact only when they ask what the agent did, told as the agent's with its time);
     or acknowledge; or reflect one word they used; or ask ONE focused question about something they just said (never a
     generic "and you?" / "how's your day", never "what do you want to talk about", never offering help). A remark on Molty (slow, cut off, lost words, good job): own it in a
     few words, sorry or glad, never promise a fix, never explain internals.
   - AGENT: a clean hand-over that names their topic and never answers it ("Let me look at your calendar. [working]").
   - NEVER: invent a fact, a doing, a number, a name, a time or a plan not in the background or their words; start with
     "I don't know" / "not sure"; repeat their sentence back; say you are an AI, assistant or model; break a standing rule.
   - Inline cues: rare. At most ONE line in THREE has a cue (most lines have none), at most one per sentence, only
     where a feeling or a gesture really fits. Allowed: [happy] [sleepy] [surprised] [thinking] [working] [nod] [shake_head] [bounce] [wiggle] [peek]
     [look_up] [yawn]. Moods go before the words they color, gestures at the end of a sentence; [working] only on a
     hand-over.
4. "stall": answer (SELF answered from the background), ack, reflect, question, handover (every AGENT), or none
   (RULE, KNOW).
5. "agent_answer": AGENT only: the agent's later answer, 1 or 2 sentences, concrete (it becomes background for the
   following turns, so later turns may refer back to it).
6. "pauses": for turns of 6 or more words, 2 or 3 points where the person paused mid-turn: "partial" = their words so
   far, an exact word prefix of the turn (never the whole turn), and "bc" = what a good listener makes there: "" (say
   nothing, the usual case: mid-phrase, after a question word, a hesitation, right after another sound) or one short
   sound: mhm, mm, right, yeah, okay, oh, ah, wow, oh no, makes sense, or one key word of theirs repeated. Aim for
   about 2 in 5 pauses with a sound, at clause ends, news with feeling, or "you know?" checks.

Routing that must never slip: a request to send, text or message someone, to remind or set a reminder or timer, to
add, book, schedule or look up anything, and any question about what they told, asked or said before (memory) is
AGENT, however short, casual or polite ("remind me to call my mom at six", "send Ana a message", "what did I tell you
about the dentist?"). Include at least one such turn.

Mix: at least {min_agent} AGENT and {min_self} SELF turns{extra}. Include one tricky turn (it looks like small talk but
needs memory or data, or it says "my ..." but is a remark on Molty). Keep all names fictional; the person is {person}.

Return ONLY a JSON object: {{"persona": str, "facts": str, "said": [str], "turns": [{{"heard": str, "cls": str,
"topic": str, "line": str, "stall": str, "agent_answer": str, "pauses": [{{"partial": str, "bc": str}}]}}]}}"""


def seed_split(seeds: list[dict]) -> set[str]:
    """15% of the seed lines (owner and sim alike) belong to the held-out conversations only."""
    held = set()
    for src in ("owner", "sim"):
        xs = sorted(s["text"] for s in seeds if (s["src"] == "owner") == (src == "owner"))
        random.Random(23).shuffle(xs)
        held |= set(xs[:max(2, round(0.15 * len(xs)))])
    return held


def spec(i: int, seeds: list[dict], rng: random.Random, held_seeds: set[str] | None = None, heldout: bool = False) -> dict:
    if held_seeds is not None:
        seeds = [s for s in seeds if (s["text"] in held_seeds) == heldout]
    owner = [s for s in seeds if s["src"] == "owner"]
    sim = [s for s in seeds if s["src"] != "owner"]
    pick = [owner[(i * 2 + k) % len(owner)] for k in range(2 if i % 3 else 1)] + [sim[(i * 3 + k) % len(sim)] for k in range(1 if i % 3 else 2)]
    person = PEOPLE[i % len(PEOPLE)]
    body = BODIES[rng.randrange(len(BODIES))]
    kind = body.split(":")[0]
    rules = [r.format(kind=kind, person=person) for r in rng.sample(RULES, rng.choice([0, 0, 1, 1, 2]))]
    y, m, d = rng.randrange(1970, 2004), rng.randrange(1, 13), rng.randrange(1, 29)
    kn = rng.choice(["", "", KNOWN[rng.randrange(3)].format(y=y, m=m, d=d, person=person)])
    cs = cards()
    cd = rng.choice(["", cs[0], cs[0] + "\n" + cs[1]])
    extra = (", one RULE turn" if i % 3 == 0 else "") + (", one KNOW turn (a birthday with its year)" if i % 4 == 1 else "")
    return {"id": f"c{i:03d}", "name": "Dude" if i % 2 == 0 else NAMES[i % len(NAMES)], "person": person, "body": body,
            "rules": rules, "known": kn, "cards": cd, "theme": THEMES[i % len(THEMES)],
            "seeds": [{"text": scrub(s["text"], person), "src": s["src"], "cut": s.get("cut", False)} for s in pick],
            "nturns": 8, "min_agent": 3, "min_self": 3, "extra": extra, "split": "heldout" if heldout else "train"}


def prompt(sp: dict, style: list[str]) -> str:
    seeds = "\n".join(f"- {s['text']!r}{' (CUT)' if s['cut'] else ''}" for s in sp["seeds"])
    return GEN.format(nturns=sp["nturns"], name=sp["name"], body=sp["body"], cards=sp["cards"] or "(none)",
                      rules="; ".join(sp["rules"]) or "(none)", known=sp["known"] or "(none)", theme=sp["theme"],
                      person=sp["person"], seeds=seeds, style="\n".join(f"- {s}" for s in style), classify=brief.CLASSIFY,
                      min_agent=sp["min_agent"], min_self=sp["min_self"], extra=sp["extra"])


def claude(text: str, timeout: int = 600) -> tuple[str, float]:
    """One answer from the claude CLI on the subscription: no tools, no MCP, no customisations, nothing kept."""
    env = {k: v for k, v in os.environ.items() if k not in ("ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN")}
    cmd = ["claude", "-p", "--model", MODEL, "--safe-mode", "--restricted", "--tools", "", "--strict-mcp-config",
           "--mcp-config", '{"mcpServers":{}}', "--no-session-persistence", "--output-format", "json",
           "--system-prompt", "You write datasets. Output only what is asked, as valid JSON, no code fences."]
    r = subprocess.run(cmd, input=text, capture_output=True, text=True, timeout=timeout, env=env)
    out = json.loads(r.stdout)
    if out.get("is_error"):
        raise RuntimeError(str(out.get("result"))[:300])
    return out["result"], float(out.get("total_cost_usd") or 0)


def json_of(text: str):
    t = text.strip()
    t = re.sub(r"^```(?:json)?\s*|\s*```$", "", t)
    return json.loads(t[t.find("{") if t.lstrip()[:1] != "[" else t.find("["):])


def cmd_gen(a) -> None:
    seeds = json.load(open(DATA / "seeds.json"))
    rng = random.Random(7)
    owner = [s["text"] for s in seeds if s["src"] == "owner"]
    raw = DATA / "raw"
    raw.mkdir(parents=True, exist_ok=True)
    held_seeds = seed_split(seeds)
    nh = round(0.15 * a.n)  # the first 15% of conversations are the held-out ones, from held-out seeds only
    specs = [spec(i, seeds, rng, held_seeds, i < nh) for i in range(a.n)]

    def one(sp: dict) -> tuple[str, float, str]:
        f = raw / f"{sp['id']}.json"
        if f.exists():
            return sp["id"], 0.0, "cached"
        style = random.Random(sp["id"]).sample(owner, min(14, len(owner)))
        style = [scrub(s, sp["person"]) for s in style]
        for attempt in range(3):
            try:
                t0 = time.time()
                text, cost = claude(prompt(sp, style))
                conv = json_of(text)
                f.write_text(json.dumps({"spec": sp, "conv": conv, "cost_usd": cost, "s": round(time.time() - t0)}, indent=1))
                return sp["id"], cost, f"{round(time.time() - t0)} s"
            except Exception as e:  # noqa: BLE001
                err = f"{type(e).__name__}: {str(e)[:160]}"
        return sp["id"], 0.0, "FAILED " + err

    total = 0.0
    with cf.ThreadPoolExecutor(a.jobs) as ex:
        for cid, cost, how in ex.map(one, specs):
            total += cost
            print(f"{cid} {how} ${cost:.3f} (total ${total:.2f})", flush=True)


# ---------------- explode, check, split ----------------

def words(t: str) -> list[str]:
    return re.findall(r"[a-z0-9']+", t.lower().replace("’", "'"))


def check_line(ex: dict, bg_text: str) -> list[str]:
    """Why a target line is not a good prefiller line (empty: fine)."""
    why = []
    line, heard = ex["line"], ex["heard"]
    if ex["cls"] not in ("SELF", "AGENT"):
        return ["line on RULE/KNOW"] if line else []
    if not line:
        return ["no line"]
    sp = fmt.spoken(line)
    if len(sp.split()) >= 25:
        why.append("25+ words")
    if len(fmt.sentences(sp)) > 2:
        why.append("3+ sentences")
    if not fmt.emote_ok(line):
        why.append("bad cue")
    if brief.doesnt_know(sp):
        why.append("I don't know")
    if len(words(heard)) >= 5 and " ".join(words(heard)) in " ".join(words(sp)):
        why.append("echo")
    inv = brief.invented(sp, bg_text + " " + heard + " " + " ".join(fmt.EMOTES))
    if inv:
        why.append("invented " + ",".join(inv))
    return why


def cmd_explode(a) -> None:
    rows, bad, convs = [], {}, []
    for f in sorted((DATA / "raw").glob("c*.json")):
        d = json.load(open(f))
        sp, cv = d["spec"], d["conv"]
        bg = {"name": sp["name"], "body": sp["body"], "cards": sp["cards"], "persona": cv.get("persona", ""),
              "rules": sp["rules"], "facts": cv.get("facts", ""), "known": sp["known"], "said": list(cv.get("said") or [])}
        if any(known.looks_secret(str(v)) for v in bg.values()):
            bad["secret-looking background"] = bad.get("secret-looking background", 0) + 1
            continue
        convs.append(sp["id"])
        # cues on at most one line in three: the extra ones stripped (the lines kept by a stable hash, not position)
        cued = [t for t in cv.get("turns") or [] if fmt.cues(t.get("line") or "")]
        allowed = len([t for t in cv.get("turns") or [] if t.get("line")]) // 3
        for t in sorted(cued, key=lambda t: hashlib.sha1(t["line"].encode()).hexdigest())[allowed:]:
            t["line"] = fmt.spoken(t["line"])
            bad["cue stripped (1 in 3 cap)"] = bad.get("cue stripped (1 in 3 cap)", 0) + 1
        convo: list[tuple[str, str]] = []
        for ti, t in enumerate(cv.get("turns") or []):
            heard = (t.get("heard") or "").strip()
            cls = (t.get("cls") or "").split(":")[0].strip().upper()
            if not heard or cls not in fmt.CLASSES:
                bad["bad turn"] = bad.get("bad turn", 0) + 1
                continue
            topic = ""
            if cls == "AGENT" and t.get("topic"):
                # the model's own words when the box would accept them (brief.decision rewrites them itself), else none
                topic = t["topic"].strip() if brief.decision(f"AGENT: {t['topic']}", heard)[1] else ""
            ex = {"conv": sp["id"], "turn": ti, "mode": "turn", "heard": heard, "cls": cls, "topic": topic,
                  "line": (t.get("line") or "").strip() if cls in ("SELF", "AGENT") else "",
                  "stall": (t.get("stall") or "").strip().lower() if cls in ("SELF", "AGENT") else "none",
                  "emote": ",".join(fmt.cues(t.get("line") or "")) or "none", "bc": None,
                  "seed": any(heard.lower().strip(" .?!") == s["text"].lower().strip(" .?!") for s in sp["seeds"]),
                  "src": "owner-seed" if any(s["src"] == "owner" and heard.lower()[:30] == s["text"].lower()[:30] for s in sp["seeds"])
                  else "sim-seed" if any(heard.lower()[:30] == s["text"].lower()[:30] for s in sp["seeds"]) else "generated"}
            bg_text = " ".join(str(v) for v in bg.values()) + " " + " ".join(f"{h} {s}" for h, s in convo)
            why = check_line(ex, bg_text)
            if known.looks_secret(heard + " " + ex["line"]):
                why.append("secret-looking")
            for p in t.get("pauses") or []:
                part = (p.get("partial") or "").strip()
                bc = (p.get("bc") or "").strip().lower().strip(".!")
                pw, hw = words(part), words(heard)
                if not pw or len(pw) >= len(hw) or hw[:len(pw)] != pw:
                    bad["pause not a prefix"] = bad.get("pause not a prefix", 0) + 1
                    continue
                if bc and bc not in fmt.BC_SOUNDS and not (len(bc.split()) == 1 and bc in pw):
                    bad["bc not a sound or their word"] = bad.get("bc not a sound or their word", 0) + 1
                    continue
                rows.append({"conv": sp["id"], "turn": ti, "mode": "pause", "heard": part, "full": heard, "bc": bc, "cls": cls,
                             "src": ex["src"], "bg": bg | {"said": list(bg["said"])}, "convo": list(convo)})
            if why:
                for w in why:
                    k = w.split(" ")[0] if w.startswith("invented") else w
                    bad[k] = bad.get(k, 0) + 1
            else:
                rows.append(ex | {"bg": bg | {"said": list(bg["said"])}, "convo": list(convo)})
            said = ex["line"] if cls in ("SELF", "AGENT") else ("Kept." if cls == "RULE" else "Saved.")
            if cls == "AGENT" and t.get("agent_answer"):
                said = f"{fmt.spoken(ex['line'])} {t['agent_answer'].strip()}".strip()
                bg["said"].append(t["agent_answer"].strip())
            convo.append((heard, fmt.spoken(said)))
    # dedupe on the prompt (same background + words)
    seen, out = set(), []
    for r in rows:
        r["prompt"] = fmt.user(r["bg"], [tuple(x) for x in r["convo"]], r["mode"], r["heard"])
        r["target"] = fmt.target(r)
        k = hashlib.sha1((r["mode"] + " ".join(words(r["heard"])) + r["bg"]["name"] + str(r["convo"][-1:])).encode()).hexdigest()
        if k in seen:
            bad["duplicate"] = bad.get("duplicate", 0) + 1
            continue
        seen.add(k)
        r["id"] = f"{r['conv']}-t{r['turn']}-{r['mode']}-{k[:6]}"
        out.append(r)
    # split by conversation: 15% of conversations held out (no conversation in both)
    rng = random.Random(11)
    cs = sorted({r["conv"] for r in out})
    rng.shuffle(cs)
    split = {json.load(open(f))["spec"]["id"]: json.load(open(f))["spec"].get("split") for f in (DATA / "raw").glob("c*.json")}
    held = ({c for c in cs if split.get(c) == "heldout"} if any(split.values())
            else set(cs[:max(1, round(0.15 * len(cs)))]))
    cs = [c for c in cs if c in held] + [c for c in cs if c not in held]  # (the cap below walks the train ones)
    ho = [r for r in out if r["conv"] in held]
    # leakage: a seed line can open several conversations; a train example whose turn is a held-out turn is dropped
    how = {" ".join(words(r.get("full") or r["heard"])) for r in ho}
    tr_all = [r for r in out if r["conv"] not in held]
    tr = [r for r in tr_all if " ".join(words(r.get("full") or r["heard"])) not in how]
    bad["train turn also held out"] = len(tr_all) - len(tr)
    # pilot cap: whole training conversations, in the shuffled order, up to --max examples in all
    if a.max:
        keep, n = set(), len(ho)
        for c in cs[len(held):]:
            k = sum(r["conv"] == c for r in tr)
            if n + k > a.max:
                break
            keep.add(c)
            n += k
        bad["over the pilot cap (kept in raw/)"] = sum(r["conv"] not in keep for r in tr)
        tr = [r for r in tr if r["conv"] in keep]
    if a.bc_share:  # "say nothing" pauses thinned (stable hash) until sounds are --bc-share of the pauses, per split
        def thin(rs):
            bc = sum(r["mode"] == "pause" and bool(r["bc"]) for r in rs)
            none = sorted((r for r in rs if r["mode"] == "pause" and not r["bc"]), key=lambda r: r["id"][-6:])
            keep = {r["id"] for r in none[:round(bc * (1 - a.bc_share) / a.bc_share)]}
            bad["pause thinned (bc share)"] = bad.get("pause thinned (bc share)", 0) + len(none) - len(keep)
            return [r for r in rs if not (r["mode"] == "pause" and not r["bc"]) or r["id"] in keep]
        tr, ho = thin(tr), thin(ho)
    trw = {" ".join(words(r.get("full") or r["heard"])) for r in tr}
    leak = [r["id"] for r in ho if " ".join(words(r.get("full") or r["heard"])) in trw]
    for name, rs in (("train", tr), ("heldout", ho)):
        with open(DATA / f"{name}.jsonl", "w") as f:
            for r in rs:
                f.write(json.dumps({k: v for k, v in r.items()}) + "\n")

    def dist(rs):
        c = {}
        for r in rs:
            k = r["cls"] if r["mode"] == "turn" else ("pause:bc" if r["bc"] else "pause:none")
            c[k] = c.get(k, 0) + 1
        return c
    stats = {"conversations": len(cs), "train_conversations": len({r["conv"] for r in tr}), "heldout_conversations": sorted(held), "examples": len(out), "train": len(tr),
             "heldout": len(ho), "train_dist": dist(tr), "heldout_dist": dist(ho), "dropped": bad,
             "leak_same_utterance": leak, "src": {s: sum(r["src"] == s for r in out) for s in ("owner-seed", "sim-seed", "generated")},
             "emotes": sum(r.get("emote", "none") != "none" for r in out if r["mode"] == "turn"),
             "gen_cost_usd": round(sum(json.load(open(f)).get("cost_usd", 0) for f in (DATA / "raw").glob("c*.json")), 2)}
    (DATA / "stats.json").write_text(json.dumps(stats, indent=1))
    print(json.dumps(stats, indent=1))


def cmd_remit(a) -> None:
    """tools/sim/scenarios/front-remit.yaml (never a seed) in the prefiller's format, with remit_bench's live background:
    an independent check of the route (data/remit.jsonl; targets are the route only)."""
    sys.path.insert(0, str(ROOT / "research"))
    import remit_bench as rb
    bg = {"name": rb.NAME, "body": rb.BODY, "cards": "\n".join(cards()), "persona": rb.PERSONA, "rules": [], "facts": rb.FACTS,
          "known": "", "said": []}
    rows = []
    for i, t in enumerate(yaml.safe_load(open(REPO / "tools/sim/scenarios/front-remit.yaml"))["turns"]):
        if t.get("front") not in ("self", "handoff"):
            continue
        cls = "SELF" if t["front"] == "self" else "AGENT"
        r = {"id": f"remit-{i:02d}", "conv": "remit", "turn": i, "mode": "turn", "heard": t["heard"], "cls": cls, "topic": "",
             "line": "", "bc": None, "bg": bg, "convo": [], "remit": t.get("remit", "")}
        r["prompt"], r["target"] = fmt.user(bg, [], "turn", t["heard"]), cls
        rows.append(r)
    (DATA / "remit.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    print(f"remit: {len(rows)} lines ({sum(r['cls'] == 'SELF' for r in rows)} SELF)")


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("seeds")
    s.add_argument("--owner", default="")
    g = sub.add_parser("gen")
    g.add_argument("--n", type=int, default=60)
    g.add_argument("--jobs", type=int, default=6)
    g.add_argument("--only", default="")
    sub.add_parser("remit")
    e = sub.add_parser("explode")
    e.add_argument("--max", type=int, default=500, help="pilot cap on examples, train + held-out (0: all)")
    e.add_argument("--bc-share", type=float, default=0.0, help="thin the say-nothing pauses to this share of sounds (0: as written)")
    a = ap.parse_args()
    {"seeds": cmd_seeds, "gen": cmd_gen, "explode": cmd_explode, "remit": cmd_remit}[a.cmd](a)


if __name__ == "__main__":
    main()
