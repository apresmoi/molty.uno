package uno.molty.android;

import static uno.molty.android.VoiceProtocol.json;

import java.io.IOException;
import java.util.concurrent.TimeUnit;
import okhttp3.*;
import org.json.JSONObject;

final class PhoneRouting {
    private static final String SYSTEM =
        "You are Molty. Reply in the person's language. Output exactly one move. " +
        "Use answer followed by a short spoken answer for greetings, your name and simple facts or arithmetic. " +
        "Use tool for a requested sky view, rhythm, chord, mood or action. " +
        "Use delegate followed by a short natural acknowledgment for debugging, coding or complex tasks. " +
        "Examples: 'who are you?' answer I'm Molty. 'cuanto es dos mas dos?' answer Cuatro. " +
        "'what is the moon doing?' tool astro tonight. 'is it a good night to look up?' tool atlas tonight. " +
        "'show me Orion' tool atlas orion. 'brightest star in Orion?' tool atlas rigel. " +
        "'what sign is Mars in?' tool astro chart. 'next eclipse?' tool astro eclipse. " +
        "'tocame algo con onda brasilera' tool rhythm samba. 'slower' tool rhythm slower. " +
        "'play a C major chord' tool waves major. 'now minor' tool waves minor. " +
        "'why did my build fail?' delegate Let me look into that.";

    private static final String GRAMMAR = String.join("\n",
        "root ::= \"answer \" line | \"delegate \" line | \"tool \" tool",
        "line ::= [^\\r\\n]+",
        "tool ::= \"astro \" (\"tonight\" | \"chart\" | \"eclipse\") | \"atlas \" (\"orion\" | \"rigel\" | \"tonight\")" +
        " | \"rhythm \" (\"samba\" | \"bossa-nova\" | \"slower\" | \"stop\")" +
        " | \"waves \" (\"major\" | \"minor\" | \"stop\") | \"act nod\" | \"mood happy\"");

    static String choose(int port, String text, String context, int language) throws Exception {
        String clean = text.replace("<|", "").replace("|>", "");
        return complete(port, SYSTEM,
            "Language: " + (language == 1 ? "Rioplatense Spanish" : "English")
                + "\nRecent conversation: " + context + "\nPerson: " + clean, GRAMMAR, 24);
    }

    static String complete(int port, String system, String text, String grammar, int tokens) throws Exception {
        String prompt = "<|im_start|>system\n" + system + "<|im_end|>\n<|im_start|>user\n" +
            text.substring(0, Math.min(1400, text.length())) + "<|im_end|>\n" +
            "<|im_start|>assistant\n<think>\n\n</think>\n\n";
        JSONObject data = json("prompt", prompt, "n_predict", tokens, "cache_prompt", true,
            "temperature", 0, "grammar", grammar, "stop", new org.json.JSONArray().put("\n"));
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
