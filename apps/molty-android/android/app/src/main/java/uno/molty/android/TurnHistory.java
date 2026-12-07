package uno.molty.android;

import java.io.IOException;
import java.io.RandomAccessFile;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.json.JSONException;
import org.json.JSONObject;

final class TurnHistory {
    private static final int TAIL_BYTES = 192 * 1024;
    private static final int LIMIT = 8;

    static final class Turn {
        String heard = "", said = "", route = "";
        long ms = -1;

        @Override public boolean equals(Object other) {
            if (!(other instanceof Turn)) return false;
            Turn turn = (Turn) other;
            return ms == turn.ms && heard.equals(turn.heard) && said.equals(turn.said) && route.equals(turn.route);
        }

        @Override public int hashCode() { return Objects.hash(heard, said, route, ms); }

        void spoken(String text) {
            if (!text.isEmpty()) said = said.isEmpty() ? text : said + " " + text;
        }
    }

    static List<Turn> read(File folder) {
        Map<String, String> aliases = new HashMap<>();
        Map<String, Turn> recent = new LinkedHashMap<>();
        for (String name : new String[]{TurnLog.PREVIOUS, TurnLog.FILE}) {
            try (RandomAccessFile file = new RandomAccessFile(new File(folder, name), "r")) {
                long start = Math.max(0, file.length() - TAIL_BYTES);
                file.seek(start);
                if (start > 0) file.readLine();
                String raw;
                while ((raw = file.readLine()) != null) {
                    try {
                        JSONObject row = new JSONObject(new String(raw.getBytes(StandardCharsets.ISO_8859_1), StandardCharsets.UTF_8));
                        collect(row, aliases, recent);
                    } catch (JSONException ignored) {}
                }
            } catch (IOException ignored) {}
        }
        List<Turn> result = new ArrayList<>(recent.values());
        result.removeIf(turn -> turn.heard.isEmpty() && turn.said.isEmpty());
        Collections.reverse(result);
        return new ArrayList<>(result.subList(0, Math.min(LIMIT, result.size())));
    }

    private static void collect(JSONObject row, Map<String, String> aliases, Map<String, Turn> recent) throws JSONException {
        String id = row.getString("turn");
        if (id.isEmpty()) return;
        String event = row.getString("event");
        JSONObject data = row.getJSONObject("data");
        if ("relay_in".equals(event) || "relay_out".equals(event)) {
            event = data.optString("t");
            String turn = data.optString("turn_id");
            if (!turn.isEmpty()) aliases.put(id, turn);
        }
        String key = aliases.getOrDefault(id, id);
        switch (event) {
            case "stt.final":
                recent.computeIfAbsent(key, k -> new Turn()).heard = data.optString("text");
                break;
            case "route":
                String route = data.optString("route");
                recent.computeIfAbsent(key, k -> new Turn()).route =
                    "tool".equals(route) ? "Skill" : "delegate".equals(route) ? "Agent" : "answer".equals(route) ? "Answer" : "";
                break;
            case "turn_first_pcm":
                recent.computeIfAbsent(key, k -> new Turn()).ms = data.optLong("since_end_ms", -1);
                break;
            case "device_playback":
                recent.computeIfAbsent(key, k -> new Turn()).spoken(data.optString("text"));
                break;
            default:
                break;
        }
    }
}
