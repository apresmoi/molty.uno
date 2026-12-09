package uno.molty.android;

import static uno.molty.android.VoiceProtocol.json;

import android.content.SharedPreferences;
import android.os.SystemClock;
import java.io.*;
import java.security.KeyStore;
import java.security.cert.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.*;
import okhttp3.*;
import org.json.*;

final class PhoneAgent {
    interface Events { void record(String turn, String event, JSONObject data); }

    static final String DEFAULT_MODEL = "gemini-3-flash";
    private final SharedPreferences settings;
    private final Events events;
    private final PhoneSkills skills;
    private final File caFile;
    private volatile Speech speech;
    private volatile LocalVoice direct;
    private final OkHttpClient subscription;
    private final ExecutorService voice = Executors.newSingleThreadExecutor();
    private final ScheduledExecutorService timers = Executors.newSingleThreadScheduledExecutor();
    private final ScheduledExecutorService warmer = Executors.newSingleThreadScheduledExecutor();
    private final Deque<String> history = new ArrayDeque<>();
    private final LinkedHashSet<String> recentGaps = new LinkedHashSet<>();
    private volatile long lastEnd;
    private volatile String lastTurn = "";
    private String firstPcmTurn = "";
    private static final String DEFAULT_BRIEF = "TONE: Warm and brief.\nEXPECT: A follow-up.\nMAY SAY: Acknowledge the request.\n"
        + "NEVER: Invent a fact or claim work is done.\nDEFAULT: A short acknowledgment.\nCAN DO: nod";
    private volatile String brief = DEFAULT_BRIEF;

    PhoneAgent(SharedPreferences settings, Events events, PhoneSkills skills, File caFile) {
        this.settings = settings;
        this.events = events;
        this.skills = skills;
        this.caFile = caFile;
        this.subscription = buildSubscriptionClient(caFile);
    }

    /** The saved agent model; empty or the retired "codex" default falls back to DEFAULT_MODEL. */
    static String delegateModel(SharedPreferences settings) {
        String model = settings.getString("delegate_model", "").trim();
        return model.isEmpty() || "codex".equalsIgnoreCase(model) ? DEFAULT_MODEL : model;
    }

    void attachSpeech(Speech speech) { this.speech = speech; }

    /** Molty on the same network: lines and commands go over the direct link while it is up. */
    void attachDirect(LocalVoice direct) {
        this.direct = direct;
        direct.onEvent(skills::event);
    }

    private static OkHttpClient buildSubscriptionClient(File caFile) {
        OkHttpClient.Builder builder = VoiceService.HTTP.newBuilder()
            .readTimeout(60, TimeUnit.SECONDS).callTimeout(75, TimeUnit.SECONDS);
        if (caFile != null && caFile.isFile()) {
            try {
                TrustManagerFactory sysFactory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
                sysFactory.init((KeyStore) null);
                X509TrustManager systemTm = findX509(sysFactory.getTrustManagers());

                KeyStore custom = KeyStore.getInstance(KeyStore.getDefaultType());
                custom.load(null, null);
                CertificateFactory cf = CertificateFactory.getInstance("X.509");
                int idx = 0;
                try (InputStream in = new BufferedInputStream(new FileInputStream(caFile))) {
                    for (Certificate cert : cf.generateCertificates(in)) {
                        custom.setCertificateEntry("ca-" + (idx++), cert);
                    }
                }
                if (idx > 0 && systemTm != null) {
                    TrustManagerFactory customFactory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
                    customFactory.init(custom);
                    X509TrustManager customTm = findX509(customFactory.getTrustManagers());
                    X509TrustManager combined = new X509TrustManager() {
                        @Override public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                            systemTm.checkClientTrusted(chain, authType);
                        }
                        @Override public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                            try { systemTm.checkServerTrusted(chain, authType); }
                            catch (CertificateException e) { customTm.checkServerTrusted(chain, authType); }
                        }
                        @Override public X509Certificate[] getAcceptedIssuers() {
                            X509Certificate[] a = systemTm.getAcceptedIssuers();
                            X509Certificate[] b = customTm.getAcceptedIssuers();
                            X509Certificate[] all = Arrays.copyOf(a, a.length + b.length);
                            System.arraycopy(b, 0, all, a.length, b.length);
                            return all;
                        }
                    };
                    SSLContext ssl = SSLContext.getInstance("TLS");
                    ssl.init(null, new TrustManager[]{combined}, null);
                    builder.sslSocketFactory(ssl.getSocketFactory(), combined);
                }
            } catch (Exception ignored) {}
        }
        return builder.build();
    }

    private static X509TrustManager findX509(TrustManager[] list) {
        for (TrustManager tm : list) if (tm instanceof X509TrustManager) return (X509TrustManager) tm;
        return null;
    }

    private volatile int turnLanguage = -1;

    int speechLanguage() { return turnLanguage; }

    boolean enabled() { return !settings.getString("agent_token", "").isEmpty(); }

    synchronized String context() { return String.join("\n", history); }

    synchronized String talkerContext() {
        String c = context();
        return (c.isEmpty() ? "" : "Recent conversation:\n" + c + "\n") + "Talker brief:\n" + brief;
    }

    private synchronized void remember(String text, String line) {
        history.addLast("Person: " + text);
        history.addLast("Molty: " + line);
        while (history.size() > 12) history.removeFirst();
    }

    private synchronized String gap(int lang) {
        String chosen = "";
        for (String item : Speech.GAPS[lang]) {
            if (!recentGaps.contains(item)) { chosen = item; break; }
        }
        if (chosen.isEmpty()) {
            recentGaps.clear();
            chosen = Speech.GAPS[lang][0];
        }
        recentGaps.add(chosen);
        if (recentGaps.size() >= Speech.GAPS[lang].length) recentGaps.remove(recentGaps.iterator().next());
        return chosen;
    }

    private static JSONObject routerTimings() {
        JSONObject t = PhoneRouting.timings;
        return t == null ? null : json("prompt_n", t.optInt("prompt_n"), "prompt_ms", Math.round(t.optDouble("prompt_ms")),
            "predicted_n", t.optInt("predicted_n"), "predicted_ms", Math.round(t.optDouble("predicted_ms")));
    }

    private volatile String openedTurn = "";

    /**
     * Stage 7 reads a birth's date, time and place itself, which keeps the router busy about 1.3 s: Molty says the sky's
     * intro at once instead, and the turn goes on after it (no second opener or gap line).
     */
    void opener(String turn, int lang, long end) {
        openedTurn = turn;
        lastTurn = turn;
        lastEnd = end;
        String line = Speech.INTROS[lang][0];
        events.record(turn, "opener", json("text", line));
        voice.submit(() -> trySpeak(turn, line));
    }

    void answer(String turn, String transcript, int lang, long end, String plan, int port) {
        boolean opened = turn.equals(openedTurn);
        turnLanguage = lang;
        lastTurn = turn;
        lastEnd = end;
        String[] parts = plan.split("\\s+", 2);
        String route = parts[0].isEmpty() ? "delegate" : parts[0], detail = parts.length > 1 ? parts[1] : "";
        events.record(turn, "brief", json("text", brief));
        events.record(turn, "route", json("route", route, "detail", detail,
            "language", lang == 1 ? "es" : "en", "end_elapsed_ms", end,
            "choose_ms", SystemClock.elapsedRealtime() - end, "router", routerTimings()));
        try {
            if ("answer".equals(route) && !detail.isEmpty()) {
                warm(transcript, detail, port, 700);
                speak(turn, detail);
            } else if ("tool".equals(route)) {
                skill(turn, detail, transcript, lang, port, opened);
            } else {
                String line = opened ? Speech.INTROS[lang][0] : gap(lang);
                if (!opened) events.record(turn, "delegate_gap", json("text", line));
                Future<?> lead = voice.submit(() -> {
                    if (!opened) trySpeak(turn, line);
                    try { command("mood", json("mood", "thinking")); } catch (Exception ignored) {}
                });
                delegate(turn, transcript, lang, line, lead, port);
            }
        } catch (Exception e) {
            events.record(turn, "route_error", json("type", e.getClass().getSimpleName(), "message", String.valueOf(e.getMessage())));
            if ("delegate".equals(route)) {
                trySpeak(turn, lang == 1 ? "No pude conectar con el agente." : "I could not reach the agent.");
            } else if ("tool".equals(route)) {
                trySpeak(turn, lang == 1 ? "No pude mostrarlo en Molty." : "I couldn't show that on Molty.");
            }
        } finally {
            events.record(turn, "route_done", json("route", route));
        }
    }

    /** A skill's turn: the screen appears as Molty starts the skill's own line (an opener only when it is late). */
    private void skill(String turn, String detail, String transcript, int lang, int port, boolean opened) throws Exception {
        // the screen appears as Molty starts the skill's own line (an opener only when it is late); firmware
        // without scene_turns ended a scene when a line spoken over it ended, so there the line goes first.
        // A follow-up over a live scene updates it in place.
        Future<PhoneSkills.Turn> planned = skills.plan(detail, transcript, lang, this::command);
        Future<Boolean> holds = timers.submit(this::sceneHolds);
        PhoneSkills.Turn skill;
        try {
            skill = planned.get(PhoneSkills.LINE_BUDGET_MS, TimeUnit.MILLISECONDS);
        } catch (TimeoutException late) {
            if (!opened) voice.submit(() -> trySpeak(turn, skills.intro(detail, lang)));
            skill = planned.get();
        }
        String line = skill.say;
        boolean sceneFirst = holds.get();
        Future<?> said = voice.submit(() -> trySpeak(turn, line));
        warm(transcript, line, port, 300);
        skills.prepare(skill, this::command);
        if (sceneFirst) skills.show(skill, this::command);
        said.get();
        if (!sceneFirst) skills.show(skill, this::command);
        events.record(turn, "skill", skill.json());
        skills.finish(skill, this::command);
    }

    synchronized void firstPcm(String text) {
        if (!lastTurn.isEmpty() && lastEnd > 0 && !lastTurn.equals(firstPcmTurn)) {
            firstPcmTurn = lastTurn;
            events.record(lastTurn, "turn_first_pcm",
                json("since_end_ms", SystemClock.elapsedRealtime() - lastEnd, "text", text));
        }
    }

    /**
     * Records the exchange and refreshes the router's cached prompt while Molty is still speaking, so the next
     * turn's route finds a warm prefix instead of waiting seconds behind a late prefill.
     */
    private void warm(String transcript, String line, int port, long delayMs) {
        remember(transcript, line);
        String context = talkerContext();
        warmer.schedule(() -> {
            Speech active = speech;
            try { if (active != null) active.awaitIdle(8000); } catch (InterruptedException e) { return; }
            PhoneRouting.prefill(port, context);
        }, delayMs, TimeUnit.MILLISECONDS);
    }

    private void delegate(String turn, String transcript, int lang, String gapLine, Future<?> lead, int port) throws Exception {
        String base = settings.getString("delegate_url", "").replaceFirst("/+$", "");
        if (base.isEmpty()) {
            lead.get();
            String line = lang == 1 ? "Todavía no está conectado el agente." : "The agent isn't connected yet.";
            warm(transcript, line, port, 0);
            speak(turn, line);
            return;
        }
        String currentBrief = brief;
        JSONArray messages = new JSONArray()
            .put(json("role", "system", "content", "You are the mind behind Molty, a warm desk creature that speaks aloud in "
                + (lang == 1 ? "Rioplatense Spanish" : "English") + ". Molty already said the gap line; continue after it without repeating it. "
                + "Line 1 is what Molty says next (or a DO line): at most two short spoken sentences that give real help, such as the likely cause, "
                + "the first concrete step or the direct answer. The first sentence must stand alone. "
                + "You cannot see logs, files or systems: never say you are checking, looking or working on something. "
                + "If one detail is missing, give your best guess first, then ask for it. "
                + "Molty can do these itself: tonight's sky (astro tonight), the zodiac chart now (astro chart) or for a moment "
                + "such as a birth (astro chart 1985-03-03T09:30-03:00: the local time and its UTC offset there and then), "
                + "the next eclipse (astro eclipse), Orion or its brightest star (atlas orion, atlas rigel), where to look "
                + "(atlas where), a samba or a bossa nova (rhythm samba, rhythm bossa-nova), slower (rhythm slower), any chord "
                + "(waves E minor, waves Bb major), stop the sound (rhythm stop) and clear the screen (screen clear). Only when the "
                + "person's latest words ask Molty to show, play, stop or clear one of them, line 1 is exactly DO: and the action; "
                + "Molty then does it and says what it did. A question (why, how, what is) gets an answer in words, never a DO line, "
                + "and earlier turns never ask for an action again. "
                + "Never say you showed, played, loaded, set, opened or closed anything, and never ask the person to tap: "
                + "only a DO line acts. For a birth chart use your best guess of the UTC offset for that place and date; "
                + "never ask for a time zone. Close this, hide it or not wanting to see it any more means screen clear. "
                + "Answer what the person just said. The current brief was written for an earlier turn: use it for tone only, "
                + "and drop any topic the person has moved away from. "
                + "Then add a newline and a six-line brief for Molty's talker: "
                + "TONE, EXPECT, MAY SAY, NEVER, DEFAULT, CAN DO. Prefix each field with its name and a colon. "
                + "MAY SAY uses only facts from this conversation. CAN DO can only be nod or none. "
                + "No markdown, no bullet points, no em dashes. Do not send messages or email, use connectors, or edit anything."))
            .put(json("role", "user", "content",
                "Current brief:\n" + currentBrief + "\n\nConversation:\n" + context()
                    + "\nPerson: " + transcript + "\nMolty gap line already spoken: " + gapLine));
        StringBuilder all = new StringBuilder(), pending = new StringBuilder(), nextBrief = new StringBuilder();
        boolean readingBrief = false, firstSentence = true, acting = false;
        AtomicBoolean agentSpoke = new AtomicBoolean(false);
        ScheduledFuture<?> stallLine = timers.schedule(() -> {
            try { lead.get(); } catch (Exception ignored) { return; }
            if (agentSpoke.compareAndSet(false, true)) {
                String waitLine = Speech.STILL_WAITING[lang];
                events.record(turn, "delegate_wait", json("text", waitLine));
                voice.submit(() -> trySpeak(turn, waitLine));
            }
        }, 5500, TimeUnit.MILLISECONDS);
        try (Response response = subscription.newCall(chat(base, messages, true)).execute()) {
            if (!response.isSuccessful() || response.body() == null) {
                throw new IOException("Subscription HTTP " + response.code());
            }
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
                String piece = delta.isNull("content") ? "" : delta.optString("content", "");
                if (piece.isEmpty()) continue;
                if (readingBrief) {
                    nextBrief.append(piece);
                    continue;
                }
                if (all.toString().trim().isEmpty()) {
                    all.setLength(0);
                    pending.setLength(0);
                    piece = piece.replaceFirst("^\\s+", "");
                }
                if (piece.isEmpty()) continue;
                int newline = piece.indexOf('\n');
                if (newline >= 0) {
                    nextBrief.append(piece.substring(newline + 1));
                    piece = piece.substring(0, newline);
                    readingBrief = true;
                }
                all.append(piece);
                pending.append(piece);
                String said = all.toString().trim();
                acting |= said.startsWith(ACT);
                if (acting || ACT.startsWith(said)) continue;   // an action is done, never spoken
                java.util.regex.Matcher m = java.util.regex.Pattern.compile("[.!?](?=\\s|$)").matcher(pending);
                if (m.find() && m.end() > 9) {
                    String sentence = sanitize(pending.substring(0, m.end()).trim());
                    pending.delete(0, m.end());
                    boolean echo = firstSentence && words(sentence).equals(words(gapLine));
                    firstSentence = false;
                    if (!sentence.isEmpty() && !echo) {
                        agentSpoke.set(true);
                        stallLine.cancel(false);
                        prepare(sentence, lang);
                        voice.submit(() -> trySpeak(turn, sentence));
                    }
                }
            }
        } finally {
            stallLine.cancel(false);
        }
        String action = acting ? all.toString().trim().substring(ACT.length()).trim() : null;
        String tail = acting ? "" : sanitize(pending.toString().trim());
        if (!tail.isEmpty() && !(firstSentence && words(tail).equals(words(gapLine)))) {
            agentSpoke.set(true);
            prepare(tail, lang);
            voice.submit(() -> trySpeak(turn, tail));
        }
        String parsedBrief = parseBrief(nextBrief.toString());
        if (parsedBrief != null) {
            brief = parsedBrief;
            events.record(turn, "brief_next", json("text", brief));
        }
        if (action != null) {
            events.record(turn, "agent_action", json("action", action));
            lead.get();
            if (!action.matches(ACTIONS)) throw new IOException("Unknown action " + action);
            skill(turn, action, transcript, lang, port, turn.equals(openedTurn));
            return;
        }
        warm(transcript, sanitize(all.toString().trim()), port, 0);
        lead.get();
        voice.submit(() -> {}).get();
    }

    /** The agent's line 1 when it asks Molty to do something itself, and what it may ask (PhoneSkills' requests). */
    static final String ACT = "DO:";
    static final String ACTIONS = "astro (tonight|chart|eclipse)|astro chart \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(Z|[+-]\\d{2}:\\d{2})"
        + "|atlas (orion|rigel|where|tonight)|rhythm (samba|bossa-nova|slower|stop)"
        + "|waves (stop|minor|major|(C|C#|D|Eb|E|F|F#|G|Ab|A|Bb|B) (major|minor))|screen clear";

    private Request chat(String base, JSONArray messages, boolean stream) {
        Request.Builder request = new Request.Builder().url(base + "/chat/completions")
            .header("X-Caller", "molty-android")
            .post(RequestBody.create(json("model", delegateModel(settings), "stream", stream,
                "messages", messages).toString(), VoiceService.JSON));
        String key = settings.getString("delegate_key", "");
        if (!key.isEmpty()) request.header("Authorization", "Bearer " + key);
        return request.build();
    }

    private static String words(String text) {
        return text.toLowerCase(Locale.ROOT).replaceAll("[^\\p{L}\\p{N} ]", "").trim();
    }

    private static String sanitize(String text) {
        return text.replace("\u2014", ", ").replace("\u2013", ", ")
            .replace("**", "").replace("`", "").replaceAll("\\s+", " ").trim();
    }

    private static String parseBrief(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        String[] keys = {"TONE:", "EXPECT:", "MAY SAY:", "NEVER:", "DEFAULT:", "CAN DO:"};
        StringBuilder out = new StringBuilder();
        int idx = 0;
        for (String line : raw.split("\\r?\\n")) {
            String trimmed = line.trim();
            if (trimmed.isEmpty()) continue;
            if (idx < keys.length && trimmed.startsWith(keys[idx])) {
                if (idx == 5) {
                    String val = trimmed.substring(keys[idx].length()).trim().toLowerCase(Locale.ROOT);
                    if (!"nod".equals(val) && !"none".equals(val)) val = "none";
                    trimmed = "CAN DO: " + val;
                }
                if (out.length() > 0) out.append('\n');
                out.append(trimmed);
                idx++;
            }
        }
        return idx == keys.length && out.length() <= 550 ? out.toString() : null;
    }

    /** The relay drops cue marks before TTS, so a prepared clip must use the same text to be found. */
    private static String ttsText(String line) {
        return sanitize(line.replaceAll("\\[[^\\]]*\\]", ""));
    }

    private void prepare(String line, int lang) {
        Speech active = speech;
        if (active != null) active.prepare(ttsText(cleanSpoken(line)), lang);
    }

    private String cleanSpoken(String line) {
        String allowed = brief.endsWith("CAN DO: nod") ? line : line.replace("[nod]", "");
        return sanitize(allowed.replaceAll("\\[(?!nod\\])[^\\]]+\\]", ""));
    }

    private void trySpeak(String turn, String line) {
        try { speak(turn, line); }
        catch (Exception e) { events.record(turn, "speak_error", json("type", e.getClass().getSimpleName())); }
    }

    private void speak(String turn, String line) throws Exception {
        String spoken = cleanSpoken(line);
        if (spoken.isEmpty()) return;
        int lang = Math.max(0, turnLanguage);
        Speech activeSpeech = speech;
        if (activeSpeech != null) activeSpeech.prepare(ttsText(spoken), lang);
        try {
            JSONObject body = json("say", spoken, "listen", false, "in_reply_to", turn, "exact", true);
            JSONObject result = request("talk", body);
            events.record(turn, "device_playback", json("text", spoken, "result", result.optJSONObject("ms")));
        } catch (Exception e) {
            if (activeSpeech != null) activeSpeech.cancelPrepared(ttsText(spoken), lang);
            throw e;
        }
    }

    private volatile JSONArray caps;
    private volatile long capsAt;

    /** Whether Molty keeps a scene up while a line is spoken over it: "scene_turns" in the caps its status reports. */
    private boolean sceneHolds() {
        if (caps == null || SystemClock.elapsedRealtime() - capsAt > 300_000) {
            try {
                JSONArray reported = command("status", new JSONObject()).optJSONArray("caps");
                caps = reported == null ? new JSONArray() : reported;
                capsAt = SystemClock.elapsedRealtime();
            } catch (Exception e) {
                return false;
            }
        }
        for (int i = 0; i < caps.length(); i++) if ("scene_turns".equals(caps.optString(i))) return true;
        return false;
    }

    private JSONObject command(String name, JSONObject args) throws Exception {
        return request("cmd", json("name", name, "args", args));
    }

    private JSONObject request(String operation, JSONObject body) throws Exception {
        LocalVoice link = direct;
        JSONObject near = link == null ? null : link.request(operation, body);
        if (near != null) return near;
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
        if (envelope.has("error")) throw new IOException("Relay rejected " + operation + ": " + envelope.optString("error"));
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

    void close() {
        voice.shutdownNow();
        timers.shutdownNow();
        warmer.shutdownNow();
    }
}
