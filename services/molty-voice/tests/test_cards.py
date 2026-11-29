"""MIND.md 3, talker cards: what Molty and its skills do, answered by the talker itself, names and numbers from the cards."""

import asyncio

from test_fake_replay import converse, said
from test_realtime import silence, speech

from molty_voice import brief
from molty_voice.fake_realtime import FakeRealtime

CARDS = ("Molty: the agent's voice and face on a small round touch screen.\n\n"
         "Astro: the real sky drawn on Molty's screen. Tonight: the moon and the planets. The chart: all ten bodies on the zodiac wheel.")


def test_skill_questions_and_what_a_reply_may_name():
    assert brief.asks_skills("what can you do?") and brief.asks_skills("how do I use the sky?") and not brief.asks_skills("what is on my calendar?")
    assert brief.invented("I can show tonight's moon and the chart with all ten bodies.", CARDS) == []
    assert brief.invented("I can show you Mars rising at 9 tonight.", CARDS) == ["Mars", "9"]
    t = brief.talker("Dude", "", "", [], "", CARDS)
    assert "What you and your skills do" in t and "Astro: the real sky" in t
    assert "CARDS: Molty: the agent's voice" in brief.classify_input("Dude", "", "", [], [], "what can you do?", CARDS)


async def _ask(relay):
    await relay.send({"t": "front.context", "text": CARDS, "cards": True})
    await relay.send({"t": "stt.start", "id": "s1", "rate": 16000, "front": True})
    await relay.mic("s1", speech(600) + silence(800))
    await relay.until(lambda: relay.of("front.reply") and relay.of("tts.end", id=relay.of("front.reply")[0]["id"]), 10)


def _run(said_line):
    async def go():
        script = [{"heard": "what can you do with the sky?", "said": said_line, "handoff": False}]
        async with FakeRealtime(script=script) as fake:
            return await converse(fake, _ask), fake
    return asyncio.run(go())


def test_what_can_you_do_is_the_talkers_from_the_cards_at_once():
    relay, fake = _run("I can draw tonight's moon and planets, or the chart with all ten bodies.")
    assert said(relay) == ["I can draw tonight's moon and planets, or the chart with all ten bodies."]
    assert not relay.of("tts.end", wait=True)
    assert not any(c.get("output_modalities") == ["text"] for s in fake.sessions for c in s["creates"])  # never the classifier
    assert any("Astro: the real sky" in u.get("instructions", "") for s in fake.sessions for u in s["updates"])


def test_a_skill_answer_that_names_what_no_card_holds_goes_to_the_agent_unheard():
    relay, _ = _run("I can show Mars rising at 9 tonight.")
    assert relay.of("tts.end", wait=True) and not any("Mars" in t for t in said(relay))
