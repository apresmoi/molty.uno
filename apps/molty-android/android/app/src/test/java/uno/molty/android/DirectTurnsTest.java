package uno.molty.android;

import static org.junit.Assert.*;
import static uno.molty.android.VoiceProtocol.json;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import okhttp3.WebSocket;
import okio.ByteString;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/**
 * A whole turn over the direct link with no relay anywhere: a Molty stand-in speaking the firmware's side
 * (shake, listen adopt, mic frames, listen_stop, say, say.done) to the app's LocalVoice, and a voice service
 * stand-in that hears the turn and answers it through the agent's request(). Then the link drops: what was in
 * flight ends, and the next line goes by the relay (request() says null).
 */
public class DirectTurnsTest {
    private static final byte[] KEY = new byte[32];
    static { for (int i = 0; i < 32; i++) KEY[i] = (byte) i; }
    private static final int FRAME = 9600;

    private ExecutorService service;
    private final ExecutorService output = Executors.newSingleThreadExecutor();
    private LocalVoice local;
    private int port;
    /** What the voice service stand-in heard, on its own thread (as VoiceService's receive / audio). */
    private final BlockingQueue<JSONObject> boxText = new LinkedBlockingQueue<>();
    private final ByteArrayOutputStream boxAudio = new ByteArrayOutputStream();
    private final byte[] line = new byte[16384 + 6400];   // the synthesized answer: 712 ms

    @Before public void start() throws Exception {
        for (int i = 0; i < line.length; i++) line[i] = (byte) (i * 7);
        service = Executors.newSingleThreadExecutor();
        local = new LocalVoice(service::execute, frame -> fail("no relay listen here"), new DirectTurns.Box() {
            @Override public void text(WebSocket ws, String message) {
                assertSame(local.turns(), ws);
                JSONObject m;
                try { m = new JSONObject(message); } catch (org.json.JSONException e) { throw new AssertionError(e); }
                boxText.add(m);
                // the voice service's speech path: its frames and tts.end on the output thread, as VoiceService.speak
                if ("tts".equals(m.optString("t"))) output.execute(() -> {
                    String id = m.optString("id");
                    assertTrue(ws.send(ByteString.of(VoiceProtocol.encode(id, 0, Arrays.copyOf(line, 16384), false))));
                    assertTrue(ws.send(ByteString.of(VoiceProtocol.encode(id, 1, Arrays.copyOfRange(line, 16384, line.length), false))));
                    ws.send(json("t", "tts.end", "id", id).toString());
                });
            }
            @Override public void audio(WebSocket ws, ByteString frame) {
                try { boxAudio.write(VoiceProtocol.decode(frame.toByteArray()).pcm); }
                catch (Exception e) { throw new AssertionError(e); }
            }
        });
        port = local.start(KEY, 0);
    }

    @After public void stop() {
        local.close();
        service.shutdownNow();
        output.shutdownNow();
    }

    /** What the voice service sends on the direct socket, from its own thread. */
    private void boxSend(JSONObject m) throws Exception {
        service.submit(() -> local.turns().send(m.toString())).get(5, TimeUnit.SECONDS);
    }

    private JSONObject boxNext(String t) throws Exception {
        JSONObject m = boxText.poll(5, TimeUnit.SECONDS);
        assertNotNull("the voice service heard nothing, expected " + t, m);
        assertEquals(t, m.getString("t"));
        return m;
    }

    private static JSONObject expectCmd(LocalVoiceTest.Molty molty, String name) throws Exception {
        JSONObject m = molty.receive();
        assertEquals("cmd", m.getString("t"));
        assertEquals(name, m.getString("name"));
        return m;
    }

    private static void ok(LocalVoiceTest.Molty molty, JSONObject cmd, JSONObject result) throws Exception {
        molty.text(json("t", "res", "id", cmd.getString("id"), "ok", true, "result", result).toString());
    }

    private void awaitTurns(boolean on) throws Exception {
        long until = System.currentTimeMillis() + 3000;
        while (local.takesTurns() != on && System.currentTimeMillis() < until) Thread.sleep(5);
        assertEquals(on, local.takesTurns());
    }

    @Test public void aWholeTurnRunsOverTheDirectLinkWithTheRelayOffline() throws Exception {
        local.ready(true);
        try (LocalVoiceTest.Molty molty = new LocalVoiceTest.Molty(port, KEY)) {
            assertTrue(molty.hello.getBoolean("turns"));
            awaitTurns(true);
            // the shake: the phone hears it as a listen of its own and adopts Molty's local listen
            molty.text("{\"t\":\"evt\",\"name\":\"shake\",\"data\":{\"peak_g\":2.4,\"listen\":\"shake-1\"}}");
            JSONObject start = boxNext("stt.start");
            String job = start.getString("id");
            assertTrue(local.owns(job));
            assertEquals(job, start.getString("turn_id"));
            assertEquals(DirectTurns.NO_SPEECH_MS, start.getInt("no_speech_ms"));
            JSONObject adopt = expectCmd(molty, "listen");
            JSONObject args = adopt.getJSONObject("args");
            assertEquals("shake-1", args.getString("adopt"));
            assertEquals(job, args.getString("job"));
            assertFalse(args.getBoolean("vad"));   // the phone's end of turn is the end
            ok(molty, adopt, json("job", job, "ms", 30000));
            // audio up: Molty's frames reach speech recognition once each, in order
            byte[] said = new byte[3 * FRAME];
            for (int i = 0; i < said.length; i++) said[i] = (byte) (i * 13);
            long t0 = System.nanoTime();
            for (int i = 0; i < 3; i++) molty.frame(job, i, (long) i * FRAME, Arrays.copyOfRange(said, i * FRAME, (i + 1) * FRAME));
            // a pause the voice service heard goes to Molty as a hint (its listening reactions)
            boxSend(json("t", "stt.hint", "id", job, "k", "pause"));
            JSONObject hint = molty.receive();
            assertEquals("hint", hint.getString("t"));
            assertEquals(job, hint.getString("job"));
            assertEquals("pause", hint.getString("k"));
            // the voice service's end of turn: Molty is told to stop, ends the stream, the service gets stt.end
            boxSend(json("t", "stt.turn_end", "id", job));
            JSONObject stop = expectCmd(molty, "listen_stop");
            assertEquals(job, stop.getJSONObject("args").getString("job"));
            assertEquals("turn_end", stop.getJSONObject("args").getString("reason"));
            ok(molty, stop, json("job", job, "stopping", true));
            byte[] end = ("{\"s\":\"" + job + "\",\"seq\":3,\"kind\":\"pcm16\",\"rate\":16000,\"end\":true,\"o\":" + said.length + "}\n")
                .getBytes(StandardCharsets.UTF_8);
            LocalVoice.write(molty.out, molty.session.seal((byte) 'A', end));
            boxNext("stt.end");
            long heardMs = (System.nanoTime() - t0) / 1_000_000;
            assertArrayEquals(said, boxAudio.toByteArray());
            // speech down: the agent's line, as PhoneAgent.speak sends it, with a cue mark it strips
            Future<JSONObject> talk = Executors.newSingleThreadExecutor().submit(() ->
                local.request("talk", json("say", "Hello [nod] there.", "listen", false, "in_reply_to", job, "exact", true)));
            JSONObject say = expectCmd(molty, "say");
            JSONObject sayArgs = say.getJSONObject("args");
            assertEquals("Hello there.", sayArgs.getString("text"));   // what Molty shows
            assertEquals(16000, sayArgs.getInt("rate"));
            String sayJob = sayArgs.getString("job");
            ok(molty, say, json("job", sayJob));
            JSONObject tts = boxNext("tts");
            assertEquals("Hello there.", tts.getString("text"));
            ByteArrayOutputStream played = new ByteArrayOutputStream();
            int seq = 0;
            long first = 0;
            for (;;) {
                byte[] rec = molty.record();
                assertEquals('A', rec[0]);
                VoiceProtocol.Frame f = VoiceProtocol.decode(Arrays.copyOfRange(rec, 1, rec.length));
                JSONObject h = new JSONObject(new String(rec, 1, indexOf(rec, (byte) '\n') - 1, StandardCharsets.UTF_8));
                assertEquals(sayJob, f.id);
                assertEquals(seq++, h.getInt("seq"));
                assertTrue(f.pcm.length <= DirectTurns.SAY_FRAME_BYTES);
                if (first == 0) first = System.nanoTime();
                played.write(f.pcm);
                if (h.getBoolean("end")) break;
            }
            long pacedMs = (System.nanoTime() - first) / 1_000_000;
            assertArrayEquals(line, played.toByteArray());
            assertTrue("paced to playback, not dumped: " + pacedMs + " ms", pacedMs >= 712 - DirectTurns.LEAD_MS - 150);
            assertFalse(talk.isDone());   // a line returns once Molty played it
            molty.text(json("t", "evt", "name", "say.done", "data", json("job", sayJob)).toString());
            assertEquals("done", talk.get(5, TimeUnit.SECONDS).getString("status"));
            // a skill command
            Future<JSONObject> mood = Executors.newSingleThreadExecutor().submit(() ->
                local.request("cmd", json("name", "mood", "args", json("mood", "happy"))));
            JSONObject cmd = expectCmd(molty, "mood");
            assertEquals("happy", cmd.getJSONObject("args").getString("mood"));
            ok(molty, cmd, json("mood", "happy"));
            assertEquals("happy", mood.get(5, TimeUnit.SECONDS).getString("mood"));
            // Molty refusing one (busy): the agent hears why
            Future<JSONObject> busy = Executors.newSingleThreadExecutor().submit(() ->
                local.request("cmd", json("name", "scene.play", "args", json())));
            JSONObject refused = expectCmd(molty, "scene.play");
            molty.text(json("t", "res", "id", refused.getString("id"), "ok", false, "error", "busy").toString());
            try { busy.get(5, TimeUnit.SECONDS); fail("a refused command passed"); }
            catch (ExecutionException e) { assertTrue(e.getCause().getMessage().contains("busy")); }
            // a command over one record (an atlas load, 23 KB live) goes by the relay; the link stays up
            char[] paths = new char[23000];
            Arrays.fill(paths, 'A');
            assertNull(local.request("cmd", json("name", "atlas.load", "args", json("paths", new String(paths)))));
            Future<JSONObject> after = Executors.newSingleThreadExecutor().submit(() ->
                local.request("cmd", json("name", "mood", "args", json("mood", "calm"))));
            ok(molty, expectCmd(molty, "mood"), json("mood", "calm"));
            assertEquals("calm", after.get(5, TimeUnit.SECONDS).getString("mood"));
            System.out.printf(Locale.ROOT, "direct turn: 900 ms of speech up and its end in %d ms, a 712 ms line paced over %d ms%n",
                heardMs, pacedMs);
        }
    }

    @Test public void theNextTurnGoesByTheRelayWhenTheDirectLinkDrops() throws Exception {
        local.ready(true);
        LocalVoiceTest.Molty molty = new LocalVoiceTest.Molty(port, KEY);
        awaitTurns(true);
        molty.text("{\"t\":\"evt\",\"name\":\"shake\",\"data\":{\"listen\":\"shake-2\"}}");
        String job = boxNext("stt.start").getString("id");
        ok(molty, expectCmd(molty, "listen"), json("job", job));
        molty.frame(job, 0, 0, new byte[FRAME]);
        // a line on its way while Wi-Fi drops: it fails (never spoken twice); the listen is cancelled
        Future<JSONObject> talk = Executors.newSingleThreadExecutor().submit(() -> local.request("talk", json("say", "One moment.")));
        expectCmd(molty, "say");
        molty.close();
        assertEquals(job, boxNext("stt.cancel").getString("id"));
        try { talk.get(5, TimeUnit.SECONDS); fail("a line on a dead link passed"); }
        catch (ExecutionException e) { assertTrue(e.getCause() instanceof java.io.IOException); }
        awaitTurns(false);
        // the next line and command go by the relay (PhoneAgent's REST path)
        assertNull(local.request("talk", json("say", "Back again.")));
        assertNull(local.request("cmd", json("name", "mood", "args", json("mood", "idle"))));
        // and Molty finds the phone again for the turn after
        try (LocalVoiceTest.Molty again = new LocalVoiceTest.Molty(port, KEY)) {
            assertTrue(again.hello.getBoolean("turns"));
            awaitTurns(true);
        }
    }

    @Test public void aPhoneNotReadyLeavesTurnsToTheRelay() throws Exception {
        try (LocalVoiceTest.Molty molty = new LocalVoiceTest.Molty(port, KEY)) {
            assertFalse(molty.hello.getBoolean("turns"));
            assertNull(local.request("talk", json("say", "Hi.")));
            local.ready(true);   // its models loaded: it says so at once
            assertTrue(molty.receive().getBoolean("turns"));
            awaitTurns(true);
        }
    }

    @Test public void aHeldListenEndsOnlyByItsRelease() throws Exception {
        local.ready(true);
        try (LocalVoiceTest.Molty molty = new LocalVoiceTest.Molty(port, KEY)) {
            awaitTurns(true);
            molty.text("{\"t\":\"evt\",\"name\":\"shake\",\"data\":{\"listen\":\"shake-3\",\"hold\":true}}");
            JSONObject start = boxNext("stt.start");
            assertTrue(start.getBoolean("hold"));
            JSONObject adopt = expectCmd(molty, "listen");
            assertFalse(adopt.getJSONObject("args").has("vad"));
            ok(molty, adopt, json());
            boxSend(json("t", "stt.turn_end", "id", start.getString("id")));
            molty.text("{\"t\":\"ping\"}");
            assertEquals("pong", molty.receive().getString("t"));   // no listen_stop came first
        }
    }

    private static int indexOf(byte[] b, byte x) {
        for (int i = 0; i < b.length; i++) if (b[i] == x) return i;
        return -1;
    }
}
