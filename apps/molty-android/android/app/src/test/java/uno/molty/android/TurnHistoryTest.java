package uno.molty.android;

import static org.junit.Assert.assertEquals;
import static uno.molty.android.VoiceProtocol.json;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.List;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class TurnHistoryTest {
    @Rule public final TemporaryFolder folder = new TemporaryFolder();

    @Test public void joinsRelayTranscriptToRoutedTurnAcrossLogRotation() throws Exception {
        write(TurnLog.PREVIOUS,
            row("recognizer", "relay_in", json("t", "stt.start", "turn_id", "conversation")),
            row("recognizer", "relay_out", json("t", "stt.final", "text", "¿Qué hora es?")));
        write(TurnLog.FILE,
            row("conversation", "route", json("route", "tool")),
            row("conversation", "turn_first_pcm", json("since_end_ms", 245)),
            row("synthesis", "relay_in", json("t", "tts", "text", "Son las cinco.")),
            row("conversation", "device_playback", json("text", "Son las cinco.")));

        List<TurnHistory.Turn> turns = TurnHistory.read(folder.getRoot());
        assertEquals(1, turns.size());
        assertEquals("¿Qué hora es?", turns.get(0).heard);
        assertEquals("Son las cinco.", turns.get(0).said);
        assertEquals("Skill", turns.get(0).route);
        assertEquals(245, turns.get(0).ms);
    }

    private String row(String turn, String event, JSONObject data) {
        return json("turn", turn, "event", event, "ms", 0, "data", data).toString();
    }

    private void write(String name, String... rows) throws Exception {
        Files.write(new File(folder.getRoot(), name).toPath(), List.of(rows), StandardCharsets.UTF_8);
    }
}
