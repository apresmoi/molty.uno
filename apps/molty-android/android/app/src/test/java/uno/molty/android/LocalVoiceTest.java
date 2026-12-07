package uno.molty.android;

import static org.junit.Assert.*;

import java.io.*;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.*;
import java.util.concurrent.*;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/**
 * The direct voice link end to end on this machine: a Molty stand-in speaking the firmware's wire
 * (local_voice_proto.h) to the app's LocalVoice, and a relay stand-in feeding the same frames the way the relay
 * does. The voice service sees each sample once, whichever copy comes first, and keeps every sample when the
 * direct link dies mid-listen.
 */
public class LocalVoiceTest {
    private static final byte[] KEY = new byte[32];
    static { for (int i = 0; i < 32; i++) KEY[i] = (byte) i; }
    private static final String JOB = "j_turn1", STT = "s_relay1";
    private static final int FRAME = 9600;   // 300 ms of PCM16 @16 kHz, the firmware's uplink frame

    private ExecutorService service;
    private LocalVoice local;
    private int port;
    private final ByteArrayOutputStream heard = new ByteArrayOutputStream();
    private final List<String> heardIds = new ArrayList<>();
    private final Semaphore delivered = new Semaphore(0);

    @Before public void start() throws Exception {
        service = Executors.newSingleThreadExecutor();
        local = new LocalVoice(service::execute, frame -> {
            try {
                VoiceProtocol.Frame f = VoiceProtocol.decode(frame);
                heardIds.add(f.id);
                heard.write(f.pcm);
                delivered.release();
            } catch (Exception e) { throw new AssertionError(e); }
        }, null);
        port = local.start(KEY, 0);
    }

    @After public void stop() {
        local.close();
        service.shutdownNow();
    }

    /** The firmware's half of the link (local_voice.c), in Java. */
    static final class Molty implements Closeable {
        final Socket socket;
        final DataInputStream in;
        final DataOutputStream out;
        final LocalVoice.Session session;

        Molty(int port, byte[] key) throws Exception {
            socket = new Socket("127.0.0.1", port);
            socket.setSoTimeout(3000);
            in = new DataInputStream(socket.getInputStream());
            out = new DataOutputStream(socket.getOutputStream());
            byte[] nm = new byte[16];
            new SecureRandom().nextBytes(nm);
            LocalVoice.write(out, LocalVoice.concat("MLV1".getBytes(StandardCharsets.US_ASCII), nm));
            byte[] reply = LocalVoice.read(in, 64), np = Arrays.copyOf(reply, 16);
            if (!MessageDigest.isEqual(LocalVoice.tag(key, "phone", nm, np), Arrays.copyOfRange(reply, 16, 48)))
                throw new GeneralSecurityException("the phone does not know the key");
            LocalVoice.write(out, LocalVoice.tag(key, "molty", nm, np));
            byte[] salt = LocalVoice.concat(nm, np);
            session = new LocalVoice.Session(LocalVoice.hkdf(salt, key, "molty-local-voice/1 m2p"),
                LocalVoice.hkdf(salt, key, "molty-local-voice/1 p2m"));
            hello = receive();   // the phone's first word: whether it runs turns itself
            assertEquals("hello", hello.getString("t"));
        }
        final JSONObject hello;

        void frame(String job, int seq, long off, byte[] pcm) throws Exception {
            byte[] head = ("{\"s\":\"" + job + "\",\"seq\":" + seq + ",\"kind\":\"pcm16\",\"rate\":16000,\"end\":false,\"o\":" + off + "}\n")
                .getBytes(StandardCharsets.UTF_8);
            LocalVoice.write(out, session.seal((byte) 'A', LocalVoice.concat(head, pcm)));
        }

        void text(String json) throws Exception {
            LocalVoice.write(out, session.seal((byte) 'T', json.getBytes(StandardCharsets.UTF_8)));
        }

        JSONObject receive() throws Exception {
            byte[] plain = record();
            assertEquals('T', plain[0]);
            return new JSONObject(new String(plain, 1, plain.length - 1, StandardCharsets.UTF_8));
        }

        /** The next record, opened: its type byte, then its body. */
        byte[] record() throws Exception { return session.open(LocalVoice.read(in, 16384 + 600)); }

        @Override public void close() throws IOException { socket.close(); }
    }

    private static byte[] speech(int frames) {
        byte[] pcm = new byte[frames * FRAME];
        for (int i = 0; i < pcm.length; i++) pcm[i] = (byte) (i * 31 + i / 7);
        return pcm;
    }

    private void onService(Runnable r) throws Exception { service.submit(r).get(5, TimeUnit.SECONDS); }

    /** The relay: stt.start, then its copy of the frames re-cut into 80 ms pieces (remote.ts FRAME_SAMPLES). */
    private void relayStart(boolean hold) throws Exception {
        onService(() -> local.relayText(VoiceProtocol.json("t", "stt.start", "id", STT, "rate", 16000, "turn_id", JOB,
            "hold", hold ? true : null).toString()));
    }

    private void relayFrames(byte[] pcm, int from, int to) throws Exception {
        onService(() -> {
            for (int o = from; o < to; o += 2560) {
                byte[] wire = VoiceProtocol.encode(STT, o / 2560, Arrays.copyOfRange(pcm, o, Math.min(to, o + 2560)), false);
                for (byte[] f : local.relayAudio(wire)) {
                    try {
                        VoiceProtocol.Frame d = VoiceProtocol.decode(f);
                        heardIds.add(d.id);
                        heard.write(d.pcm);
                    } catch (Exception e) { throw new AssertionError(e); }
                }
            }
        });
    }

    private void awaitHeard(int bytes) throws Exception {
        long until = System.currentTimeMillis() + 5000;
        while (System.currentTimeMillis() < until) {
            int[] n = {0};
            onService(() -> n[0] = heard.size());
            if (n[0] >= bytes) return;
            Thread.sleep(5);
        }
        fail("heard " + heard.size() + " of " + bytes);
    }

    private void awaitConnected() throws Exception {
        long until = System.currentTimeMillis() + 3000;
        while (!local.connected() && System.currentTimeMillis() < until) Thread.sleep(5);
        assertTrue(local.connected());
    }

    @Test public void matchesTheFirmwareVector() throws Exception {
        byte[] nm = new byte[16], np = new byte[16];
        for (int i = 0; i < 16; i++) { nm[i] = (byte) (0xA0 + i); np[i] = (byte) (0xB0 + i); }
        byte[] salt = LocalVoice.concat(nm, np);
        assertEquals("179499584143cd89b9365183a3d105c8514439de702de96c5b79612e261dd6f8", hex(LocalVoice.tag(KEY, "phone", nm, np)));
        assertEquals("1400a7f170935cb0fa95039f149586a3ec934fef0119a159b2d793605eb2a6d1", hex(LocalVoice.tag(KEY, "molty", nm, np)));
        byte[] m2p = LocalVoice.hkdf(salt, KEY, "molty-local-voice/1 m2p"), p2m = LocalVoice.hkdf(salt, KEY, "molty-local-voice/1 p2m");
        assertEquals("63a79ee14a9c91402e9ed000b35ebb3e3eeed77bea73ac1383b1f97b006f266e", hex(m2p));
        assertEquals("96620d3205fe5bb20a14b8760c88483b91bbb87487ec833d0fc0f6d8629692a4", hex(p2m));
        // device/firmware/test/host/local_voice_build.sh VECTOR_RECORD: Molty's first record, a ping
        byte[] record = new LocalVoice.Session(m2p, p2m).seal((byte) 'T', "{\"t\":\"ping\"}".getBytes(StandardCharsets.UTF_8));
        assertEquals("f6ace7b95a36f4b97c451e2f4dca4f4a78c5a5d65606785c55a0f190d2", hex(record));
        LocalVoice.Session phone = new LocalVoice.Session(p2m, m2p);
        assertEquals("T{\"t\":\"ping\"}", new String(phone.open(record), StandardCharsets.UTF_8));
        try { phone.open(record); fail("a replayed record opened"); } catch (GeneralSecurityException expected) {}
        assertArrayEquals(KEY, LocalVoice.key("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"));
        assertNull(LocalVoice.key("00"));
        assertNull(LocalVoice.key("000102030405060708090A0B0C0D0E0F101112131415161718191a1b1c1d1e1f"));
    }

    @Test public void directFramesWinAndTheRelayCopyFillsNothingTwice() throws Exception {
        byte[] pcm = speech(5);
        relayStart(false);
        try (Molty molty = new Molty(port, KEY)) {
            awaitConnected();
            assertFalse(molty.hello.getBoolean("turns"));   // not ready to answer: the relay runs the turn
            for (int i = 0; i < 5; i++) molty.frame(JOB, i, (long) i * FRAME, Arrays.copyOfRange(pcm, i * FRAME, (i + 1) * FRAME));
            awaitHeard(pcm.length);
            relayFrames(pcm, 0, pcm.length);   // the relay's copy, later: nothing new
            assertArrayEquals(pcm, heard.toByteArray());
            assertEquals(Collections.singleton(STT), new HashSet<>(heardIds));   // in the relay's listen, as before
            molty.text("{\"t\":\"ping\"}");
            assertEquals("pong", molty.receive().getString("t"));
            // the phone's end of turn: to the relay as always, and to Molty under its own job id
            onService(() -> local.relayOut(VoiceProtocol.json("t", "stt.turn_end", "id", STT)));
            JSONObject end = molty.receive();
            assertEquals("stt.turn_end", end.getString("t"));
            assertEquals(JOB, end.getString("id"));
            assertFalse(end.has("reason"));
            onService(() -> local.relayOut(VoiceProtocol.json("t", "stt.turn_end", "id", STT, "reason", "no_speech")));
            assertEquals("no_speech", molty.receive().getString("reason"));
        }
    }

    @Test public void theRelayCopyCarriesOnWhenTheDirectLinkDies() throws Exception {
        byte[] pcm = speech(6);
        relayStart(false);
        Molty molty = new Molty(port, KEY);
        awaitConnected();
        for (int i = 0; i < 2; i++) molty.frame(JOB, i, (long) i * FRAME, Arrays.copyOfRange(pcm, i * FRAME, (i + 1) * FRAME));
        awaitHeard(2 * FRAME);
        relayFrames(pcm, 0, FRAME + 2560);   // the relay is behind: all of it already heard
        assertEquals(2 * FRAME, heard.size());
        molty.close();                        // Wi-Fi drops between them mid-sentence
        long until = System.currentTimeMillis() + 3000;
        while (local.connected() && System.currentTimeMillis() < until) Thread.sleep(5);
        assertFalse(local.connected());
        relayFrames(pcm, FRAME + 2560, pcm.length);   // the rest comes by the relay alone
        assertArrayEquals(pcm, heard.toByteArray());
        // the end of turn has nowhere direct to go: only the relay's copy (the service sends that itself)
        onService(() -> local.relayOut(VoiceProtocol.json("t", "stt.turn_end", "id", STT)));
        // ...and Molty finds the phone again for the next turn
        try (Molty again = new Molty(port, KEY)) {
            awaitConnected();
            onService(() -> local.relayOut(VoiceProtocol.json("t", "stt.turn_end", "id", STT)));
            assertEquals(JOB, again.receive().getString("id"));
        }
    }

    @Test public void aGapInTheDirectCopyWaitsForTheRelay() throws Exception {
        byte[] pcm = speech(4);
        relayStart(false);
        try (Molty molty = new Molty(port, KEY)) {
            awaitConnected();
            molty.frame(JOB, 0, 0, Arrays.copyOfRange(pcm, 0, FRAME));
            molty.frame(JOB, 2, 2L * FRAME, Arrays.copyOfRange(pcm, 2 * FRAME, 3 * FRAME));   // frame 1 dropped on Molty
            awaitHeard(FRAME);
            relayFrames(pcm, 0, 2 * FRAME);   // the relay's frame 1 fills the gap, then frame 2 follows at once
            awaitHeard(3 * FRAME);
            molty.frame(JOB, 3, 3L * FRAME, Arrays.copyOfRange(pcm, 3 * FRAME, 4 * FRAME));
            awaitHeard(pcm.length);
            assertArrayEquals(pcm, heard.toByteArray());
        }
    }

    @Test public void nothingWithoutTheKey() throws Exception {
        relayStart(false);
        byte[] wrong = KEY.clone();
        wrong[7] ^= 1;
        try (Molty impostor = new Molty(port, wrong)) {
            fail("a phone without the key was trusted");
        } catch (GeneralSecurityException expected) {
            // Molty's side refuses the phone; the phone refuses a Molty that cannot confirm
        }
        // a Molty without the key that pushes on regardless: dropped before any audio
        Socket raw = new Socket("127.0.0.1", port);
        raw.setSoTimeout(2000);
        DataOutputStream out = new DataOutputStream(raw.getOutputStream());
        DataInputStream in = new DataInputStream(raw.getInputStream());
        LocalVoice.write(out, LocalVoice.concat("MLV1".getBytes(StandardCharsets.US_ASCII), new byte[16]));
        LocalVoice.read(in, 64);
        LocalVoice.write(out, new byte[32]);
        try {
            LocalVoice.read(in, 64);
            fail("the phone kept talking to a Molty that failed the key");
        } catch (EOFException | SocketTimeoutException | java.net.SocketException expected) {}
        raw.close();
        assertFalse(local.connected());
        assertEquals(0, heard.size());
    }

    @Test public void aHeldListenEndsOnlyByItsRelease() throws Exception {
        relayStart(true);
        try (Molty molty = new Molty(port, KEY)) {
            awaitConnected();
            onService(() -> local.relayOut(VoiceProtocol.json("t", "stt.turn_end", "id", STT)));
            molty.text("{\"t\":\"ping\"}");
            assertEquals("pong", molty.receive().getString("t"));   // no stt.turn_end came first
        }
    }

    /** Loopback cost of the direct path per mic frame: seal, TCP, open, merge, deliver. */
    @Test public void directFrameLatency() throws Exception {
        relayStart(false);
        byte[] pcm = speech(1);
        try (Molty molty = new Molty(port, KEY)) {
            awaitConnected();
            delivered.drainPermits();
            long[] ns = new long[200];
            for (int i = 0; i < ns.length; i++) {
                long t0 = System.nanoTime();
                molty.frame(JOB, i, (long) i * FRAME, pcm);
                assertTrue(delivered.tryAcquire(2, TimeUnit.SECONDS));
                ns[i] = System.nanoTime() - t0;
            }
            Arrays.sort(ns);
            System.out.printf(Locale.ROOT, "direct frame loopback p50 %.2f ms, p90 %.2f ms%n", ns[100] / 1e6, ns[180] / 1e6);
            assertTrue(ns[100] < 50_000_000L);
        }
    }

    private static String hex(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format(Locale.ROOT, "%02x", x));
        return s.toString();
    }
}
