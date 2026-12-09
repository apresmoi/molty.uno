package uno.molty.android;

import static uno.molty.android.VoiceProtocol.json;

import java.io.IOException;
import java.util.concurrent.TimeUnit;
import okhttp3.*;
import org.json.JSONObject;

final class PhoneRouting {
    private static final String SYSTEM =
        "You are Molty, a small friendly desk creature. Reply in the person's language. Output exactly one move. " +
        "Follow the brief for tone, known facts and allowed cues. " +
        "Use answer followed by a natural 2 to 6 word spoken answer for greetings, your name, simple facts or arithmetic. " +
        "Use tool for a requested sky view, planet, star, eclipse, zodiac chart, rhythm, chord, mood or action. " +
        "Use delegate for debugging, coding, multi-step work, recalling earlier project details, or anything complex. " +
        "Examples: 'who are you?' answer I'm Molty. 'how are you?' answer Doing great, thanks. " +
        "'what is two plus two?' answer That's four. 'cuanto es dos mas dos?' answer Son cuatro. " +
        "'como te llamas?' answer Soy Molty. 'hola' answer Hola, todo bien. " +
        "'what is the moon doing?' tool astro tonight. 'is it a good night to look up?' tool atlas tonight. " +
        "'que planeta se ve ahora?' tool atlas tonight. 'show me Orion' tool atlas orion. " +
        "'brightest star in Orion?' tool atlas rigel. 'where do I look?' tool atlas where. " +
        "'para donde miro?' tool atlas where. 'what sign is Mars in?' tool astro chart. " +
        "'next eclipse?' tool astro eclipse. 'play a samba rhythm' tool rhythm samba. " +
        "'tocame algo con onda brasilera' tool rhythm bossa-nova. 'slower' tool rhythm slower. " +
        "'stop please' tool rhythm stop. 'make it quiet again' tool rhythm stop. " +
        "'play a C major chord' tool waves major. 'now minor' tool waves minor. " +
        "'cerra esto' tool screen clear. 'close this' tool screen clear. " +
        "'why did my build fail?' delegate";

    private static final String GRAMMAR = String.join("\n",
        "root ::= \"answer \" line | \"delegate\" | \"tool \" tool",
        "line ::= [^\\r\\n]+",
        "tool ::= \"astro \" (\"tonight\" | \"chart\" | \"eclipse\")" +
        " | \"atlas \" (\"orion\" | \"rigel\" | \"where\" | \"tonight\")" +
        " | \"rhythm \" (\"samba\" | \"bossa-nova\" | \"slower\" | \"stop\")" +
        " | \"waves \" (\"major\" | \"minor\" | \"stop\") | \"screen clear\" | \"act nod\" | \"mood happy\"");

    /** Stage 7 reads Molty's skills from its prompt (RouterSkills); stage 6 knows them from training. Set from the
     *  weights the voice box loads, so going back to stage 6 is a matter of which file it picks. */
    static volatile int stage = 6;
    private static final String S7_SYSTEM = RouterSkills.system(RouterSkills.MOLTY);
    private static final String S7_GRAMMAR = RouterSkills.grammar(RouterSkills.MOLTY);

    /** Everything before the turn's language, so the prefix stays warm when the person switches language. */
    private static String prefix(String context) {
        String safe = context == null ? "" : context.replace("<|", "").replace("|>", "");
        if (safe.length() > 900) safe = safe.substring(safe.length() - 900);
        return "<|im_start|>system\n" + (stage == 7 ? S7_SYSTEM : SYSTEM) + "<|im_end|>\n<|im_start|>user\n"
            + (safe.isEmpty() ? "" : safe + "\n");
    }

    static void prefill(int port, String context) { complete(port, context, 0); }

    /** One forward pass over the warm prefix: every weight is read, so a swapped-out model comes back in. */
    static void wake(int port, String context) { complete(port, context, 1); }

    private static void complete(int port, String context, int tokens) {
        try {
            JSONObject data = json("prompt", prefix(context), "n_predict", tokens,
                "cache_prompt", true, "id_slot", 0, "temperature", 0);
            Call call = VoiceService.HTTP.newCall(new Request.Builder()
                .url("http://127.0.0.1:" + port + "/completion")
                .post(RequestBody.create(data.toString(), VoiceService.JSON)).build());
            call.timeout().timeout(15, TimeUnit.SECONDS);
            try (Response response = call.execute()) {
                if (response.body() != null) response.body().close();
            }
        } catch (Exception ignored) {}
    }

    /** Words from which a turn goes straight to the agent: every logged turn this long was delegated, and the
     *  router took 1.5 to 5 s to read it. */
    static final int LONG_WORDS = 25;
    static final java.util.regex.Pattern BIRTH = java.util.regex.Pattern.compile(
        "(?iu)(chart|carta|signo|sign).*(\\b(1[89]\\d\\d|20\\d\\d)\\b|born|nac[ií])|(born|nac[ií]).*(chart|carta)");

    static String choose(int port, String text, String context, int language) throws Exception {
        timings = null;
        // a named chord plays as named: the router mixed "mi menor" up with C major, a bossa nova or a guitar lesson
        String chord = SkillWords.chord(text);
        if (chord != null) return "tool waves " + chord;
        if (SkillWords.closes(text)) return "tool screen clear";
        // stage 6 cannot read a birth's date: the agent reads it and asks Molty for that chart
        if (stage < 7 && BIRTH.matcher(text).find()) return "delegate";
        if (text.trim().split("\\s+").length >= LONG_WORDS) return "delegate";
        String clean = text.replace("<|", "").replace("|>", "");
        String prompt = prefix(context) + "Language: " + (language == 1 ? "Rioplatense Spanish" : "English") + "\nPerson: "
            + clean.substring(0, Math.min(540, clean.length()))
            + "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n";
        if (stage < 7) return asked(text, rawComplete(port, prompt, GRAMMAR, 14));
        return asked(text, birth(rawComplete(port, prompt, S7_GRAMMAR, 48), java.time.ZoneId.systemDefault()));
    }

    private static final java.util.regex.Pattern CHART = java.util.regex.Pattern.compile(
        "tool astro chart (\\d{4}-\\d{2}-\\d{2}) (\\d{1,2}:\\d{2}) (\\S+)");

    /**
     * Stage 7 writes a birth as "astro chart 1985-03-03 09:30 Rosario"; Molty's skill takes the moment with its UTC offset
     * then and there. The place gives the zone when it names one (Cordoba, Madrid, New_York), else the phone's own zone:
     * most people ask for a birth in their own country. A date or time that is not real goes to the agent.
     */
    static String birth(String move, java.time.ZoneId home) {
        java.util.regex.Matcher m = CHART.matcher(move);
        if (!m.matches()) return move;
        try {
            java.time.LocalDateTime when = java.time.LocalDateTime.of(java.time.LocalDate.parse(m.group(1)),
                java.time.LocalTime.parse(m.group(2).length() == 4 ? "0" + m.group(2) : m.group(2)));
            java.time.ZoneId zone = zoneOf(m.group(3), home);
            return "tool astro chart " + m.group(1) + "T" + when.toLocalTime() + zone.getRules().getOffset(when);
        } catch (java.time.DateTimeException e) {
            return "delegate";
        }
    }

    private static java.time.ZoneId zoneOf(String place, java.time.ZoneId home) {
        String want = plain(place);
        for (String id : java.time.ZoneId.getAvailableZoneIds()) {
            if (id.indexOf('/') > 0 && plain(id.substring(id.lastIndexOf('/') + 1)).equals(want)) return java.time.ZoneId.of(id);
        }
        return home;
    }

    private static String plain(String word) {
        return java.text.Normalizer.normalize(word, java.text.Normalizer.Form.NFD).replaceAll("[^\\p{Alnum}]", "")
            .toLowerCase(java.util.Locale.ROOT);
    }

    /** "Why" asks for an explanation no skill gives: the router had sent "why the sky looks blue" to tonight's sky. */
    private static final java.util.regex.Pattern WHY = java.util.regex.Pattern.compile("(?iu)\\b(why|por qu[eé]|porqué)\\b");

    static String asked(String text, String move) {
        return move.startsWith("tool") && WHY.matcher(text).find() ? "delegate" : move;
    }

    /** The router's last llama.cpp timings (prompt and predicted tokens and ms), for the turn log. */
    static volatile JSONObject timings;

    private static String rawComplete(int port, String prompt, String grammar, int tokens) throws Exception {
        JSONObject data = json("prompt", prompt, "n_predict", tokens, "cache_prompt", true,
            "id_slot", 0, "temperature", 0, "grammar", grammar, "stop", new org.json.JSONArray().put("\n"));
        Call call = VoiceService.HTTP.newCall(new Request.Builder()
            .url("http://127.0.0.1:" + port + "/completion")
            .post(RequestBody.create(data.toString(), VoiceService.JSON)).build());
        call.timeout().timeout(4, TimeUnit.SECONDS);
        try (Response response = call.execute()) {
            if (!response.isSuccessful() || response.body() == null) throw new IOException("Phone model unavailable");
            JSONObject reply = new JSONObject(response.body().string());
            timings = reply.optJSONObject("timings");
            return reply.getString("content").trim();
        }
    }

    private PhoneRouting() {}
}
