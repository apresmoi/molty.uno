package uno.molty.android;

import static uno.molty.android.VoiceProtocol.json;

import android.content.SharedPreferences;
import android.os.SystemClock;
import java.io.IOException;
import java.util.*;
import java.util.concurrent.*;
import okhttp3.*;
import org.json.*;

final class PhoneAgent {
    interface Events { void record(String turn, String event, JSONObject data); }

    private static final String[][] GAPS = {
        {"Let me check that.", "Give me a second.", "Let me look into it.", "Let me go through it."},
        {"Dame un segundo.", "Dejame revisar eso.", "A ver.", "Ya lo miro."}
    };
    private final SharedPreferences settings;
    private final Events events;
    private final PhoneSkills skills;
    private final ExecutorService voice = Executors.newSingleThreadExecutor();
    private final Deque<String> history = new ArrayDeque<>();
    private final LinkedHashSet<String> recentGaps = new LinkedHashSet<>();
    private volatile long lastEnd;
    private volatile String lastTurn = "";
    private String firstPcmTurn = "";

    PhoneAgent(SharedPreferences settings, Events events, PhoneSkills skills) {
        this.settings = settings;
        this.events = events;
        this.skills = skills;
    }

    private static final okhttp3.OkHttpClient SUBSCRIPTION = VoiceService.HTTP.newBuilder()
        .readTimeout(60, TimeUnit.SECONDS).callTimeout(75, TimeUnit.SECONDS).build();
    private volatile int turnLanguage = -1;

    int speechLanguage() { return turnLanguage; }

    boolean enabled() { return !settings.getString("agent_token", "").isEmpty(); }

    synchronized String context() { return String.join("\n", history); }

    private synchronized void remember(String text, String line) {
        history.addLast("Person: " + text);
        history.addLast("Molty: " + line);
        while (history.size() > 12) history.removeFirst();
    }

    private synchronized String gap(String line, int lang) {
        String clean = line.trim();
        if (clean.isEmpty() || clean.length() > 95 || recentGaps.contains(clean)) {
            clean = "";
            for (String item : GAPS[lang]) if (!recentGaps.contains(item)) { clean = item; break; }
            if (clean.isEmpty()) clean = lang == 1 ? "Dejame pensar un poquito." : "Let me think this through.";
        }
        recentGaps.add(clean);
        if (recentGaps.size() > 6) recentGaps.remove(recentGaps.iterator().next());
        return clean;
    }

    void answer(String turn, String transcript, int lang, long end, String plan, int port) {
        turnLanguage = lang;
        lastTurn = turn;
        lastEnd = end;
        String[] parts = plan.split("\\s+", 2);
        String route = parts[0].isEmpty() ? "delegate" : parts[0], detail = parts.length > 1 ? parts[1] : "";
        events.record(turn, "route", json("route", route, "detail", detail,
            "language", lang == 1 ? "es" : "en", "end_elapsed_ms", end,
            "choose_ms", SystemClock.elapsedRealtime() - end));
        try {
            if ("answer".equals(route) && !detail.isEmpty()) {
                speak(turn, detail);
                remember(transcript, detail);
            } else if ("tool".equals(route)) {
                Future<?> lead = voice.submit(() -> trySpeak(turn, skills.intro(detail, lang)));
                JSONObject result = skills.run(detail, this::command);
                events.record(turn, "skill", result);
                String facts = result.optString("say");
                if (lang == 1) {
                    facts = PhoneRouting.complete(port,
                        "Translate the tool result to one brief sentence in Spanish. Keep all facts. Output only the line.",
                        result.toString(), null, 36);
                }
                lead.get();
                if (!facts.isEmpty()) speak(turn, facts);
                remember(transcript, facts);
            } else {
                String line = gap(detail, lang);
                events.record(turn, "delegate_gap", json("text", line));
                Future<?> lead = voice.submit(() -> {
                    trySpeak(turn, line);
                    try { command("mood", json("mood", "thinking")); } catch (Exception ignored) {}
                });
                String answer = delegate(turn, transcript, lang, lead);
                remember(transcript, answer);
            }
        } catch (Exception e) {
            events.record(turn, "route_error", json("type", e.getClass().getSimpleName()));
            if ("delegate".equals(route)) {
                trySpeak(turn, lang == 1 ? "No pude conectar con el agente." : "I could not reach the agent.");
            }
        } finally {
            events.record(turn, "route_done", json("route", route));
        }
    }

    synchronized void firstPcm(String text) {
        if (!lastTurn.isEmpty() && lastEnd > 0 && !lastTurn.equals(firstPcmTurn)) {
            firstPcmTurn = lastTurn;
            events.record(lastTurn, "turn_first_pcm",
                json("since_end_ms", SystemClock.elapsedRealtime() - lastEnd, "text", text));
        }
    }

    private String delegate(String turn, String transcript, int lang, Future<?> lead) throws Exception {
        String base = settings.getString("delegate_url", "").replaceFirst("/+$", "");
        String key = settings.getString("delegate_key", "");
        if (base.isEmpty()) {
            lead.get();
            String line = lang == 1 ? "Todavía no está conectado el agente." : "The agent isn't connected yet.";
            speak(turn, line);
            return line;
        }
        JSONArray messages = new JSONArray()
            .put(json("role", "system", "content", "Answer in " + (lang == 1 ? "Spanish" : "English")
                + " as Molty, the device speaking. Use at most two short spoken sentences. The first sentence must stand alone. "
                + "No markdown. Do not send messages or email, use connectors, or edit anything. Use only this conversation."))
            .put(json("role", "user", "content", context() + "\nPerson: " + transcript));
        Request.Builder request = new Request.Builder().url(base + "/chat/completions")
            .post(RequestBody.create(json("model", settings.getString("delegate_model", "codex"),
                "stream", true, "messages", messages).toString(), VoiceService.JSON));
        if (!key.isEmpty()) request.header("Authorization", "Bearer " + key);
        StringBuilder all = new StringBuilder(), pending = new StringBuilder();
        try (Response response = SUBSCRIPTION.newCall(request.build()).execute()) {
            if (!response.isSuccessful() || response.body() == null) throw new IOException("Subscription unavailable");
            String row;
            while ((row = response.body().source().readUtf8Line()) != null) {
                if (!row.startsWith("data:")) continue;
                String data = row.substring(5).trim();
                if ("[DONE]".equals(data)) break;
                JSONObject event = new JSONObject(data);
                if (event.has("error")) throw new IOException("Subscription failed");
                JSONArray choices = event.optJSONArray("choices");
                if (choices == null || choices.length() == 0) continue;
                JSONObject delta = choices.getJSONObject(0).optJSONObject("delta");
                if (delta == null) continue;
                String piece = delta.optString("content", "");
                all.append(piece);
                pending.append(piece);
                java.util.regex.Matcher m = java.util.regex.Pattern.compile("[.!?](?=\\s|$)").matcher(pending);
                if (m.find() && m.end() > 9) {
                    String sentence = pending.substring(0, m.end()).trim();
                    pending.delete(0, m.end());
                    voice.submit(() -> trySpeak(turn, sentence));
                }
            }
        }
        if (!pending.toString().trim().isEmpty()) voice.submit(() -> trySpeak(turn, pending.toString().trim()));
        lead.get();
        voice.submit(() -> {}).get();
        return all.toString().trim();
    }

    private void trySpeak(String turn, String line) {
        try { speak(turn, line); }
        catch (Exception e) { events.record(turn, "speak_error", json("type", e.getClass().getSimpleName())); }
    }

    private void speak(String turn, String line) throws Exception {
        JSONObject body = json("say", line, "listen", false, "in_reply_to", turn, "exact", true);
        JSONObject result = request("talk", body);
        events.record(turn, "device_playback", json("text", line, "result", result.optJSONObject("ms")));
    }

    private JSONObject command(String name, JSONObject args) throws Exception {
        return request("cmd", json("name", name, "args", args));
    }

    private JSONObject request(String operation, JSONObject body) throws Exception {
        HttpUrl base = HttpUrl.get(settings.getString("relay", ""));
        HttpUrl url = base.newBuilder().addPathSegments("v1/devices").addPathSegment(settings.getString("device", ""))
            .addPathSegment(operation).build();
        String token = settings.getString("agent_token", "");
        JSONObject envelope = null;
        for (int i = 0; i < 10; i++) {
            envelope = call(new Request.Builder().url(url).header("Authorization", "Bearer " + token)
                .post(RequestBody.create(body.toString(), VoiceService.JSON)).build());
            String error = envelope.optString("error");
            if (!"audio_busy".equals(error) && !"too_many_polls".equals(error)) break;
            Thread.sleep(100);
        }
        if (envelope.has("error")) throw new IOException("Relay rejected " + operation);
        JSONObject value = envelope.optJSONObject("result");
        if (value == null) value = envelope;
        for (int i = 0; i < 10 && ("pending".equals(value.optString("status")) ||
                "running".equals(value.optString("status"))); i++) {
            HttpUrl job = base.newBuilder().addPathSegments("v1/jobs").addPathSegment(value.getString("job"))
                .addQueryParameter("wait_s", "8").build();
            JSONObject next = call(new Request.Builder().url(job).header("Authorization", "Bearer " + token).build());
            value = next.optJSONObject("result") != null && !next.has("status") ? next.getJSONObject("result") : next;
        }
        if ("failed".equals(value.optString("status"))) throw new IOException("Device operation failed");
        return value;
    }

    private JSONObject call(Request request) throws Exception {
        Call call = VoiceService.HTTP.newCall(request);
        call.timeout().timeout(35, TimeUnit.SECONDS);
        try (Response response = call.execute()) {
            return new JSONObject(response.body().string());
        }
    }

    void close() { voice.shutdownNow(); }
}
