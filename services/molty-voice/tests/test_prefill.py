"""The prefill brain's prompt (the format the models were trained on) and its output read defensively."""

from molty_voice import prefill

BG = prefill.context("Dude", "I'm Dude, a lavender cat.", "Now: looking up open positions.", ["Standup at ten."],
                     [("hi", "Hey!")], "cat: a lavender cat", "(the sky card)", "Birthday: 1995-11-02.", ["be shorter"])


def test_prompt_is_the_trained_format_in_its_order():
    p = prefill.prompt(BG, "turn", "what are you doing?")
    assert p == ("WHO: Dude\nBODY: cat: a lavender cat\nCARDS: (the sky card)\nPERSONA: I'm Dude, a lavender cat.\n"
                 "RULES: be shorter\nFACTS: Now: looking up open positions.\nKNOWN: Birthday: 1995-11-02.\n"
                 "SAID: Standup at ten.\nCONVERSATION:\nPerson: hi\nMolty: Hey!\nMODE: turn\nTHE PERSON NOW: what are you doing?")
    assert prefill.prompt(BG, "pause", "so I was").endswith("\nMODE: pause\nTHE PERSON NOW: so I was")


def test_prompt_gives_the_agents_facts_only_when_asked_what_it_is_doing():
    assert "FACTS: (none)" in prefill.prompt(BG, "turn", "what's up?")
    assert "FACTS: Now: looking up" in prefill.prompt(BG, "turn", "what are you doing right now?")


def test_prompt_with_no_background_is_still_whole():
    p = prefill.prompt(None, "turn", "hello")
    assert p.startswith("WHO: (unknown)\nBODY: (none)\n") and "CONVERSATION:\n(none)\n" in p and p.endswith("THE PERSON NOW: hello")
    assert prefill.prompt({"convo": [["a", "b"]] * 6}, "turn", "x").count("Person: a") == 4  # the last 4 turns


def test_parse_reads_the_decision_and_its_line_and_a_broken_one_is_the_agents():
    p = prefill.parse("turn", "<think>\n\n</think>\n\nSELF\nNot much, just [happy] here.")
    assert (p["ok"], p["cls"], p["line"], prefill.head(p)) == (True, "SELF", "Not much, just [happy] here.", "SELF")
    p = prefill.parse("turn", "AGENT: the weather\nLet me look at the weather. [working]")
    assert prefill.head(p) == "AGENT: the weather"
    for bad in ("", "Sure! Here you go.", "MAYBE\nhi"):
        assert prefill.head(prefill.parse("turn", bad)) == "AGENT"
    assert prefill.head(prefill.parse("turn", "RULE")) == "RULE" and prefill.parse("turn", "KNOW")["line"] == ""


def test_line_drops_cues_that_are_not_mollys_and_a_second_in_a_sentence():
    assert prefill.line("Oh nice [tilt] one. [happy] [nod]") == "Oh nice one. [happy]"
    assert prefill.line("Sure [Shake head] thing.") == "Sure [shake_head] thing."
    assert prefill.line("[happy]") == ""
    assert prefill.line("Let me look at your calendar. [working]") == "Let me look at your calendar. [working]"  # as trained


def test_line_cuts_a_long_answer_at_the_sentence():
    assert prefill.line("One. Two. Three.") == "One. Two."
    first = " ".join(["word"] * 20) + "."
    assert prefill.line(first + " And then six more words here now.") == first  # 26 words: the second sentence goes
    long = " ".join(f"w{i}" for i in range(40)) + "."
    assert prefill.line(long) == " ".join(f"w{i}" for i in range(25)) + "."  # one sentence too long: cut at the word
    assert prefill.line("Okay, [nod] " + " ".join(["so"] * 30)).count(" ") == 25  # cues are not words


def test_marks_place_each_cue_on_its_spoken_word():
    assert prefill.marks("Oh [surprised] wow. Let me look. [working]") == [[1, "surprised"], [5, "working"]]
    assert prefill.marks("No cues.") == []


def test_a_pause_is_silence_unless_a_clean_short_sound():
    assert prefill.sound(prefill.parse("pause", "-")) == ""
    assert prefill.sound(prefill.parse("pause", "")) == ""
    assert prefill.sound(prefill.parse("pause", "BC: Mhm.")) == "mhm"
    assert prefill.sound(prefill.parse("pause", "BC: oh no")) == "oh no"
    assert prefill.sound(prefill.parse("pause", "BC: dentist")) == "dentist"  # one key word of theirs
    assert prefill.sound(prefill.parse("pause", "BC: yeah")) == "yeah"
    assert prefill.sound(prefill.parse("pause", "BC: yeah"), {"yeah"}) == ""  # their standing rule bans it
    for bad in ("Well, I think you should", "BC: that is so very cool", "BC: [happy]", "BC: 42"):
        assert prefill.sound(prefill.parse("pause", bad)) == "", bad


def test_ask_sends_the_trained_system_and_reads_the_answer():
    class LLM:
        def chat(self, system, user, n, prefix=""):
            self.got = (system, user, n)
            return "AGENT: the weather\nLet me look.", 7

    llm = LLM()
    p, ms = prefill.ask(llm, BG, "turn", "how is the weather")
    assert llm.got[0] == prefill.SYSTEM and llm.got[1] == prefill.prompt(BG, "turn", "how is the weather") and llm.got[2] == 64
    assert (p["cls"], p["topic"], p["out"], ms) == ("AGENT", "the weather", "AGENT: the weather\nLet me look.", 7)
