package uno.molty.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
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

    @Test public void joinsRelayTranscriptToRoutedTurnAcrossLogRotationWithoutDuplicatingTts() throws Exception {
        write(TurnLog.PREVIOUS,
            row(1000, "recognizer", "relay_in", json("t", "stt.start", "turn_id", "conversation")),
            row(1400, "recognizer", "relay_out", json("t", "stt.final", "text", "¿Cómo está la luna esta noche?")));
        write(TurnLog.FILE,
            row(1700, "conversation", "route", json("route", "tool", "detail", "astro tonight")),
            row(1800, "t23", "relay_in", json("t", "tts", "text", "Veamos el cielo.")),
            row(2235, "t23", "tts_first_pcm", json("language", "es")),
            row(2240, "conversation", "turn_first_pcm", json("since_end_ms", 2045)),
            row(2500, "t23", "relay_out", json("t", "tts.end")),
            row(3200, "conversation", "device_playback", json("text", "Veamos el cielo.")),
            row(3205, "conversation", "route_done", json("route", "tool")));

        TurnHistory.Snapshot snap = TurnHistory.snapshot(folder.getRoot(), 4000);
        assertEquals(1, snap.turns.size());
        TurnHistory.Turn turn = snap.turns.get(0);
        assertEquals("¿Cómo está la luna esta noche?", turn.heard);
        assertEquals("Veamos el cielo.", turn.said);
        assertEquals("Skill", turn.route);
        assertEquals("astro", turn.detail);
        assertEquals(2045, turn.ms);
        assertEquals(TurnHistory.Phase.IDLE, snap.live.phase);
    }

    @Test public void reportsLiveListeningWithPartialAndAudioEnergy() throws Exception {
        write(TurnLog.FILE,
            row(1000, "s1", "relay_in", json("t", "stt.start", "turn_id", "t1")),
            row(1400, "s1", "audio", json("rms", 0.015, "samples", 4800)),
            row(1600, "s1", "relay_out", json("t", "stt.partial", "text", "Show me")));

        TurnHistory.Snapshot snap = TurnHistory.snapshot(folder.getRoot(), 2000);
        assertEquals(TurnHistory.Phase.LISTENING, snap.live.phase);
        assertEquals("Show me", snap.live.caption);
        assertTrue(snap.live.level > 0.4f);
    }

    @Test public void reportsLiveThinkingAndSpeakingAcrossDelegateTurn() throws Exception {
        write(TurnLog.FILE,
            row(1000, "s2", "relay_in", json("t", "stt.start", "turn_id", "t2")),
            row(1500, "s2", "relay_out", json("t", "stt.final", "text", "Why did the build fail?")),
            row(1800, "t2", "route", json("route", "delegate")));

        TurnHistory.Snapshot thinking = TurnHistory.snapshot(folder.getRoot(), 2500);
        assertEquals(TurnHistory.Phase.THINKING, thinking.live.phase);
        assertEquals("Agent", thinking.live.route);

        write(TurnLog.FILE,
            row(1000, "s2", "relay_in", json("t", "stt.start", "turn_id", "t2")),
            row(1500, "s2", "relay_out", json("t", "stt.final", "text", "Why did the build fail?")),
            row(1800, "t2", "route", json("route", "delegate")),
            row(2000, "tts1", "relay_in", json("t", "tts", "text", "Let me look into that.")));

        TurnHistory.Snapshot speaking = TurnHistory.snapshot(folder.getRoot(), 2500);
        assertEquals(TurnHistory.Phase.SPEAKING, speaking.live.phase);
        assertEquals("Let me look into that.", speaking.live.caption);
    }

    @Test public void decaysStaleLiveStateBackToIdle() throws Exception {
        write(TurnLog.FILE,
            row(1000, "s3", "relay_in", json("t", "stt.start", "turn_id", "t3")),
            row(1200, "s3", "relay_out", json("t", "stt.partial", "text", "Hello")));

        TurnHistory.Snapshot stale = TurnHistory.snapshot(folder.getRoot(), 25_000);
        assertEquals(TurnHistory.Phase.IDLE, stale.live.phase);
    }

    @Test public void joinsMultiSegmentPlaybackWithoutRepeatingIdenticalText() throws Exception {
        write(TurnLog.FILE,
            row(1000, "s4", "relay_in", json("t", "stt.start", "turn_id", "t4")),
            row(1200, "s4", "relay_out", json("t", "stt.final", "text", "Show me Orion.")),
            row(1500, "t4", "route", json("route", "tool", "detail", "atlas orion")),
            row(2000, "t4", "device_playback", json("text", "Let's look at the sky.")),
            row(2050, "t4", "device_playback", json("text", "Let's look at the sky.")),
            row(3000, "t4", "device_playback", json("text", "Orion is visible tonight.")),
            row(3100, "t4", "route_done", json("route", "tool")));

        List<TurnHistory.Turn> turns = TurnHistory.snapshot(folder.getRoot(), 5000).turns;
        assertEquals(1, turns.size());
        assertEquals("Let's look at the sky. Orion is visible tonight.", turns.get(0).said);
    }

    private String row(long time, String turn, String event, JSONObject data) {
        return json("time", time, "turn", turn, "event", event, "ms", 0, "data", data).toString();
    }

    private void write(String name, String... rows) throws Exception {
        Files.write(new File(folder.getRoot(), name).toPath(), List.of(rows), StandardCharsets.UTF_8);
    }
}
