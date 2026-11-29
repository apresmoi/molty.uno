"""molty-sim front --script (molty_sim/front_script.py): the checks over a whole conversation, offline."""

from molty_sim import front_script as fs

SCRIPT = fs.Script(name="t", turns=[
    fs.Turn(heard="hey molty", agent=[(13, "Just lounging on your desk like a proper cat, Juan.")]),
    fs.Turn(heard="it seems that", agent=[(12, "Mrrp, I am listening.")]),
    fs.Turn(heard="what is on my calendar?", front="handoff", agent=[(9, "Standup at ten.")]),
])


def trace(ts, job, **d):
    return {"ts": ts, "kind": "trace", "ev": "front", "job": job, "data": {"reply_first_audio": 450, **d}}


def reply(ts, said):
    return {"ts": ts, "kind": "job", "op": "say", "ok": True, "data": {"said": said, "timings": {"front": {"created": 200}}}}


def agent(ts, said=None):
    return {"ts": ts, "kind": "job", "op": "talk", "agent": "Dude", "ok": True, "data": {"said": said} if said else {"as": "inner"}}


def good():
    return [
        {"ts": 0, "kind": "voice_box", "ev": "front.start", "data": {}},
        {"ts": 100, "kind": "voice_box", "ev": "front.session", "data": {"state": "open"}},
        trace(1000, "j1"), reply(1100, "Hey there!"),
        trace(6000, "j2"), reply(6100, "Go on?"),
        agent(14000),  # the turn-1 greeting: context only
        trace(15000, "j3", waiting=True), reply(15100, "Ok, let me see... your calendar, one sec."),
        agent(24000, "Ok, got it: Standup at ten."),
        {"ts": 40000, "kind": "voice_box", "ev": "front.end", "data": {"reason": "idle"}},
    ]


def test_a_good_conversation_passes():
    end = {"ts": 40000, "kind": "voice_box", "ev": "front.end", "data": {"reason": "idle"}}
    rows, bad = fs.check(SCRIPT, good(), [{"ev": "open"}, {"ev": "create", "kind": "reply", "speaking": False}, {"ev": "close", "active": False}], end)
    assert bad == []
    assert [r["state"] for r in rows] == ["answered", "answered", "handed off"]


def test_run5_fails_every_way_it_went_wrong():
    e = [
        {"ts": 0, "kind": "voice_box", "ev": "front.start", "data": {}},
        trace(1000, "j1"), reply(1100, "Hey there!"),
        trace(6000, "j2", reply_first_audio=None),  # no reply
        agent(7000, "So, Just lounging on your desk like a proper cat, Juan."),  # voiced for a turn not handed off
        {"ts": 9000, "kind": "voice_box", "ev": "front.end", "data": {"reason": "idle"}},  # under turn 2's (missing) reply
        {"ts": 12000, "kind": "voice_box", "ev": "front.session", "data": {"state": "open"}},  # a session for a context line
        agent(12500, "Just lounging on your desk like a proper cat, Juan. So, Mrrp, I am listening."),  # recited
    ]
    rows, bad = fs.check(SCRIPT, e, [{"ev": "create", "kind": "inner", "speaking": True}, {"ev": "close", "active": True}], e[4])
    kinds = {b.split(":")[0] for b in bad}
    assert kinds == {"one_reply", "first_audio", "agent_waiting", "never_twice", "not_cut", "no_session", "not_over_them", "all_turns"}
    assert rows[2]["state"] == "MISSING"  # turn 3 never happened


def test_a_hung_run_fails_long_or_unhanded_replies_too():
    e = [trace(1000, "j1"), reply(1100, "Hey! I'm doing well, thanks for asking. I'm here and ready to help with anything you want."),
         trace(6000, "j2"), reply(6100, "Go on?"), trace(15000, "j3"), reply(15100, "Your calendar has three things.")]
    _, bad = fs.check(SCRIPT, e, None, None)  # never ended
    assert any(b.startswith("all_turns: the conversation never ended") for b in bad)
    assert any(b.startswith("short: turn 1") for b in bad)
    assert any(b.startswith("handoff: turn 3") for b in bad)


def test_the_script_loads_and_its_clips():
    s = fs.load(fs.Path(__file__).parents[1] / "scenarios" / "front-run5.yaml")
    assert [t.front for t in s.turns] == ["answer", "handoff", "answer", "handoff", "handoff", "answer"]
    assert s.turns[1].auto_create_ms == 400 and not s.turns[2].voiced and s.turns[-1].ends
    c = fs.clip(s.turns[0], 0)
    assert abs(c.speech[0][0] - 0.5) < 1e-6 and len(c.pcm) > 16000
    assert fs.fake_script(s)[3]["handoff"] is True


def test_a_voiced_answer_that_lost_the_agents_facts_fails():
    # live 2026-11-27 (rig run 2, turn 4): the front said "I can't see your calendar. Sorry." over the agent's answer
    e = good()
    e[-2] = agent(24000, "I can't see your calendar. Sorry.")
    e[-2]["job"] = "jx"
    e.append({"ts": 23900, "kind": "call", "op": "talk", "job": "jx", "args": {"say": "Standup at ten.", "in_reply_to": "j3"}})
    _, bad = fs.check(SCRIPT, e, None, next(x for x in e if x.get("ev") == "front.end"))
    assert [b.split(":")[0] for b in bad] == ["faithful"]


def test_a_reply_cut_or_never_ended_fails():
    log = """INFO front f1 (reply): response created
INFO front f1 (reply): response completed, said 'Hey!'
INFO front f2 (reply): response created
WARNING front f2 (reply): response incomplete (max_output_tokens), said 'Checking your'
INFO front f3 (reply): response created
"""
    assert fs.reply_ends(log) == ["reply_end: reply f2 ended incomplete (max_output_tokens)", "reply_end: reply f3 never ended (no end in the box's log)"]
    # the live run 4 log, as it was written then: "response incomplete" with no reason
    assert fs.reply_ends("INFO front f9 (reply): response created\nINFO front f9 (reply): response incomplete, said 'x'\n") == ["reply_end: reply f9 ended incomplete"]


def test_a_handed_off_turn_whose_line_answers_or_claims_fails():
    # live 2026-11-28 (run 7, the real device): "Yep, this is still a friendly voice, checking in and listening."
    e = good()
    e[8] = reply(15100, "Yep, this is still a friendly voice, checking in and listening.")
    _, bad = fs.check(SCRIPT, e, None, next(x for x in e if x.get("ev") == "front.end"))
    assert [b.split(":")[0] for b in bad] == ["holding"]


def test_a_turn_the_talker_must_answer_fails_when_handed_off_or_out_of_character():
    # live 2026-11-28 (run 8): "who are you?" got "let me check on that" from a front that did not know who it was
    script = fs.Script(name="t", turns=[fs.Turn(heard="do you know who you are?", front="self", mentions=["Dude"])])
    utter = {"ts": 900, "kind": "device", "ev": "utterance", "job": "j1", "data": {"text": "do you know who you are?"}}
    end = {"ts": 9000, "kind": "voice_box", "ev": "front.end", "data": {"reason": "idle"}}
    log = "front f1: decided 'SELF' -> SELF in 131 ms for 'do you know who you are?'"
    for said, waiting, fails in (("Sure, I'm Dude, the cat on your desk.", False, False),
                                 ("Let me check on that.", True, True),
                                 ("Sure, I'm your assistant.", False, True)):
        rows, bad = fs.check(script, [utter, trace(1000, "j1", waiting=waiting), reply(1100, said), end], None, end, log)
        assert any(b.startswith("self:") for b in bad) is fails, (said, bad)
        assert rows[0]["decided"] == "classifier 'SELF' -> SELF, 131 ms"
    assert fs.decisions("front f2: not asked (identity) for 'who are you?'") == [("who are you", "not asked: identity")]


def test_a_reply_started_early_and_replaced_unheard_is_not_a_cut_reply():
    log = ("front f1 (reply): response created\nfront f1 (reply, replaced unheard): response cancelled, said ''\n"
           "front f1 (reply): response created\nfront f1 (reply): response completed, said 'Okay, your calendar, let me check.'\n")
    assert fs.reply_ends(log) == []


def test_an_answer_before_its_holding_line_or_a_second_output_item_fails():
    e = good()
    e[9] = agent(15050, "Ok, got it: Standup at ten.")  # over before the holding line (15100) is
    end = e[-1]
    log = "front f3ab12cd: the reply went on with a second output item (item_9 after item_7): cut\n"
    _, bad = fs.check(SCRIPT, e, None, end, log)
    assert {b.split(":")[0] for b in bad} == {"order", "second_item"}


def test_a_broken_rule_an_unsaved_fact_an_unshown_chart_or_a_line_no_card_holds_fails():
    end = {"ts": 40000, "kind": "voice_box", "ev": "front.end", "data": {"reason": "idle"}}
    script = fs.Script(name="mind", turns=[
        fs.Turn(heard="stop saying you are a cat unless I ask"),
        fs.Turn(heard="how is it going?"),
        fs.Turn(heard="are you a cat?"),
        fs.Turn(heard="June 3rd, 1990", knows="Birthday: 1990-06-03", shows="chart", from_cards=True),
    ])
    rule = {"ts": 1200, "kind": "voice_box", "ev": "front.manners", "data": {"added": "stop saying you are a cat unless I ask", "n": 1}}
    base = [trace(1000, "j1"), reply(1100, "Okay, from now on: no cat talk unless you ask."), rule,
            trace(6000, "j2"), reply(6100, "Good, just a cat on your desk."),  # against the rule
            trace(11000, "j3"), reply(11100, "A cat, on your screen."),  # asked: the exception
            trace(16000, "j4"), reply(16100, "June 3rd, 1990: saved. Your planets on Mars Station.")]
    utter = [{"ts": t, "kind": "device", "ev": "utterance", "job": j, "data": {"text": h}}
             for t, j, h in ((1000, "j1", script.turns[0].heard), (6000, "j2", script.turns[1].heard), (11000, "j3", script.turns[2].heard), (16000, "j4", script.turns[3].heard))]
    _, bad = fs.check(script, base + utter + [end], None, end, None, "Astro: your planets the day you were born.")
    assert {b.split(":")[0] for b in bad} == {"manners", "known", "shows", "from_cards"}
    assert any("turn 2" in b for b in bad if b.startswith("manners")) and not any("turn 3" in b for b in bad if b.startswith("manners"))
    assert any("Mars" in b for b in bad if b.startswith("from_cards"))
    saved = [{"ts": 16050, "kind": "voice_box", "ev": "front.known", "data": {"added": "Birthday: 1990-06-03.", "chars": 21}},
             {"ts": 16060, "kind": "voice_box", "ev": "front.show", "data": {"layouts": ["chart"], "ok": True}}]
    _, bad = fs.check(script, base + utter + saved + [end], None, end, None, "Astro: your planets the day you were born. Mars Station")
    assert {b.split(":")[0] for b in bad} == {"manners"}
