"""MIND.md 4, the astro example: the talker asks the person's birthday once, keeps it (front:known), and shows their
chart itself with the astro skill's own script, the scenes through the relay (front.show), one line from the card."""

import asyncio
import shutil

import pytest
from test_fake_replay import converse, said
from test_realtime import silence, speech

from molty_voice import brief, chart, known
from molty_voice.fake_realtime import FakeRealtime

CARD = ("Astro: the real sky drawn on Molty's screen, computed by the agent's machine.\n"
        "- Your own chart, from your birthday, a date only, no houses or ascendant (\"show me my chart\"): your planets the day you were born.")


def test_dates_the_known_text_and_what_is_never_kept():
    assert [known.date_in(x) for x in ("June 3rd, 1990", "3 June 1990", "the 3rd of June 1990", "1990-06-03", "Jun. 3 1990")] == ["1990-06-03"] * 4 + ["1990-06-03"]
    assert [known.date_in(x) for x in ("June 3rd", "June 31st, 1990", "June 3rd, 2990", "what does Mars in Leo mean?")] == [None] * 4
    assert known.tells_birthday("my birthday is June 3rd, 1990") == "1990-06-03" and known.tells_birthday("June 3rd, 1990") is None
    k = known.put("Name: Juan.", "Birthday", "1990-06-03")
    assert k == "Name: Juan.\nBirthday: 1990-06-03." and known.birthday(k) == "1990-06-03"
    assert known.put(k, "Birthday", "1991-01-02").count("Birthday") == 1  # replaced, never twice
    assert len(known.put("\n".join(f"Fact {i}: {'x' * 40}." for i in range(20)), "Birthday", "1990-06-03")) <= known.KNOWN_MAX
    for secret in ("my Wi-Fi password is hunter22", "sk-abcdef0123456789", "token ghp_abcdefghijklmnopqrstuvwxyz0123"):
        assert known.looks_secret(secret) and known.put(k, "Note", secret) == k
    assert not known.looks_secret(k)
    assert known.saved("1990-06-03") == "June 3rd, 1990: saved." and known.spoken("2001-11-12") == "November 12th, 2001"


def test_the_chart_request_the_cards_line_and_the_decision():
    assert chart.asks("show me my chart") and chart.asks("can you show me my chart again?") and chart.asks("pull up my birth chart")
    assert not chart.asks("what does my chart say about love?") and not chart.asks("what does Mars in Leo mean this month?")
    assert chart.card_line(CARD) == "your planets the day you were born." and chart.card_line("Astro: the sky.") is None
    assert chart.line("June 3rd, 1990", "your planets the day you were born.", saved=True) == "June 3rd, 1990: saved. Your planets the day you were born."
    assert brief.decision("KNOW", "my birthday is June 3rd 1990") == ("know", "")
    assert brief.decision("AGENT: Mars in Leo", "what does Mars in Leo mean this month?") == ("agent", "Mars in Leo")
    assert "KNOWN: Birthday: 1990-06-03." in brief.classify_input("Dude", "", "", [], [], "hi", "", "Birthday: 1990-06-03.")
    assert "Birthday: 1990-06-03." in brief.talker("Dude", "", "", [], known="Birthday: 1990-06-03.")


@pytest.mark.skipif(not shutil.which("node"), reason="the astro skill's script needs node")
def test_the_skills_own_script_computes_the_scenes():
    cmds, why = asyncio.run(chart.scenes(chart.skills_dir(""), "1990-06-03"))
    assert why == "" and [c["name"] for c in cmds] == ["scene.play"]
    a = cmds[0]["args"]
    assert (a["pkg"], a["layout"]) == ("astrology", "chart") and len(a["params"]["bodies"]) == 10


async def _turn(relay, sid, shown=None):
    """One turn; a front.show the box sends is answered `shown` ({ok: true} or {ok: false, error})."""
    n = len(relay.of("front.show"))
    await relay.send({"t": "stt.start", "id": sid, "rate": 16000, "front": True})
    await relay.mic(sid, speech(600) + silence(800))
    reply = lambda: [m for m in relay.of("front.reply") if m.get("stt") == sid]  # noqa: E731
    if shown is not None:
        await relay.until(lambda: len(relay.of("front.show")) > n, 10)
        await relay.send({"t": "front.shown", "id": relay.of("front.show")[-1]["id"], **shown})
    await relay.until(lambda: reply() and relay.of("tts.end", id=reply()[0]["id"]), 10)


def _talk(turns, flow):
    async def go():
        script = [{"heard": h, "said": "Okay!", "handoff": False} for h in turns]
        async with FakeRealtime(script=script) as fake:
            return await converse(fake, flow)
    return asyncio.run(go())


@pytest.mark.skipif(not shutil.which("node"), reason="the astro skill's script needs node")
def test_my_chart_asks_the_birthday_once_keeps_it_and_shows_the_chart_with_the_cards_line():
    async def flow(relay):
        await relay.send({"t": "front.context", "text": CARD, "cards": True})
        await _turn(relay, "s1")  # show me my chart: no birthday yet
        await _turn(relay, "s2", shown={"ok": True})  # June 3rd, 1990
        await _turn(relay, "s3", shown={"ok": True})  # again: known now, shown at once

    relay = _talk(["show me my chart", "June 3rd, 1990", "can you show me my chart again?"], flow)
    assert said(relay) == [known.ASK_BIRTHDAY, "June 3rd, 1990: saved. Your planets the day you were born.",
                           "June 3rd, 1990: your planets the day you were born."]
    assert relay.of("front.known") == [{"t": "front.known", "text": "Birthday: 1990-06-03.", "added": "Birthday: 1990-06-03."}]
    shows = relay.of("front.show")
    assert len(shows) == 2 and all([c["name"] for c in s["cmds"]] == ["scene.play"] and s["cmds"][0]["args"]["layout"] == "chart" for s in shows)
    assert not relay.of("tts.end", wait=True)  # the talker's own, never the agent's


@pytest.mark.skipif(not shutil.which("node"), reason="the astro skill's script needs node")
def test_a_chart_the_relay_cannot_show_is_the_agents_turn_and_a_secret_is_never_known():
    async def flow(relay):
        await relay.send({"t": "front.context", "text": CARD, "cards": True})
        await relay.send({"t": "front.known", "text": "Birthday: 1990-06-03."})
        await _turn(relay, "s1", shown={"ok": False, "error": "not_installed"})
        await relay.send({"t": "front.known", "text": "Wi-Fi password: hunter22"})
        await _turn(relay, "s2")  # nothing known any more: the birthday is asked

    relay = _talk(["show me my chart", "show me my chart"], flow)
    first = relay.of("front.reply")[0]["id"]
    assert relay.of("tts.end", id=first)[0].get("wait") is True  # handed off with a holding line: the agent installs it
    assert said(relay)[-1] == known.ASK_BIRTHDAY


def test_without_the_cards_offer_my_chart_is_never_the_talkers():
    async def flow(relay):
        await relay.send({"t": "front.known", "text": "Birthday: 1990-06-03."})
        await _turn(relay, "s1")

    relay = _talk(["show me my chart"], flow)
    assert not relay.of("front.show") and known.ASK_BIRTHDAY not in said(relay)
