"""MIND.md 1, the persona: the talker is the agent by name; the body (the device's creature) only when asked."""

import asyncio

from test_fake_replay import converse, said
from test_realtime import silence, speech

from molty_voice import brief
from molty_voice.fake_realtime import FakeRealtime


def test_the_talker_leads_with_the_agents_name_never_the_body():
    t = brief.talker("Dude", "", "", [], "cat: an orange tabby")
    first = t.split("\n")[0]
    assert first.startswith("You are Dude, talking with the person") and not any(w in first.lower() for w in ("desk", "device", "screen", "molty"))
    assert "unless they ask what or where you are" in t  # every other turn: no body
    assert t.rstrip().endswith("Your body, only when they ask what or where you are: cat: an orange tabby")
    assert "Your body" not in brief.talker("Dude", "", "", [])  # none known: none said


def test_what_or_where_it_is_gets_the_body_who_it_is_gets_the_name():
    for q in ("what are you?", "where are you?", "are you a cat?", "what do you look like?", "what animal are you?"):
        assert brief.asks_body(q) and not brief.asks_identity(q, "Dude"), q
    for q in ("who are you?", "do you know who you are?", "what's your name?", "is this Dude?"):
        assert brief.asks_identity(q, "Dude") and not brief.asks_body(q), q
    assert brief.body_line("cat: an orange tabby") == "A cat, on your screen."
    assert brief.body_line("octopus", 1) == "I'm an octopus, on your screen."
    assert brief.body_line("") == "Right here, on your screen."
    assert all("cat" not in brief.identity_line("Dude", n) for n in range(3))


def test_the_box_answers_what_it_is_with_the_body_the_relay_told_it():
    async def ask(relay):
        await relay.send({"t": "front.context", "text": "cat: an orange tabby", "body": True})
        await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
        await relay.mic("s1", speech(600) + silence(800))
        await relay.until(lambda: relay.of("tts.end", id=(relay.of("front.reply") or [{}])[0].get("id")))

    async def go():
        async with FakeRealtime(transcript="are you a cat?") as fake:
            return await converse(fake, ask), fake

    relay, fake = asyncio.run(go())
    assert said(relay)[0] in (brief.body_line("cat", 0), brief.body_line("cat", 1))  # (its variants take turns)
    assert not relay.of("tts.end", wait=True)  # composed by the box, never handed off
    assert not any(c.get("output_modalities") == ["text"] for s in fake.sessions for c in s["creates"])  # nothing to decide
