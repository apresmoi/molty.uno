"""The box that went silent (live 2026-11-29 00:55): a cancel too late, an envelope on no audio, a session that broke;
and two misfires: a rule with no body, a remark about Molty itself handed to the agent."""

import asyncio
import logging

from test_fake_replay import converse, said
from test_realtime import silence, speech

from molty_voice import brief, cues, manners
from molty_voice.fake_realtime import FakeRealtime


def test_the_envelope_places_words_with_no_audio_under_them_without_failing():
    a = cues.Aligner()
    a.text(["Okay,", "your", "audio", "cut,", "let", "me", "check."], final=True)
    a.finish()
    starts = [w for w, _ in a.step()]  # (live: IndexError on an empty envelope: the provider reader died)
    assert starts == sorted(starts)


async def _listen(relay, sid, ms=600, end=False):
    await relay.send({"t": "stt.start", "id": sid, "rate": 16000, "front": True})
    await relay.mic(sid, speech(ms) + (b"" if end else silence(800)))
    if end:
        await relay.send({"t": "stt.end", "id": sid})  # Molty's window (or a tap) ended it, not the model
    await relay.until(lambda: any(m.get("stt") == sid for m in relay.of("front.reply"))
                      and relay.of("tts.end", id=[m for m in relay.of("front.reply") if m.get("stt") == sid][0]["id"]), 10)


def test_a_late_cancel_is_nothing_and_a_broken_session_reopens_at_the_next_turn(caplog):
    async def flow(relay, fake):
        await _listen(relay, "s1")
        await relay.send({"t": "stt.start", "id": "s2", "rate": 16000, "front": True})
        await asyncio.sleep(0.2)
        n = len(fake.sessions)
        await fake.drop()  # the provider ends the session (live: the box stayed up, silent)
        await relay.until(lambda: relay.of("front.session", state="closed"), 5)
        await _listen(relay, "s3")
        assert len(fake.sessions) == n + 1  # a new session at the next turn

    async def go():
        async with FakeRealtime(transcript="hey molty, how is it going?") as fake:
            return await converse(fake, lambda relay: flow(relay, fake)), fake

    with caplog.at_level(logging.INFO, logger="molty_voice"):
        relay, fake = asyncio.run(go())
    warns = [r.getMessage() for r in caplog.records if r.levelno >= logging.WARNING and "voice session broke" in r.getMessage()]
    assert len(warns) == 1 and "a new one opens at the next turn" in warns[0]
    assert len(said(relay)) == 2 and all(said(relay))  # both turns answered


def test_response_cancel_not_active_is_benign():
    from molty_voice.config import Config
    from molty_voice.realtime import RealtimeFront, _Speech

    async def go():
        f = RealtimeFront(Config(realtime_key="k" * 20, realtime_align="energy"), lambda m: asyncio.sleep(0), lambda b: asyncio.sleep(0))
        f._creating = s = _Speech(sid="f1", kind="reply")
        await f._on_error({"type": "invalid_request_error", "code": "response_cancel_not_active", "message": "Cancellation failed: no active response found"})
        return f, s

    f, s = asyncio.run(go())
    assert f._creating is s and not f.last_error and not f.fatal  # nothing failed, nothing closed


def test_a_rule_with_no_body_is_asked_about_never_saved():
    async def go():
        async with FakeRealtime(transcript="Ok, from now on...") as fake:
            return await converse(fake, lambda relay: _listen(relay, "s1"))

    relay = asyncio.run(go())
    assert said(relay) == [manners.ASK_BODY] and not relay.of("front.manners")


def test_a_turn_molty_ended_waits_for_the_words_and_a_remark_about_molty_is_the_talkers():
    heard = "You should be smarter, like you should realize that my audio cut or not, right?"
    assert brief.about_molty(heard) and brief.about_molty("you're repeating yourself") and not brief.about_molty("what is on my calendar?")

    async def go():
        async with FakeRealtime(transcript=heard, script=[{"heard": heard, "said": "Fair, I'll catch that next time.", "handoff": False}]) as fake:
            return await converse(fake, lambda relay: _listen(relay, "s1", 2000, end=True)), fake

    relay, fake = asyncio.run(go())
    assert said(relay) == ["Fair, I'll catch that next time."] and not relay.of("tts.end", wait=True)  # the talker's, not handed off
    assert sum(s["cancels"] for s in fake.sessions) == 0  # no reply started early and thrown away: it waited for the words
