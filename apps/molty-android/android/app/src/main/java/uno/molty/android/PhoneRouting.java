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

    /** Everything before the turn's language, so the prefix stays warm when the person switches language. */
    private static String prefix(String context) {
        String safe = context == null ? "" : context.replace("<|", "").replace("|>", "");
        if (safe.length() > 900) safe = safe.substring(safe.length() - 900);
        return "<|im_start|>system\n" + SYSTEM + "<|im_end|>\n<|im_start|>user\n" + (safe.isEmpty() ? "" : safe + "\n");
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
        // a named chord plays as named: the router mixed "mi menor" up with C major, a bossa nova or a guitar lesson
        String chord = SkillWords.chord(text);
        if (chord != null) return "tool waves " + chord;
        if (SkillWords.closes(text)) return "tool screen clear";
        // a chart for a given day (a birth) needs its date read: the agent reads it and asks Molty for that chart
        if (BIRTH.matcher(text).find()) return "delegate";
        if (text.trim().split("\\s+").length >= LONG_WORDS) return "delegate";
        String clean = text.replace("<|", "").replace("|>", "");
        String prompt = prefix(context) + "Language: " + (language == 1 ? "Rioplatense Spanish" : "English") + "\nPerson: "
            + clean.substring(0, Math.min(540, clean.length()))
            + "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n";
        return asked(text, rawComplete(port, prompt, GRAMMAR, 14));
    }

    /** "Why" asks for an explanation no skill gives: the router had sent "why the sky looks blue" to tonight's sky. */
    private static final java.util.regex.Pattern WHY = java.util.regex.Pattern.compile("(?iu)\\b(why|por qu[eé]|porqué)\\b");

    static String asked(String text, String move) {
        return move.startsWith("tool") && WHY.matcher(text).find() ? "delegate" : move;
    }

    private static String rawComplete(int port, String prompt, String grammar, int tokens) throws Exception {
        JSONObject data = json("prompt", prompt, "n_predict", tokens, "cache_prompt", true,
            "id_slot", 0, "temperature", 0, "grammar", grammar, "stop", new org.json.JSONArray().put("\n"));
        Call call = VoiceService.HTTP.newCall(new Request.Builder()
            .url("http://127.0.0.1:" + port + "/completion")
            .post(RequestBody.create(data.toString(), VoiceService.JSON)).build());
        call.timeout().timeout(4, TimeUnit.SECONDS);
        try (Response response = call.execute()) {
            if (!response.isSuccessful() || response.body() == null) throw new IOException("Phone model unavailable");
            return new JSONObject(response.body().string()).getString("content").trim();
        }
    }

    private PhoneRouting() {}
}
