package uno.molty.android;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The stage 7 router reads the skills it may call from its system prompt, so a new skill is one line here and needs no
 * retraining. A skill is {@code name: form / form - what it does}; a form is words, {@code a|b} (pick one), {@code <slot>}
 * (one value, spaces as underscores) and {@code [...]} (optional). This builds the prompt prefix and the llama.cpp grammar
 * exactly as research/lab/talker/bulk/prompt7.py does (the router was trained and evaluated on that).
 */
final class RouterSkills {
    /** Molty's own skills, as the router was evaluated on them. */
    static final String[][] MOLTY = {
        {"astro", "tonight / chart [<date> <time> <place>] / eclipse",
            "the Moon and planets tonight; a zodiac chart (now, or for a birth); the next eclipse"},
        {"atlas", "orion|rigel|where|tonight", "the star atlas: Orion, its brightest star, where to look, what is up tonight"},
        {"rhythm", "samba|bossa-nova / slower / stop", "play a beat, slow it down, stop it"},
        {"waves", "[C|C#|D|Eb|E|F|F#|G|Ab|A|Bb|B] major|minor / stop",
            "play a chord (no note: major plays C major), switch the chord to major or minor, stop it"},
        {"screen", "clear", "clear the screen"},
        {"act", "nod", "nod"},
        {"mood", "happy", "look happy"},
    };

    private static final String HEAD =
        "You are Molty, a small friendly desk creature. Reply in the person's language. Output exactly one move. "
        + "Follow the brief for tone, known facts and allowed cues. "
        + "answer followed by a natural 2 to 6 word spoken answer: greetings, your name, simple facts or arithmetic. "
        + "tool followed by a skill and its arguments: when a listed skill does what the person asked. Write the arguments as the usage shows: "
        + "a|b pick one, [x] optional, <x> a value of one word with underscores for spaces (dates YYYY-MM-DD, times HH:MM in 24 hours, numbers as digits). "
        + "delegate: debugging, coding, multi-step work, recalling earlier details, anything no listed skill does, a skill missing a value it needs, or anything complex.\n"
        + "Skills:\n";
    private static final String TAIL = "\nExamples: 'who are you?' answer I'm Molty. 'cuanto es dos mas dos?' answer Son cuatro. "
        + "'why did my build fail?' delegate";

    static String system(String[][] skills) {
        StringBuilder out = new StringBuilder(HEAD);
        for (int i = 0; i < skills.length; i++) {
            if (i > 0) out.append('\n');
            out.append(skills[i][0]).append(": ").append(skills[i][1]).append(" - ").append(skills[i][2]);
        }
        return out.append(TAIL).toString();
    }

    static String grammar(String[][] skills) {
        List<String> rules = new ArrayList<>();
        rules.add("root ::= \"answer \" line | \"delegate\" | \"tool \" skill");
        StringBuilder names = new StringBuilder("skill ::= ");
        rules.add("");
        rules.add("line ::= [^\\r\\n]+");
        rules.add("val ::= [^ \\r\\n]+");
        for (int i = 0; i < skills.length; i++) {
            StringBuilder forms = new StringBuilder();
            for (String form : skills[i][1].split(" / ")) {
                String terms = terms(form);
                forms.append(forms.length() > 0 ? " | " : "").append(terms.isEmpty() ? "\"\"" : terms);
            }
            rules.add("s" + i + " ::= \"" + skills[i][0] + "\" (" + forms + ")");
            names.append(i > 0 ? " | " : "").append("s").append(i);
        }
        rules.set(1, names.toString());
        return String.join("\n", rules);
    }

    private static final Pattern TOKEN = Pattern.compile("\\[[^\\]]*\\]|\\S+");

    private static String terms(String usage) {
        StringBuilder out = new StringBuilder();
        Matcher m = TOKEN.matcher(usage);
        while (m.find()) {
            String t = m.group();
            if (out.length() > 0) out.append(' ');
            if (t.startsWith("[")) out.append('(').append(terms(t.substring(1, t.length() - 1))).append(")?");
            else if (t.startsWith("<")) out.append("\" \" val");
            else if (t.contains("|")) out.append("\" \" (\"").append(String.join("\" | \"", t.split("\\|"))).append("\")");
            else out.append("\" ").append(t).append('"');
        }
        return out.toString();
    }

    private RouterSkills() {}
}
