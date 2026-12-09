package uno.molty.android;

import static uno.molty.android.VoiceProtocol.json;

import android.app.*;
import android.content.*;
import android.os.IBinder;
import android.os.SystemClock;
import java.io.*;
import java.net.ServerSocket;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import okhttp3.*;
import okio.ByteString;
import org.json.*;

public final class VoiceService extends Service {
    static final OkHttpClient HTTP = new OkHttpClient.Builder().followRedirects(false)
        .pingInterval(20, TimeUnit.SECONDS).build();
    static final MediaType JSON = MediaType.get("application/json");
    /** Talker and router weights, newest first; the older files stay as fallbacks. */
    static final String[] MODELS = {"s7_full_q8_0.gguf", "s6_r4_06_100_q8_0.gguf", "qwen3-0.6b-s4-q8_0.gguf"};
    static String talkerModel(File models) { return talkerModel(models, ""); }

    /** The voice setting "router" set to "6" keeps the stage 6 router while stage 7 is installed (a rollback). */
    static String talkerModel(File models, String router) {
        for (String name : MODELS) {
            if (!("6".equals(router) && name.startsWith("s7")) && new File(models, name).isFile()) return name;
        }
        return null;
    }

    static volatile String status = "Stopped";

    private final ScheduledExecutorService relay = Executors.newSingleThreadScheduledExecutor();
    private final ExecutorService output = Executors.newSingleThreadExecutor();
    private final ExecutorService agentWork = Executors.newSingleThreadExecutor();
    private final ExecutorService refiner = Executors.newSingleThreadExecutor();
    private final ExecutorService prefill = Executors.newSingleThreadExecutor();
    private final AtomicBoolean prefilling = new AtomicBoolean();
    private final ExecutorService waker = Executors.newSingleThreadExecutor();
    private volatile long lastWake;
    private final Map<String, Listen> listens = new HashMap<>();
    private final Map<String, Future<?>> synthesis = new ConcurrentHashMap<>();
    private final Map<String, Long> starts = new ConcurrentHashMap<>();
    private volatile WebSocket socket;
    private volatile boolean stopped;
    private volatile int language = -1;
    private PhoneLanguage languages;
    private volatile Process speechProcess, talkerProcess;
    private Speech speech;
    /** The running voice box's speech, for Settings to switch and preview voices; null while stopped. */
    static volatile Speech active;
    private int talkerPort;
    private TurnLog log;
    private PhoneAgent agent;
    /** Molty on the same network: whole turns skip the relay (LocalVoice, DirectTurns). */
    private final LocalVoice local = new LocalVoice(this::queue, frame -> {
        WebSocket ws = socket;
        if (ws != null) audio(ws, ByteString.of(frame));
    }, new DirectTurns.Box() {
        @Override public void text(WebSocket ws, String message) { receive(ws, message); }
        @Override public void audio(WebSocket ws, ByteString frame) { VoiceService.this.audio(ws, frame); }
    });

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        log = new TurnLog(this);
        agent = new PhoneAgent(getSharedPreferences("voice", MODE_PRIVATE), this::event,
            new PhoneSkills(this), new File(getFilesDir(), "delegate-ca.pem"));
        agent.attachDirect(local);
        NotificationManager notifications = getSystemService(NotificationManager.class);
        notifications.createNotificationChannel(new NotificationChannel("voice", "Molty voice", NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, VoiceActivity.class), PendingIntent.FLAG_IMMUTABLE);
        startForeground(1, new Notification.Builder(this, "voice")
            .setSmallIcon(android.R.drawable.ic_btn_speak_now).setContentTitle("Molty voice box")
            .setContentText("Voice runs on this phone").setContentIntent(open).setOngoing(true).build());
        local.start(this, getSharedPreferences("voice", MODE_PRIVATE));
        queue(this::start);
    }

    private void queue(Runnable work) {
        if (!stopped) {
            try { relay.execute(work); } catch (RejectedExecutionException ignored) {}
        }
    }

    private int port() throws IOException {
        try (ServerSocket free = new ServerSocket(0)) { return free.getLocalPort(); }
    }

    private static String performanceMask() {
        File root = new File("/sys/devices/system/cpu");
        File[] cores = root.listFiles(file -> file.getName().matches("cpu[0-9]+"));
        if (cores == null) return "";
        long mask = 0;
        for (File core : cores) {
            int id = Integer.parseInt(core.getName().substring(3));
            if (id >= Long.SIZE) continue;
            try (BufferedReader capacity = new BufferedReader(new FileReader(new File(core, "cpu_capacity")))) {
                if (Integer.parseInt(capacity.readLine()) >= 600) mask |= 1L << id;
            } catch (IOException | NumberFormatException unavailable) {
                return "";
            }
        }
        return Long.bitCount(mask) >= 2 && Long.bitCount(mask) < cores.length ? Long.toHexString(mask) : "";
    }

    private Process launch(File directory, String executable, String... args) throws IOException {
        File libraries = new File(getApplicationInfo().nativeLibraryDir);
        List<String> command = new ArrayList<>();
        String mask = performanceMask();
        if (!mask.isEmpty()) {
            Collections.addAll(command, "/system/bin/taskset", mask);
        }
        command.add(new File(libraries, executable).getPath());
        Collections.addAll(command, args);
        ProcessBuilder builder = new ProcessBuilder(command).directory(directory).redirectErrorStream(true);
        builder.environment().put("LD_LIBRARY_PATH", libraries.getPath());
        Process process = builder.start();
        new Thread(() -> {
            try (BufferedReader lines = new BufferedReader(new InputStreamReader(process.getInputStream()))) {
                String line;
                while ((line = lines.readLine()) != null) android.util.Log.d(TurnLog.TAG, line);
            } catch (IOException ignored) {}
        }, executable).start();
        return process;
    }

    private void start() {
        try {
            status = "Loading models";
            File files = new File(getFilesDir(), "models");
            String model = talkerModel(files, getSharedPreferences("voice", MODE_PRIVATE).getString("router", ""));
            if (model == null) throw new IOException("Import the model pack first");
            PhoneRouting.stage = model.startsWith("s7") ? 7 : 6;
            event("", "talker_model", json("file", model, "stage", PhoneRouting.stage));
            languages = new PhoneLanguage(new File(files, "language.bin"));
            speech = new Speech(port());
            agent.attachSpeech(speech);
            talkerPort = port();
            speechProcess = launch(files, "libmolty_speech.so", Integer.toString(speech.port), "16000");
            // Out of the top app Android keeps the app on the three small cores: more than two decode threads there
            // spin on each other (12 s a pass at five threads). Two cost about 40 ms a route on the big cores.
            talkerProcess = launch(files, "libmolty_llama.so", "-m", model, "--host", "127.0.0.1",
                "--port", Integer.toString(talkerPort), "-t", "2", "-tb", "3", "-np", "1", "-c", "2048");
            long deadline = SystemClock.elapsedRealtime() + 120000;
            boolean ready = false;
            while (!stopped && SystemClock.elapsedRealtime() < deadline) {
                try (Speech.Connection conn = speech.open('H');
                     Response health = HTTP.newCall(new Request.Builder().url(talkerUrl("/health")).build()).execute()) {
                    if (conn.read().length != 0 && health.isSuccessful()) { ready = true; break; }
                } catch (IOException ignored) {}
                if (!speechProcess.isAlive() || !talkerProcess.isAlive()) throw new IOException("A voice engine exited while loading");
                Thread.sleep(500);
            }
            if (stopped) return;
            if (!ready) throw new IOException("Voice engines timed out while loading");
            SharedPreferences saved = getSharedPreferences("voice", MODE_PRIVATE);
            // Lola replaced Daniela as the Spanish voice on 2026-12-09: a Daniela saved before then was the old default.
            if (!saved.getBoolean("lola", false)) {
                SharedPreferences.Editor edit = saved.edit().putBoolean("lola", true);
                if ("daniela".equals(saved.getString("voice_es", ""))) edit.remove("voice_es");
                edit.apply();
            }
            for (int lang = 0; lang < 2; lang++) {
                String voice = Speech.voice(saved, lang);
                if (speech.use(lang, voice)) continue;
                event("", "voice_missing", json("lang", lang, "voice", voice));
                if (lang == 1) speech.use(lang, "daniela");   // a model pack from before Lola
            }
            speech.warm();
            active = speech;
            if (agent.enabled()) {
                PhoneRouting.prefill(talkerPort, agent.talkerContext());
            }
            local.ready(agent.enabled());
            connect();
            // Idle, Android swaps the models out within minutes, and a listen's own wake cannot read them back in
            // time: the first turn after a quiet morning took 6.9 s. Touching them each minute keeps them in memory.
            relay.scheduleWithFixedDelay(() -> wake(-1), 60, 60, TimeUnit.SECONDS);
        } catch (Exception e) {
            fail("", e);
            stopSelf();
        }
    }

    private void connect() {
        if (stopped) return;
        SharedPreferences settings = getSharedPreferences("voice", MODE_PRIVATE);
        String token = settings.getString("token", "");
        if (token.isEmpty()) { status = "Pair a Molty first"; stopSelf(); return; }
        status = "Connecting";
        HttpUrl url = HttpUrl.get(settings.getString("relay", "") + "/v1/voice").newBuilder()
            .addQueryParameter("device_id", settings.getString("device", "")).build();
        socket = HTTP.newWebSocket(new Request.Builder().url(url).header("Authorization", "Bearer " + token).build(),
            new WebSocketListener() {
                @Override public void onOpen(WebSocket ws, Response response) {
                    queue(() -> send(ws, json("t", "voice.hello", "name", "Molty Android", "version", "0.1.0",
                        "voices", new JSONArray(Arrays.asList("vctk/p236_023.wav", "daniela")), "stt", true, "tts", true,
                        "engine", "phone", "default_voice", "vctk/p236_023.wav", "opener", true)));
                }
                @Override public void onMessage(WebSocket ws, String message) {
                    queue(() -> { if (ws == socket) local.relayText(message); receive(ws, message); });
                }
                @Override public void onMessage(WebSocket ws, ByteString data) {
                    queue(() -> { for (byte[] f : local.relayAudio(data.toByteArray())) audio(ws, ByteString.of(f)); });
                }
                @Override public void onClosing(WebSocket ws, int code, String reason) { ws.close(code, null); }
                @Override public void onClosed(WebSocket ws, int code, String reason) {
                    queue(() -> reconnect(ws, code == 4401));
                }
                @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
                    queue(() -> {
                        if (ws != socket) return;
                        fail("", error);
                        reconnect(ws, response != null && (response.code() == 401 || response.code() == 403));
                    });
                }
            });
    }

    private void reconnect(WebSocket ws, boolean unauthorized) {
        if (socket != ws) return;
        socket = null;
        clearTurns();
        if (unauthorized) {
            status = "Pair this voice box again";
            stopSelf();
        } else if (!stopped) {
            status = "Reconnecting";
            relay.schedule(this::connect, 2, TimeUnit.SECONDS);
        }
    }

    /** The relay's turns end with its socket; the ones on the direct link carry on. */
    private void clearTurns() {
        for (String id : new ArrayList<>(listens.keySet())) if (!local.owns(id)) close(id);
        for (String id : new ArrayList<>(synthesis.keySet())) {
            if (local.owns(id)) continue;
            Future<?> task = synthesis.remove(id);
            if (task != null) task.cancel(true);
        }
        starts.keySet().removeIf(id -> !local.owns(id));
    }

    /** The relay's socket, or the direct link's. */
    private boolean live(WebSocket ws) { return ws != null && (ws == socket || ws == local.turns()); }

    private void receive(WebSocket ws, String message) {
        if (!live(ws) || stopped) return;
        String id = "";
        try {
            JSONObject m = new JSONObject(message);
            id = m.optString("id");
            String type = m.getString("t");
            if ("ping".equals(type)) { ws.send(json("t", "pong").toString()); return; }
            if ("pong".equals(type)) return;
            if (!id.isEmpty()) starts.putIfAbsent(id, SystemClock.elapsedRealtime());
            event(id, "relay_in", m);
            switch (type) {
                case "voice.welcome": status = "Connected"; break;
                case "stt.start":
                    if (!id.isEmpty() && !listens.containsKey(id)) {
                        try {
                            Listen listen = new Listen(speech.open('L'), m.optInt("no_speech_ms"),
                                Math.max(0, language), m.optString("turn_id"));
                            listens.put(id, listen);
                            listen.hear(ws, id);
                            wake(listen.language == 1 ? 1 : 0);
                        } catch (IOException e) {
                            send(ws, json("t", "stt.final", "id", id, "error", "Speech recognition unavailable"));
                            throw e;
                        }
                    }
                    break;
                case "stt.end": finish(ws, id); break;
                case "stt.cancel": close(id); starts.remove(id); break;
                case "tts": startOutput(ws, id, m.getString("text"), false); break;
                case "opener": startOutput(ws, id, m.getString("text"), true); break;
                case "tts.cancel":
                    Future<?> task = synthesis.remove(id);
                    if (task != null) task.cancel(true);
                    starts.remove(id);
                    break;
                default: break;
            }
        } catch (Exception e) { fail(id, e); }
    }

    private void audio(WebSocket ws, ByteString wire) {
        if (!live(ws) || stopped) return;
        String id = "";
        try {
            VoiceProtocol.Frame frame = VoiceProtocol.decode(wire.toByteArray());
            id = frame.id;
            Listen listen = listens.get(id);
            if (listen == null || frame.pcm.length == 0) return;
            double level = VoiceProtocol.rms(frame.pcm);
            event(id, "audio", json("rms", level, "samples", frame.pcm.length / 2));
            if (listen.recording.size() + frame.pcm.length <= 1120000) listen.recording.write(frame.pcm);
            else listen.canRefine = false;
            listen.samples += frame.pcm.length / 2;
            listen.connection.write(frame.pcm);
            String end = listen.rule.feed(frame.pcm, !listen.text.isEmpty(), listen.noSpeechMs);
            if (end == null && !listen.rule.fired && listen.samples >= 19200 && listen.rule.quietMs() >= 240) {
                long now = SystemClock.elapsedRealtime();
                if (now - listen.lastPauseHint >= 2000) {
                    listen.lastPauseHint = now;
                    send(ws, json("t", "stt.hint", "id", id, "k", "pause"));
                    send(ws, json("t", "stt.hint", "id", id, "k", "backchannel"));
                }
            }
            if (end == null && listen.rule.paused() && listen.earlyRefine == null) {
                pause(ws, id, listen);
            } else if (end == null && !listen.rule.fired && !listen.rule.paused() && listen.earlyRefine != null) {
                listen.earlyRefine.cancel(true);
                listen.earlyRefine = null;
                listen.rule.waitMs = VoiceProtocol.EndRule.HOLD_MS;
                event(id, "turn_resumed", json("audio_s", listen.samples / 16000.0));
            }
            if (end != null) endTurn(ws, id, listen, end);
        } catch (Exception e) {
            fail(id, e);
            if (listens.containsKey(id)) {
                close(id);
                send(ws, json("t", "stt.final", "id", id, "error", "Speech recognition failed"));
                starts.remove(id);
            }
        }
    }

    /** A streaming partial from the listen's reader thread, handled in order on the relay thread. */
    private void heard(WebSocket ws, String id, Listen listen, String[] pair) {
        if (listens.get(id) != listen) return;
        String before = listen.text;
        listen.pick(pair);
        if (listen.text.isEmpty() || before.equals(listen.text)) return;
        if (before.isEmpty()) send(ws, json("t", "stt.hint", "id", id, "k", "speech"));
        if (!listen.questionHinted && listen.text.contains("?")) {
            listen.questionHinted = true;
            send(ws, json("t", "stt.hint", "id", id, "k", "question"));
        }
        send(ws, json("t", "stt.partial", "id", id, "text", listen.text));
        if (!listen.rule.fired && !agent.enabled()) prefill(id, listen.text, listen.language);
    }

    /**
     * A pause opens the final pass while Molty keeps listening. Its transcript sets how much quiet ends the
     * turn, so a breath in the middle of a sentence never hands the turn to Molty while the person still talks.
     */
    private void pause(WebSocket ws, String id, Listen listen) {
        int langGuess = listen.language;
        if (!listen.canRefine || listen.recording.size() == 0) {
            listen.rule.waitMs = 1100;
            return;
        }
        listen.pauseEnd = SystemClock.elapsedRealtime() - listen.rule.quietMs();
        byte[] pcm = listen.recording.toByteArray();
        int trim = listen.rule.trimBytes(), speechMs = listen.rule.speechMs();
        int from = VoiceProtocol.EndRule.pauseFrom(pcm.length, trim);
        listen.tailRefine = from != trim;
        java.util.concurrent.atomic.AtomicReference<Future<String>> self = new java.util.concurrent.atomic.AtomicReference<>();
        self.set(refiner.submit(() -> {
            String text = refinePcm(pcm, from, langGuess, id);
            queue(() -> {
                if (listens.get(id) != listen || listen.earlyRefine != self.get() || listen.rule.fired) return;
                listen.rule.waitMs = VoiceProtocol.EndRule.waitFor(text, speechMs);
                event(id, "turn_wait", json("wait_ms", listen.rule.waitMs, "text", text));
                if (listen.rule.quietMs() >= listen.rule.waitMs) endTurn(ws, id, listen, "silence");
            });
            return text;
        }));
        listen.earlyRefine = self.get();
    }

    private void endTurn(WebSocket ws, String id, Listen listen, String end) {
        listen.rule.fired = true;
        event(id, "end_of_turn", json("reason", end));
        listen.end = end;
        listen.estimatedEnd = listen.earlyRefine != null ? listen.pauseEnd
            : SystemClock.elapsedRealtime() - listen.rule.quietMs();
        listen.endedAt = listen.samples / 16000.0;
        // Molty's own turn end takes about 170 ms to come back, and the pause pass already holds the final text:
        // the router starts on it now, and finish() takes its move when the transcript is the same.
        Future<String> early = listen.earlyRefine;
        if ("silence".equals(end) && agent.enabled() && early != null && !listen.tailRefine && early.isDone() && !early.isCancelled()) {
            try {
                String raw = early.get();
                if (!raw.isEmpty()) {
                    int lang = languages.classify(raw, listen.language);
                    String text = SkillWords.correct(raw);
                    listen.routed = lang + text;
                    listen.route = agentWork.submit(() -> PhoneRouting.choose(talkerPort, text, agent.talkerContext(), lang));
                }
            } catch (Exception ignored) {}
        }
        trace(ws, id, listen, null);
        send(ws, "no_speech".equals(end) ? json("t", "stt.turn_end", "id", id, "reason", end)
            : json("t", "stt.turn_end", "id", id));
    }

    private void finish(WebSocket ws, String id) {
        Listen listen = listens.remove(id);
        if (listen == null) return;
        long began = SystemClock.elapsedRealtime();
        event(id, "end_of_turn", json("reason", "relay"));
        try (Speech.Connection conn = listen.connection) {
            int refinedLanguage = languages.classify(listen.text, -1) == listen.language ? listen.language : -1;
            String text = "";
            if (listen.earlyRefine != null && !listen.tailRefine) {
                try { text = listen.earlyRefine.get(5, TimeUnit.SECONDS); }
                catch (Exception error) { fail(id, error); }
            } else {
                if (listen.earlyRefine != null) listen.earlyRefine.cancel(true);
                text = refine(listen, refinedLanguage, id);
            }
            if (text.isEmpty()) {
                listen.drain();
                text = listen.text;
                if (refinedLanguage != 1 && listen.language == 1 && languages.classify(text, -1) == 1) {
                    String refined = refine(listen, 1, id);
                    if (!refined.isEmpty()) text = refined;
                }
            }
            if (!text.isEmpty()) {
                listen.language = languages.classify(text, listen.language);
                language = listen.language;
                String fixed = SkillWords.correct(text);
                if (!fixed.equals(text)) event(listen.turn, "heard_fixed", json("from", text, "to", fixed));
                text = fixed;
            }
            long finalMs = SystemClock.elapsedRealtime() - began;
            trace(ws, id, listen, finalMs);
            send(ws, json("t", "stt.final", "id", id, "text", text, "ms",
                json("final", finalMs),
                "language", text.isEmpty() ? null : language == 1 ? "es" : "en"));
            if (agent.enabled() && !listen.turn.isEmpty() && !text.isEmpty()) {
                String transcript = text;
                int lang = listen.language;
                long end = listen.estimatedEnd == 0 ? began : listen.estimatedEnd;
                open(listen, transcript, lang, end);
                Future<String> early = (lang + transcript).equals(listen.routed) ? listen.route : null;
                if (early == null && listen.route != null) listen.route.cancel(false);
                agentWork.execute(() -> {
                    String move = "";
                    try {
                        move = early != null ? early.get() : PhoneRouting.choose(talkerPort, transcript, agent.talkerContext(), lang);
                    } catch (Exception e) {
                        event(listen.turn, "router_error", json("type", e.getClass().getSimpleName()));
                    }
                    agent.answer(listen.turn, transcript, lang, end, move, talkerPort);
                });
            }
        } catch (Exception e) {
            fail(id, e);
            send(ws, json("t", "stt.final", "id", id, "error", "Speech recognition failed"));
        } finally { starts.remove(id); }
    }

    /** A birth chart's turn opens with the sky's intro while stage 7 reads the date (PhoneAgent.opener); not before
     *  Molty's turn end, since Molty refuses a line while it still listens. */
    private void open(Listen listen, String text, int lang, long end) {
        if (PhoneRouting.stage == 7 && PhoneRouting.BIRTH.matcher(text).find()) agent.opener(listen.turn, lang, end);
    }

    private void trace(WebSocket ws, String id, Listen listen, Long finalMs) {
        JSONObject end = listen.end == null ? null : json("at", listen.endedAt, "rule", listen.end);
        send(ws, json("t", "stt.trace", "id", id, "trace", json("v", 1, "step_ms", 80,
            "audio_s", listen.samples / 16000.0, "end", end, "final_ms", finalMs)));
    }

    private String refine(Listen listen, int lang, String id) {
        int size = listen.recording.size(), trim = listen.rule.trimBytes();
        // Over 10 s the final pass refuses the audio: the streaming transcript stands.
        if (lang < 0 || !listen.canRefine || size == 0 || size - trim > VoiceProtocol.EndRule.MAX_REFINE_BYTES) return "";
        return refinePcm(listen.recording.toByteArray(), trim, lang, id);
    }

    private String refinePcm(byte[] pcm, int trimBytes, int lang, String id) {
        long started = SystemClock.elapsedRealtime();
        try (Speech.Connection refine = speech.open('Q')) {
            refine.socket.setSoTimeout(5000);
            refine.write(Arrays.copyOfRange(pcm, Math.min(trimBytes, pcm.length), pcm.length));
            String result = new String(refine.read(), java.nio.charset.StandardCharsets.UTF_8).trim();
            event(id, "stt_refine", json("language", lang == 1 ? "es" : "en", "elapsed_ms",
                SystemClock.elapsedRealtime() - started, "text", result));
            return result;
        } catch (Exception error) {
            fail(id, error);
            return "";
        }
    }

    private final class Listen {
        final Speech.Connection connection;
        final VoiceProtocol.EndRule rule = new VoiceProtocol.EndRule();
        final ByteArrayOutputStream recording = new ByteArrayOutputStream();
        final int noSpeechMs;
        final String turn;
        long estimatedEnd, pauseEnd;
        long lastPauseHint;
        boolean questionHinted;
        Future<String> earlyRefine;
        boolean canRefine = true;
        /** The open pause pass covers only the turn's tail, so its text is not the transcript. */
        boolean tailRefine;
        /** The router's move started at the silence end, and the language and text it was given. */
        Future<String> route;
        String routed;
        int samples;
        double endedAt;
        String end;
        String text = "";
        int language;
        /** The latest English and Spanish partials, set by the reader thread. */
        volatile String[] latest = {"", ""};
        final CompletableFuture<Void> ended = new CompletableFuture<>();

        Listen(Speech.Connection connection, int noSpeechMs, int language, String turn) {
            this.connection = connection;
            this.noSpeechMs = noSpeechMs;
            this.turn = turn;
            this.language = language;
            rule.waitMs = VoiceProtocol.EndRule.HOLD_MS;
        }

        /**
         * Reads the streaming partials on their own thread: a slow recognizer reply then delays only the partial,
         * never the mic frames or the end of turn queued behind it.
         */
        void hear(WebSocket ws, String id) {
            new Thread(() -> {
                try {
                    while (true) {
                        String[] pair = {connection.text(), connection.text()};
                        latest = pair;
                        queue(() -> heard(ws, id, this, pair));
                    }
                } catch (Exception closed) {
                    // The listen ended or its connection closed.
                } finally {
                    ended.complete(null);
                }
            }, "molty-partials").start();
        }

        /** Ends the stream and takes its last transcript. */
        void drain() throws IOException {
            connection.write(new byte[0]);
            try { ended.get(3, TimeUnit.SECONDS); } catch (Exception late) { /* keep the last partial */ }
            pick(latest);
        }

        void pick(String[] pair) {
            String en = pair[0], es = pair[1];
            boolean shortLine = Math.max(PhoneLanguage.words(en).split(" ").length,
                PhoneLanguage.words(es).split(" ").length) <= 2;
            if (shortLine && (PhoneLanguage.ambiguous(es) || PhoneLanguage.ambiguous(en))) {
                text = PhoneLanguage.ambiguous(es) ? es : en;
            } else if (languages.classify(es, -1) == 1) {
                language = 1;
                text = es;
            } else if (languages.classify(en, -1) == 0) {
                language = 0;
                text = en;
            } else if (languages.classify(es, -1) == 0) {
                language = 0;
                text = es;
            } else {
                String preferred = language == 1 ? es : en;
                String alternate = language == 1 ? en : es;
                if (!preferred.isEmpty() || !alternate.isEmpty()) text = preferred.isEmpty() ? alternate : preferred;
            }
        }
    }

    private void close(String id) {
        Listen listen = listens.remove(id);
        if (listen != null) {
            if (listen.earlyRefine != null) listen.earlyRefine.cancel(true);
            try { listen.connection.close(); } catch (IOException ignored) {}
        }
    }

    private void startOutput(WebSocket ws, String id, String text, boolean opener) {
        if (id.isEmpty() || synthesis.containsKey(id)) return;
        FutureTask<Void> task = new FutureTask<Void>(() -> {
            try {
                if (opener) choose(ws, id, text);
                else speak(ws, id, text);
            } catch (Exception e) {
                if (!Thread.currentThread().isInterrupted() && live(ws) && !stopped) {
                    fail(id, e);
                    send(ws, json("t", opener ? "opener.result" : "tts.end", "id", id, "error", "Voice output failed"));
                }
            }
            return null;
        }) {
            @Override protected void done() {
                if (synthesis.remove(id, this)) starts.remove(id);
            }
        };
        synthesis.put(id, task);
        output.execute(task);
    }

    private void speak(WebSocket ws, String id, String text) throws IOException {
        String line = text.substring(0, Math.min(2000, text.length()));
        int routed = agent.enabled() ? agent.speechLanguage() : -1;
        int lang = routed >= 0 ? routed : languages.classify(line, Math.max(0, language));
        int[] seq = {0};
        speech.synthesize(line, lang, pcm -> {
            if (Thread.currentThread().isInterrupted() || !live(ws) || stopped) throw new IOException("Cancelled");
            if (seq[0] == 0) {
                event(id, "tts_first_pcm", json("language", lang == 1 ? "es" : "en",
                    "voice", speech.current(lang)));
                if (agent.enabled()) agent.firstPcm(line);
            }
            for (int i = 0; i < pcm.length; i += 16384) {
                byte[] chunk = Arrays.copyOfRange(pcm, i, Math.min(pcm.length, i + 16384));
                if (!ws.send(ByteString.of(VoiceProtocol.encode(id, seq[0]++, chunk, false)))) throw new IOException("Relay disconnected");
            }
        });
        send(ws, json("t", "tts.end", "id", id));
    }

    private String talkerUrl(String path) { return "http://127.0.0.1:" + talkerPort + path; }

    private Call talkerRequest(String text, int lang, boolean warm) {
        String sentence = text.replace("<|", "").replace("|>", "");
        sentence = sentence.substring(0, Math.min(1000, sentence.length()));
        String prompt = "<|im_start|>system\nYou are Molty. Choose a brief " + (lang == 1 ? "Rioplatense Spanish" : "English")
            + " holding line while the agent thinks. Use 0 for an acknowledgement, 1 for a question that needs thought,"
            + " and 2 for a request that needs time. Output only the digit.<|im_end|>\n"
            + "<|im_start|>user\nCONVERSATION:\n(none)\n\nTHE PERSON NOW: " + sentence;
        if (!warm) prompt += "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n";
        JSONObject data = json("prompt", prompt, "n_predict", warm ? 0 : 1, "cache_prompt", true,
            "id_slot", 0, "temperature", 0, "grammar", warm ? null : "root ::= \"0\" | \"1\" | \"2\"");
        Call call = HTTP.newCall(new Request.Builder().url(talkerUrl("/completion"))
            .post(RequestBody.create(data.toString(), JSON)).build());
        call.timeout().timeout(warm ? 200 : 125, TimeUnit.MILLISECONDS);
        return call;
    }

    /**
     * Out of use for a minute or two Android swaps the models out (the router had 1.6 MB resident, 890 MB swapped):
     * the first pass then read them back for seconds. A listen's start touches each one while the person speaks;
     * language -1 touches both voices.
     */
    private void wake(int lang) {
        long now = SystemClock.elapsedRealtime();
        if (now - lastWake < 20000) return;
        lastWake = now;
        try {
            waker.execute(() -> {
                PhoneRouting.wake(talkerPort, agent.talkerContext());
                try (Speech.Connection refine = speech.open('Q')) {
                    refine.socket.setSoTimeout(5000);
                    refine.write(new byte[8000]);
                    refine.read();
                } catch (IOException ignored) {}
                if (lang != 1) speech.wake(0);
                if (lang != 0) speech.wake(1);
            });
        } catch (RejectedExecutionException ignored) {}
    }

    private void prefill(String id, String text, int lang) {
        if (!prefilling.compareAndSet(false, true)) return;
        try {
            prefill.execute(() -> {
                try (Response response = talkerRequest(text, lang, true).execute()) {
                    if (!response.isSuccessful()) event(id, "talker_prefill", json("status", response.code()));
                } catch (IOException ignored) {
                    // A missed prefill does not prevent the opener from making its own request.
                } finally {
                    prefilling.set(false);
                }
            });
        } catch (RejectedExecutionException ignored) {
            prefilling.set(false);
        }
    }

    private void choose(WebSocket ws, String id, String text) {
        if (agent.enabled()) {
            send(ws, json("t", "opener.result", "id", id, "text", ""));
            return;
        }
        long start = SystemClock.elapsedRealtime();
        int lang = language < 0 ? languages.classify(text, 0) : language;
        int choice = 2;
        boolean fallback = true;
        if (!text.trim().isEmpty()) {
            try (Response response = talkerRequest(text, lang, false).execute()) {
                if (response.isSuccessful()) {
                    String token = new JSONObject(response.body().string()).getString("content").trim();
                    if (token.matches("[012]")) {
                        choice = Integer.parseInt(token);
                        fallback = false;
                    }
                }
            } catch (Exception e) { fail(id, e); }
        }
        long ms = SystemClock.elapsedRealtime() - start;
        String line = text.trim().isEmpty() ? "" : Speech.LINES[lang][choice];
        event(id, "talker", json("choice", choice, "language", lang == 1 ? "es" : "en", "fallback", fallback, "elapsed_ms", ms));
        send(ws, json("t", "opener.result", "id", id, "text", line, "ms", ms, "model", "qwen3-0.6b-s4"));
    }

    private void send(WebSocket ws, JSONObject message) {
        if (live(ws) && !stopped && !Thread.currentThread().isInterrupted()) {
            event(message.optString("id"), ws == socket ? "relay_out" : "direct_out", message);
            ws.send(message.toString());
            if (ws == socket) local.relayOut(message);
        }
    }

    private void event(String id, String kind, JSONObject data) {
        Long start = starts.get(id);
        log.event(id, kind, start == null ? 0 : SystemClock.elapsedRealtime() - start, data);
    }

    private void fail(String id, Throwable error) {
        event(id, "error", json("type", error.getClass().getSimpleName(), "message", error.getMessage()));
        if (id.isEmpty()) status = error.getMessage();
    }

    @Override public void onDestroy() {
        stopped = true;
        WebSocket ws = socket;
        if (ws != null) ws.cancel();
        if (speechProcess != null) speechProcess.destroy();
        if (talkerProcess != null) talkerProcess.destroy();
        active = null;
        if (speech != null) speech.close();
        output.shutdownNow();
        refiner.shutdownNow();
        agentWork.shutdownNow();
        agent.close();
        local.close();
        prefill.shutdownNow();
        waker.shutdownNow();
        try { relay.execute(this::clearTurns); } catch (RejectedExecutionException ignored) {}
        relay.shutdown();
        if ("Connected".equals(status) || "Loading models".equals(status) || "Connecting".equals(status)) status = "Stopped";
        super.onDestroy();
    }
}
