package uno.molty.android;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import org.json.JSONException;
import org.json.JSONObject;

final class TurnHistory {
    private static final int TAIL_BYTES = 256 * 1024;
    private static final int LIMIT = 12;
    private static final long LISTEN_STALE_MS = 12_000L;
    private static final long SPEAK_STALE_MS = 20_000L;
    private static final long SPEAK_TAIL_MS = 2_200L;
    private static final long THINK_STALE_MS = 35_000L;
    private static final long FALLBACK_TTS_WINDOW_MS = 15_000L;

    enum Phase { IDLE, LISTENING, THINKING, SPEAKING }

    static final class LiveState {
        final Phase phase;
        final String caption;
        final String route;
        final float level;
        final long updatedAt;

        LiveState(Phase phase, String caption, String route, float level, long updatedAt) {
            this.phase = phase;
            this.caption = caption == null ? "" : caption;
            this.route = route == null ? "" : route;
            this.level = Math.max(0f, Math.min(1f, level));
            this.updatedAt = updatedAt;
        }

        static LiveState idle() {
            return new LiveState(Phase.IDLE, "", "", 0f, 0L);
        }

        @Override public boolean equals(Object other) {
            if (!(other instanceof LiveState)) return false;
            LiveState o = (LiveState) other;
            return phase == o.phase
                && caption.equals(o.caption)
                && route.equals(o.route)
                && Math.round(level * 20f) == Math.round(o.level * 20f);
        }

        @Override public int hashCode() {
            return Objects.hash(phase, caption, route, Math.round(level * 20f));
        }
    }

    static final class Turn {
        String id = "";
        String heard = "", said = "", route = "", detail = "";
        long ms = -1;
        long timestamp = 0;
        boolean active = false;
        private String lastSpoken = "";
        private boolean hasDevicePlayback = false;
        private boolean routed = false;

        @Override public boolean equals(Object other) {
            if (!(other instanceof Turn)) return false;
            Turn turn = (Turn) other;
            return ms == turn.ms
                && timestamp == turn.timestamp
                && active == turn.active
                && heard.equals(turn.heard)
                && said.equals(turn.said)
                && route.equals(turn.route)
                && detail.equals(turn.detail);
        }

        @Override public int hashCode() {
            return Objects.hash(heard, said, route, detail, ms, timestamp, active);
        }

        void spoken(String text, boolean fromPlayback) {
            String clean = text == null ? "" : text.trim();
            if (clean.isEmpty()) return;
            if (fromPlayback) {
                if (!hasDevicePlayback && !said.isEmpty()) {
                    said = "";
                    lastSpoken = "";
                }
                hasDevicePlayback = true;
            } else if (hasDevicePlayback) {
                return;
            }
            if (clean.equals(lastSpoken) || said.endsWith(clean)) return;
            said = said.isEmpty() ? clean : said + " " + clean;
            lastSpoken = clean;
        }
    }

    static final class Snapshot {
        final List<Turn> turns;
        final LiveState live;

        Snapshot(List<Turn> turns, LiveState live) {
            this.turns = turns;
            this.live = live;
        }
    }

    static List<Turn> read(File folder) {
        return snapshot(folder, System.currentTimeMillis()).turns;
    }

    static Snapshot snapshot(File folder, long nowMs) {
        Parser parser = new Parser();
        for (String name : new String[]{TurnLog.PREVIOUS, TurnLog.FILE}) {
            try (RandomAccessFile file = new RandomAccessFile(new File(folder, name), "r")) {
                long start = Math.max(0, file.length() - TAIL_BYTES);
                file.seek(start);
                if (start > 0) file.readLine();
                String raw;
                while ((raw = file.readLine()) != null) {
                    try {
                        JSONObject row = new JSONObject(new String(raw.getBytes(StandardCharsets.ISO_8859_1), StandardCharsets.UTF_8));
                        parser.collect(row);
                    } catch (JSONException ignored) {}
                }
            } catch (IOException ignored) {}
        }
        return parser.finish(nowMs);
    }

    static String formatLatency(long ms) {
        if (ms < 0) return "";
        if (ms < 1000) return ms + " ms";
        return String.format(Locale.US, "%.1f s", ms / 1000.0);
    }

    static String formatRelativeTime(long timestamp, long nowMs) {
        if (timestamp <= 0 || nowMs <= 0) return "";
        long delta = Math.max(0L, nowMs - timestamp);
        if (delta < 45_000L) return "just now";
        long mins = delta / 60_000L;
        if (mins < 60) return mins + "m ago";
        long hours = mins / 60;
        if (hours < 24) return hours + "h ago";
        long days = hours / 24;
        return days + "d ago";
    }

    private static final class Parser {
        private final Map<String, String> aliases = new HashMap<>();
        private final Map<String, Turn> recent = new LinkedHashMap<>();
        private String lastHeardKey = "";
        private long lastHeardAt = 0L;

        private Phase phase = Phase.IDLE;
        private String caption = "";
        private String activeRoute = "";
        private String activeListenId = "";
        private String activeRouteTurn = "";
        private String activeTtsId = "";
        private float level = 0f;
        private long updatedAt = 0L;
        private long ttsEndedAt = 0L;

        private Turn getTurn(String key, long time) {
            Turn turn = recent.computeIfAbsent(key, k -> {
                Turn created = new Turn();
                created.id = k;
                return created;
            });
            if (time > turn.timestamp) turn.timestamp = time;
            return turn;
        }

        void collect(JSONObject row) throws JSONException {
            String id = row.optString("turn", "");
            String event = row.getString("event");
            long time = row.optLong("time", 0L);
            JSONObject data = row.optJSONObject("data");
            if (data == null) data = new JSONObject();

            if ("relay_in".equals(event) || "relay_out".equals(event)) {
                event = data.optString("t");
                String turnId = data.optString("turn_id");
                if (!id.isEmpty() && !turnId.isEmpty()) aliases.put(id, turnId);
            }

            if ("voice.hello".equals(event) || "voice.welcome".equals(event)) {
                resetLive();
                return;
            }
            if (id.isEmpty()) return;

            String key = aliases.getOrDefault(id, id);
            switch (event) {
                case "stt.start": {
                    activeListenId = id;
                    activeRoute = "";
                    phase = Phase.LISTENING;
                    caption = "";
                    level = 0.16f;
                    updatedAt = time;
                    Turn turn = getTurn(key, time);
                    turn.active = true;
                    break;
                }
                case "audio": {
                    if (id.equals(activeListenId)) {
                        double rms = Math.max(0.0, data.optDouble("rms", 0.0));
                        level = Math.min(1f, (float) Math.sqrt(rms * 24.0));
                        phase = Phase.LISTENING;
                        updatedAt = time;
                    }
                    break;
                }
                case "stt.partial": {
                    if (id.equals(activeListenId)) {
                        String text = data.optString("text", "").trim();
                        if (!text.isEmpty()) caption = text;
                        phase = Phase.LISTENING;
                        updatedAt = time;
                    }
                    break;
                }
                case "stt.cancel": {
                    if (id.equals(activeListenId)) {
                        activeListenId = "";
                        if (activeTtsId.isEmpty() && activeRouteTurn.isEmpty()) resetLive();
                    }
                    Turn turn = recent.get(key);
                    if (turn != null) turn.active = false;
                    break;
                }
                case "stt.end": {
                    if (id.equals(activeListenId)) {
                        activeListenId = "";
                        phase = Phase.THINKING;
                        level = 0f;
                        updatedAt = time;
                    }
                    break;
                }
                case "stt.final": {
                    if (id.equals(activeListenId)) activeListenId = "";
                    String heard = data.optString("text", "").trim();
                    if (!heard.isEmpty()) {
                        Turn turn = getTurn(key, time);
                        turn.heard = heard;
                        lastHeardKey = key;
                        lastHeardAt = time;
                        phase = Phase.THINKING;
                        caption = heard;
                        level = 0f;
                        updatedAt = time;
                    } else if (activeTtsId.isEmpty() && activeRouteTurn.isEmpty()) {
                        resetLive();
                    }
                    break;
                }
                case "route": {
                    String rawRoute = data.optString("route", "");
                    String label = "tool".equals(rawRoute) ? "Skill"
                        : "delegate".equals(rawRoute) ? "Agent"
                        : "answer".equals(rawRoute) ? "Answer" : "";
                    Turn turn = getTurn(key, time);
                    turn.route = label;
                    turn.routed = true;
                    turn.active = true;
                    if ("tool".equals(rawRoute)) {
                        String detail = data.optString("detail", "").trim();
                        int space = detail.indexOf(' ');
                        turn.detail = space > 0 ? detail.substring(0, space) : detail;
                    }
                    activeRouteTurn = key;
                    activeRoute = label;
                    if (activeTtsId.isEmpty()) {
                        phase = Phase.THINKING;
                        updatedAt = time;
                    }
                    break;
                }
                case "tts": {
                    String text = data.optString("text", "").trim();
                    activeTtsId = id;
                    ttsEndedAt = 0L;
                    phase = Phase.SPEAKING;
                    if (!text.isEmpty()) caption = text;
                    level = 0.65f;
                    updatedAt = time;
                    if (!text.isEmpty() && !lastHeardKey.isEmpty()
                        && (time == 0L || lastHeardAt == 0L || time - lastHeardAt <= FALLBACK_TTS_WINDOW_MS)) {
                        Turn target = recent.get(lastHeardKey);
                        if (target != null && !target.routed) {
                            target.spoken(text, false);
                            if (time > target.timestamp) target.timestamp = time;
                        }
                    }
                    break;
                }
                case "tts_first_pcm": {
                    if (id.equals(activeTtsId) || activeTtsId.isEmpty()) {
                        phase = Phase.SPEAKING;
                        level = 0.85f;
                        updatedAt = time;
                    }
                    break;
                }
                case "tts.cancel": {
                    if (id.equals(activeTtsId)) {
                        activeTtsId = "";
                        ttsEndedAt = 0L;
                        if (!activeRouteTurn.isEmpty()) {
                            phase = Phase.THINKING;
                            caption = "";
                            updatedAt = time;
                        } else {
                            resetLive();
                        }
                    }
                    break;
                }
                case "tts.end": {
                    if (id.equals(activeTtsId)) {
                        activeTtsId = "";
                        ttsEndedAt = time;
                        updatedAt = time;
                    }
                    break;
                }
                case "turn_first_pcm": {
                    Turn turn = getTurn(key, time);
                    long sinceEnd = data.optLong("since_end_ms", -1);
                    if (sinceEnd >= 0 && turn.ms < 0) turn.ms = sinceEnd;
                    break;
                }
                case "device_playback": {
                    Turn turn = getTurn(key, time);
                    turn.spoken(data.optString("text", ""), true);
                    if (activeTtsId.isEmpty()) {
                        ttsEndedAt = 0L;
                        if (!activeRouteTurn.isEmpty() && key.equals(activeRouteTurn)) {
                            phase = Phase.THINKING;
                            caption = "";
                            updatedAt = time;
                        } else {
                            resetLive();
                        }
                    }
                    break;
                }
                case "route_done": {
                    Turn turn = recent.get(key);
                    if (turn != null) turn.active = false;
                    if (key.equals(activeRouteTurn)) {
                        activeRouteTurn = "";
                        activeRoute = "";
                        if (activeTtsId.isEmpty()) resetLive();
                    }
                    break;
                }
                default:
                    break;
            }
        }

        private void resetLive() {
            phase = Phase.IDLE;
            caption = "";
            activeRoute = "";
            activeListenId = "";
            activeRouteTurn = "";
            activeTtsId = "";
            level = 0f;
            ttsEndedAt = 0L;
        }

        Snapshot finish(long nowMs) {
            List<Turn> result = new ArrayList<>();
            for (Turn turn : recent.values()) {
                if (!turn.heard.isEmpty() || !turn.said.isEmpty()) result.add(turn);
            }
            Collections.reverse(result);
            List<Turn> bounded = new ArrayList<>(result.subList(0, Math.min(LIMIT, result.size())));
            LiveState live = resolveLive(nowMs);
            if (live.phase == Phase.IDLE) {
                for (Turn turn : bounded) turn.active = false;
            }
            return new Snapshot(bounded, live);
        }

        private LiveState resolveLive(long nowMs) {
            if (phase == Phase.IDLE) return LiveState.idle();
            if (nowMs > 0 && updatedAt > 0) {
                long age = nowMs - updatedAt;
                if (phase == Phase.LISTENING && age > LISTEN_STALE_MS) return LiveState.idle();
                if (phase == Phase.SPEAKING && activeTtsId.isEmpty() && ttsEndedAt > 0 && nowMs - ttsEndedAt > SPEAK_TAIL_MS) {
                    if (!activeRouteTurn.isEmpty() && age <= THINK_STALE_MS) {
                        return new LiveState(Phase.THINKING, "", activeRoute, 0f, updatedAt);
                    }
                    return LiveState.idle();
                }
                if (phase == Phase.SPEAKING && age > SPEAK_STALE_MS) return LiveState.idle();
                if (phase == Phase.THINKING && age > THINK_STALE_MS) return LiveState.idle();
            }
            return new LiveState(phase, caption, activeRoute, level, updatedAt);
        }
    }
}
