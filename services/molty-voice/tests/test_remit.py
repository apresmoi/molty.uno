"""The talker's remit (LATENCY-MATRIX.md round 3): what Molty answers by itself, what goes to the agent."""

from pathlib import Path

import yaml

from molty_voice import brief

REMIT = Path(__file__).resolve().parents[3] / "tools" / "sim" / "scenarios" / "front-remit.yaml"


def _examples() -> dict[str, str]:
    return dict(ln.rsplit(" -> ", 1) for ln in brief.CLASSIFY.split("Examples:\n", 1)[1].splitlines())


def test_the_decision_keeps_everything_about_molty_itself_with_the_talker():
    c = brief.CLASSIFY
    for w in ("about the assistant itself", "mood", "body", "voice", "state right now", "lost words", "was slow", "is faster",
              "good job", "thanks", "praise", "small talk"):
        assert w in c, w
    ex = _examples()
    # live 2026-11-30: "it seems that you sometimes lose words" went to the agent after this very example said AGENT
    assert ex["it seems that you are speaking twice"] == "SELF"
    assert ex["you missed half of what I said"] == ex["why did you answer so late?"] == "SELF"


def test_the_decision_still_hands_off_facts_tools_memory_and_actions():
    c = brief.CLASSIFY
    for w in ("a request to do something", "facts about the world", "memory or the past", "the person's own data",
              "I don't know", "When unsure: AGENT"):
        assert w in c, w
    agent = [k for k, v in _examples().items() if v.startswith("AGENT")]
    selfs = [k for k, v in _examples().items() if v == "SELF"]
    assert len(agent) >= 7 and len(selfs) >= 7  # balanced: a long SELF list alone made the 1.7B say SELF to errands


def test_no_scored_line_is_one_of_the_prompts_examples():
    ex = {k.lower().rstrip("?.!") for k in _examples()}
    turns = yaml.safe_load(REMIT.read_text())["turns"]
    assert sum(t["front"] == "self" for t in turns) >= 12 and sum(t["front"] == "handoff" for t in turns) >= 6
    assert not [t["heard"] for t in turns if t["heard"].lower().rstrip("?.!") in ex]


def test_the_talker_owns_remarks_about_itself_and_leaves_facts_to_the_agent():
    t = brief.talker("Dude", "", "", [], "cat: an orange tabby")
    line = next(x for x in t.split("\n") if x.startswith("Yours to answer"))
    for w in ("who and what you are", "your mood", "your voice", "small talk", "thanks", "you lost words", "were slow",
              "own it in a few words", "never promise a fix", "never begin with \"I don't know\"", "Facts, their data, memory and actions are for Dude's slow thinking"):
        assert w in line, w
    assert "unless they ask what or where you are" in t  # the body rule stands
    assert t.split("\n")[0].startswith("You are Dude, talking with the person")


def test_feedback_about_molty_is_the_talkers_by_its_words():
    for h in ("You keep jumping in before I finish my sentence.", "Yeah, it seems that you sometimes lose words, like",
              "You were really slow on that last one.", "you are faster today", "you missed my words"):
        assert brief.about_molty(h), h
    for h in ("What did you miss in the build?", "Why is the build slow today?", "what was the last thing I said before?"):
        assert not brief.about_molty(h), h


def test_the_talker_never_takes_the_agents_doings_as_its_own():
    # live 2026-11-30 20:22: "What's up, Molty? Can you speak correctly...?" -> "I'm doing fine. I'm looking up open positions."
    t = brief.talker("Dude", "I live in his desk as a lavender cat.", "Looked up open positions (Saturday).", [])
    assert "never claim an activity, a plan or a fact that is not written here or in their words" in t
    assert "\"What's up\" or \"how are you\": your own state" in t and "never what Dude has been doing unless they ask" in t
    facts = next(x for x in t.split("\n") if x.startswith("Fresh facts:"))
    for w in ("about Dude, the slow agent", "hours or days old", "never your own doing now", "as what Dude did", "sounds dated"):
        assert w in facts, w
    assert facts.endswith("Looked up open positions (Saturday).")
    persona = next(x for x in t.split("\n") if x.startswith("Who Dude is"))
    assert "never recite it, never take your body or doings from it" in persona


def test_the_background_text_is_logged_at_debug_only(caplog):
    import asyncio
    import logging

    from test_fake_replay import converse

    from molty_voice.fake_realtime import FakeRealtime

    async def ask(relay):
        await relay.send({"t": "front.context", "text": "Looked up open positions (Saturday).", "facts": True})
        await relay.send({"t": "front.known", "text": "Birthday: 1990-06-03."})
        await relay.send({"t": "front.context", "text": "Mostly tidying notes.", "persona": True})
        await asyncio.sleep(0.5)  # (the box logs them as they come; no reply to wait for)

    async def go():
        async with FakeRealtime(script=[]) as fake:
            await converse(fake, ask)

    with caplog.at_level(logging.DEBUG, logger="molty_voice"):
        asyncio.run(go())
    debug = [r.getMessage() for r in caplog.records if r.levelno == logging.DEBUG]
    info = [r.getMessage() for r in caplog.records if r.levelno >= logging.INFO]
    assert any("fresh facts text: 'Looked up open positions (Saturday).'" in m for m in debug)
    assert any("persona text: 'Mostly tidying notes.'" in m for m in debug)
    assert any("fresh facts, 36 chars" in m for m in info)
    assert not [m for m in info if "open positions" in m or "tidying" in m or "1990" in m]


def test_what_it_is_doing_is_the_one_turn_the_talker_gets_the_agents_facts_for():
    for h in ("what are you doing?", "What have you been up to?", "what's Dude working on?", "what did you do today?", "are you busy?"):
        assert brief.asks_doings(h), h
    for h in ("What's up, Molty?", "how are you?", "What's up, Molty? Can you speak correctly?", "Do you know why you are faster?"):
        assert not brief.asks_doings(h), h

    import asyncio

    from test_realtime import _turn, run

    async def scenario(relay, fake, bridge):
        await relay.send({"t": "front.context", "text": "Dude", "name": True})
        await relay.send({"t": "front.context", "text": "Looked up open positions (Saturday).", "facts": True})
        await _turn(relay, "s1")

    for heard, facts in (("what have you been up to lately?", True), ("so how is it going with you?", False)):
        relay, fake, _ = asyncio.run(run(scenario, fake_kw={"transcript": heard, "classify": lambda h: "SELF"}))
        s = fake.sessions[0]
        assert all("open positions" not in u.get("instructions", "") for u in s["updates"]), heard
        talk = [c for c in s["creates"] if c.get("tool_choice") == "none" and "conversation" not in c]
        assert talk, heard
        assert ("open positions" in (talk[0].get("instructions") or "")) is facts, heard
