"""MIND.md 2, manners memory: the person's standing rules, kept by the box and the relay, kept to on every line."""

import asyncio

from test_fake_replay import converse, said
from test_realtime import silence, speech

from molty_voice import brief, manners
from molty_voice.fake_realtime import FakeRealtime

CAT = "stop saying you are a cat unless I ask"


def test_a_rule_its_banned_words_its_exception_and_the_line_said_back():
    r = manners.parse(CAT)
    assert (r.banned, r.unless) == (["cat"], True)
    assert manners.parse("call me Juan").banned == [] and manners.is_rule("call me Juan") and manners.is_rule("from now on be shorter")
    assert not manners.is_rule("what is on my calendar?") and not manners.is_rule("what's up?")
    assert manners.confirm(CAT) == "Okay, from now on: I won't say I'm a cat unless you ask."
    assert manners.confirm("call me Juan") == "Okay, from now on: I'll call you Juan."
    assert manners.cut([CAT], "I'm a cat on your desk.", "what's up?") == "cat"
    assert manners.cut([CAT], "A cat, on your screen.", "are you a cat?") is None  # they asked: the exception
    assert manners.cut(["never say purr"], "Purr, hi.", "say purr") == "purr"  # no exception: never
    rules, dropped = manners.add([f"rule {i}" for i in range(12)], "call me Juan")
    assert len(rules) == 12 and rules[-1] == "call me Juan" and dropped == "rule 0"
    assert manners.remove(["call me Juan", CAT], "forget the rule about the cat") == (["call me Juan"], CAT)
    assert manners.remove(["call me Juan", CAT], "forget that rule") == (["call me Juan"], CAT)  # the newest
    assert brief.decision("RULE", "you can swear") == ("rule", "")


async def _turn(relay, sid="s1"):
    await relay.send({"t": "stt.start", "id": sid, "rate": 16000, "front": True})
    await relay.mic(sid, speech(600) + silence(800))
    await relay.until(lambda: any(m.get("stt") == sid for m in relay.of("front.reply")) and relay.of("tts.end", id=[m for m in relay.of("front.reply") if m.get("stt") == sid][0]["id"]))


def test_a_rule_said_is_kept_told_to_the_relay_confirmed_and_in_every_session():
    async def go():
        async with FakeRealtime(transcript=CAT) as fake:
            relay = await converse(fake, _turn)
            return relay, fake

    relay, fake = asyncio.run(go())
    assert said(relay) == ["Okay, from now on: I won't say I'm a cat unless you ask."]
    assert relay.of("front.manners")[-1] == {"t": "front.manners", "rules": [CAT], "added": CAT}
    assert CAT in fake.sessions[-1]["updates"][-1]["instructions"]  # the talker has it from now on


def test_the_talker_is_held_whole_and_cut_when_it_breaks_a_rule_and_an_agent_sentence_too():
    async def flow(relay):
        await relay.send({"t": "front.manners", "rules": [CAT]})
        await _turn(relay)
        await relay.send({"t": "tts", "id": "a1", "text": "I'm a cat on your desk. The standup is at ten.", "front": "inner", "turn": "s1"})
        await relay.until(lambda: relay.of("tts.end", id="a1"), 10)

    async def go():
        script = [{"heard": "what's up?", "said": "Not much, just a cat on your desk.", "handoff": False}]
        async with FakeRealtime(script=script) as fake:
            return await converse(fake, flow)

    relay = asyncio.run(go())
    reply = relay.of("front.reply")[0]["id"]
    assert relay.of("tts.end", id=reply)[0].get("wait") is True  # cut unheard: a holding line, the agent's turn
    assert not any("cat" in t.lower() for t in said(relay))  # never a word of it
    assert "The standup is at ten." in " ".join(said(relay))
