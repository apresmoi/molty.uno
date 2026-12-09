package uno.molty.android;

import static uno.molty.android.VoiceProtocol.json;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import okhttp3.Request;
import okhttp3.WebSocket;
import okio.ByteString;
import org.json.JSONObject;

/**
 * Whole turns over the direct link (docs/AGENT-LINK.md "Direct voice link"): this phone does the relay's part for
 * Molty on the same network, so a turn needs no internet unless the agent does. Molty's shake comes here, this
 * adopts its listen and ends it, and the phone's lines and skill commands go back the same way. To the voice
 * service it is one more socket, speaking the relay's box protocol (stt.start / frames / stt.end, tts), so the
 * turn engine is the same one the relay drives. When the link is down, request() says so (null) and the
 * agent goes by the relay.
 */
final class DirectTurns implements WebSocket {
    /** The voice service's two inputs, as the relay socket's listener feeds them. */
    interface Box {
        void text(WebSocket ws, String message);
        void audio(WebSocket ws, ByteString frame);
    }

    /** Molty's say frames: 100 ms each, sent at most LEAD_MS ahead of what it has played (as the relay paces). */
    static final int SAY_FRAME_BYTES = 3200, LEAD_MS = 400, NO_SPEECH_MS = 8000, REACT_GAP_MS = 3000;
    private static final long REPLY_MS = 5000, COMMAND_MS = 15000, SAY_DONE_SLACK_MS = 20000;

    private final LocalVoice link;
    private final Consumer<Runnable> executor;
    private final Box box;
    private final String prefix = "ph" + Long.toString(new SecureRandom().nextInt() & 0xffffffL, 36) + "-";
    private final AtomicInteger next = new AtomicInteger();
    /** Molty's answers and say.done ("done:" + job), by id. */
    private final Map<String, CompletableFuture<JSONObject>> waiting = new ConcurrentHashMap<>();
    /** The phone's listens on Molty, by job; only the executor touches them. */
    private final Map<String, Listen> listens = new HashMap<>();
    /** The phone's says on Molty, by the voice service's tts id. */
    private final Map<String, Say> says = new ConcurrentHashMap<>();
    private volatile long reactedAt;
    /** Molty's other events (a sound that stopped on its own), for the phone's skills. */
    volatile java.util.function.BiConsumer<String, JSONObject> events;

    private static final class Listen {
        final boolean hold;
        int seq;
        Listen(boolean hold) { this.hold = hold; }
    }

    private static final class Say {
        final String job;
        int seq;
        long playEnd;
        Say(String job) { this.job = job; }
    }

    private static long now() { return System.nanoTime() / 1_000_000; }

    DirectTurns(LocalVoice link, Consumer<Runnable> executor, Box box) {
        this.link = link;
        this.executor = executor;
        this.box = box;
    }

    boolean owns(String id) { return id.startsWith(prefix) || id.startsWith("t" + prefix); }

    // ── from Molty (the link's thread) ──────────────────────────────────────────────

    void text(JSONObject m) {
        String t = m.optString("t");
        if ("res".equals(t)) {
            CompletableFuture<JSONObject> f = waiting.remove(m.optString("id"));
            if (f != null) f.complete(m);
        } else if ("evt".equals(t)) {
            JSONObject data = m.optJSONObject("data");
            if (data == null) return;
            if ("say.done".equals(m.optString("name"))) {
                CompletableFuture<JSONObject> f = waiting.remove("done:" + data.optString("job"));
                if (f != null) f.complete(data);
            } else if ("shake".equals(m.optString("name")) && !data.optString("listen").isEmpty()) {
                String local = data.optString("listen");
                boolean hold = data.optBoolean("hold");
                executor.accept(() -> adopt(local, hold));
            } else if (events != null) events.accept(m.optString("name"), data);
        }
    }

    /** One of Molty's mic frames for a listen of ours: false when it is not ours. */
    boolean frame(JSONObject header, byte[] pcm) {
        String job = header.optString("s");
        if (!owns(job)) return false;
        boolean end = header.optBoolean("end");
        executor.accept(() -> {
            Listen l = listens.get(job);
            if (l == null) return;
            if (pcm.length > 0) box.audio(this, ByteString.of(VoiceProtocol.encode(job, l.seq++, pcm, false)));
            if (end) {
                listens.remove(job);
                box.text(this, json("t", "stt.end", "id", job).toString());
            }
        });
        return true;
    }

    /** The link went down: what runs on it ends here; the relay takes the next turn. */
    void down() {
        for (CompletableFuture<JSONObject> f : waiting.values()) f.completeExceptionally(new IOException("Direct link lost"));
        waiting.clear();
        List<String> ended = new ArrayList<>(says.keySet());
        says.clear();
        executor.accept(() -> {
            for (String id : listens.keySet()) box.text(this, json("t", "stt.cancel", "id", id).toString());
            listens.clear();
            for (String id : ended) box.text(this, json("t", "tts.cancel", "id", id).toString());
        });
    }

    /** The shake's listen becomes ours: the voice service hears it as a relay listen, then Molty is told. */
    private void adopt(String local, boolean hold) {
        String job = prefix + "l" + next.incrementAndGet();
        listens.put(job, new Listen(hold));
        box.text(this, json("t", "stt.start", "id", job, "turn_id", job, "rate", 16000,
            "no_speech_ms", hold ? null : NO_SPEECH_MS, "hold", hold ? true : null).toString());
        JSONObject args = json("job", job, "adopt", local, "rate", 16000, "vad", hold ? null : false);
        command("listen", args).whenComplete((res, error) -> {
            if (error == null && res.optBoolean("ok")) return;
            executor.accept(() -> {
                if (listens.remove(job) != null) box.text(this, json("t", "stt.cancel", "id", job).toString());
            });
        });
    }

    private CompletableFuture<JSONObject> command(String name, JSONObject args) {
        String id = prefix + "c" + next.incrementAndGet();
        CompletableFuture<JSONObject> f = new CompletableFuture<>();
        waiting.put(id, f);
        if (!link.send(json("t", "cmd", "id", id, "name", name, "args", args))) {
            waiting.remove(id);
            f.completeExceptionally(new IOException("Direct link lost"));
        }
        return f;
    }

    // ── the agent's lines and commands (PhoneAgent's threads) ──────────────────────

    /**
     * The relay's `talk` or `cmd` done over the direct link; null when Molty is not there (the caller goes by the
     * relay). A talk returns once Molty has played the line.
     */
    JSONObject request(String operation, JSONObject body) throws Exception {
        if (!link.takesTurns()) return null;
        // a command bigger than one record (an atlas load of the night's paths) goes by the relay
        if ("cmd".equals(operation) && !LocalVoice.fits(body.toString().getBytes(StandardCharsets.UTF_8).length + 64)) return null;
        if ("cmd".equals(operation)) return answer(command(body.getString("name"), body.optJSONObject("args")), COMMAND_MS);
        if (!"talk".equals(operation)) return null;
        String spoken = body.optString("say").replaceAll("\\[[^\\]]*\\]", "").replaceAll("\\s+", " ").trim();
        if (spoken.isEmpty()) return json("status", "done");
        String job = prefix + "s" + next.incrementAndGet(), tts = "t" + job;
        long ms = Math.max(300, spoken.split(" ").length * 360L);
        CompletableFuture<JSONObject> done = new CompletableFuture<>();
        waiting.put("done:" + job, done);
        try {
            answer(command("say", json("job", job, "rate", 16000, "ms", ms, "text", spoken)), REPLY_MS);
        } catch (Exception e) {
            waiting.remove("done:" + job);
            throw e;
        }
        says.put(tts, new Say(job));
        long t0 = now();
        executor.accept(() -> box.text(this, json("t", "tts", "id", tts, "text", spoken).toString()));
        try {
            done.get(ms + SAY_DONE_SLACK_MS, TimeUnit.MILLISECONDS);
        } catch (ExecutionException e) {
            throw new IOException("Direct link lost", e);
        } finally {
            waiting.remove("done:" + job);
            says.remove(tts);
        }
        return json("job", job, "status", "done", "ms", json("total", now() - t0));
    }

    private static JSONObject answer(CompletableFuture<JSONObject> f, long ms) throws Exception {
        JSONObject res;
        try {
            res = f.get(ms, TimeUnit.MILLISECONDS);
        } catch (ExecutionException e) {
            throw new IOException("Direct link lost", e);
        }
        if (!res.optBoolean("ok")) throw new IOException("Molty refused: " + res.optString("error"));
        JSONObject result = res.optJSONObject("result");
        return result == null ? new JSONObject() : result;
    }

    // ── to Molty, from the voice service (its socket) ─────────────────────────────────

    @Override public boolean send(String text) {
        JSONObject m;
        try { m = new JSONObject(text); } catch (Exception e) { return false; }
        String t = m.optString("t"), id = m.optString("id");
        if ("stt.turn_end".equals(t)) {
            Listen l = listens.get(id);
            if (l != null && !l.hold) command("listen_stop", json("job", id, "reason",
                "no_speech".equals(m.optString("reason")) ? "no_speech" : "turn_end"));
        } else if ("stt.hint".equals(t) && listens.containsKey(id)) {
            String k = m.optString("k");
            if ("pause".equals(k) || "question".equals(k)) link.send(json("t", "hint", "job", id, "k", k));
            long now = now();
            if ("backchannel".equals(k) && now - reactedAt >= REACT_GAP_MS) {
                reactedAt = now;
                command("act", json("action", "nod"));
            }
        } else if ("tts.end".equals(t)) {
            Say s = says.get(id);
            if (s != null) return say(s, new byte[0], true);
        }
        return link.connected();
    }

    /** A line's audio from the voice service: Molty's say frames, paced to its playback. */
    @Override public boolean send(ByteString bytes) {
        VoiceProtocol.Frame frame;
        try { frame = VoiceProtocol.decode(bytes.toByteArray()); } catch (Exception e) { return false; }
        Say s = says.get(frame.id);
        if (s == null) return false;
        for (int i = 0; i < frame.pcm.length; i += SAY_FRAME_BYTES) {
            if (!say(s, Arrays.copyOfRange(frame.pcm, i, Math.min(frame.pcm.length, i + SAY_FRAME_BYTES)), false)) return false;
        }
        return true;
    }

    private boolean say(Say s, byte[] pcm, boolean end) {
        long now = now(), wait = s.playEnd - LEAD_MS - now;
        if (s.seq > 0 && wait > 0) {
            try { Thread.sleep(wait); } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return false;
            }
            now = now();
        }
        s.playEnd = Math.max(s.playEnd, now) + pcm.length / 32;
        return link.sendAudio(VoiceProtocol.encode(s.job, s.seq++, pcm, end));
    }

    @Override public Request request() { return new Request.Builder().url("http://molty.local/").build(); }
    @Override public long queueSize() { return 0; }
    @Override public boolean close(int code, String reason) { return false; }
    @Override public void cancel() {}
}
