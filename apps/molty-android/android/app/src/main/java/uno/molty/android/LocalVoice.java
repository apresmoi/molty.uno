package uno.molty.android;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.util.*;
import java.util.function.Consumer;
import okhttp3.WebSocket;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The direct voice link (docs/AGENT-LINK.md "Direct voice link"). Molty on the same network dials this server
 * and both sides prove the voice key from Molty's local console. Once this phone is ready to answer (ready()),
 * it runs whole turns over the link (DirectTurns) and the relay is the fallback. Otherwise the relay runs the
 * turn and Molty sends every mic frame here as well: whichever copy arrives first is used, and the end of turn
 * goes back to Molty directly too. The wire matches the firmware's device/firmware/main/link/local_voice_proto.h.
 */
final class LocalVoice implements Closeable {
    static final int PORT = 47811;
    static final String SERVICE = "_molty-voice._tcp";
    private static final String LABEL = "molty-local-voice/1 ";
    // a record is its 2-byte length at most: Molty takes that much since 72d62f39 (local_voice_proto.h)
    private static final int RECORD_MAX = 65535, DEAD_MS = 15000, AHEAD_MAX = 64;
    private static final byte TEXT = 'T', AUDIO = 'A';

    /** One relay listen: how far its audio has gone to speech recognition, from either copy. */
    private static final class Stream {
        final String turn;
        final boolean hold;
        long fed, relay;
        int seq;
        final TreeMap<Long, byte[]> ahead = new TreeMap<>();
        Stream(String turn, boolean hold) { this.turn = turn; this.hold = hold; }
    }

    private final Consumer<Runnable> executor;
    private final Consumer<byte[]> deliver;
    private final DirectTurns runner;
    private volatile boolean ready;
    /** By the relay's stt id; only the voice service's thread touches them. */
    private final Map<String, Stream> streams = new LinkedHashMap<String, Stream>() {
        @Override protected boolean removeEldestEntry(Map.Entry<String, Stream> eldest) { return size() > 8; }
    };
    private final Map<String, String> turns = new HashMap<>();
    private volatile ServerSocket server;
    private volatile Peer peer;
    private volatile boolean closed;
    private NsdManager nsd;
    private NsdManager.RegistrationListener advertised;

    /**
     * @param executor the voice service's thread: every frame is merged there, in order
     * @param deliver a frame in the relay's shape (s = the relay's listen id) for the voice service's audio path
     * @param box the voice service's inputs for the turns this phone runs itself
     */
    LocalVoice(Consumer<Runnable> executor, Consumer<byte[]> deliver, DirectTurns.Box box) {
        this.executor = executor;
        this.deliver = deliver;
        this.runner = new DirectTurns(this, executor, box);
    }

    /** Serves and advertises the link when Molty's voice key is saved (read from its local console). */
    void start(Context context, SharedPreferences settings) {
        byte[] key = key(settings.getString("voice_key:" + settings.getString("device", ""), ""));
        if (key == null) return;
        try {
            start(key, PORT);
        } catch (IOException e) {
            android.util.Log.w(TurnLog.TAG, "direct voice link unavailable", e);
            return;
        }
        nsd = context.getSystemService(NsdManager.class);
        NsdServiceInfo info = new NsdServiceInfo();
        info.setServiceName("Molty voice");
        info.setServiceType(SERVICE);
        info.setPort(PORT);
        advertised = new NsdManager.RegistrationListener() {
            @Override public void onRegistrationFailed(NsdServiceInfo i, int code) {}
            @Override public void onUnregistrationFailed(NsdServiceInfo i, int code) {}
            @Override public void onServiceRegistered(NsdServiceInfo i) {}
            @Override public void onServiceUnregistered(NsdServiceInfo i) {}
        };
        nsd.registerService(info, NsdManager.PROTOCOL_DNS_SD, advertised);
    }

    /** Listens on `port` (0: any); returns the port. */
    int start(byte[] key, int port) throws IOException {
        ServerSocket socket = new ServerSocket();
        socket.setReuseAddress(true);
        socket.bind(new InetSocketAddress(port));
        server = socket;
        Thread accept = new Thread(() -> {
            while (!closed) {
                try {
                    Socket c = socket.accept();
                    new Thread(() -> serve(c, key), "molty-direct").start();
                } catch (IOException e) {
                    if (closed || socket.isClosed()) return;
                }
            }
        }, "molty-direct-accept");
        accept.setDaemon(true);
        accept.start();
        return socket.getLocalPort();
    }

    boolean connected() { return peer != null; }

    /** This phone answers turns itself (its models are loaded and its agent is set): Molty sends it the shakes. */
    void ready(boolean on) {
        ready = on;
        Peer p = peer;
        if (p != null) p.send(TEXT, hello());
    }

    boolean takesTurns() { return ready && peer != null; }

    /** The socket the voice service answers the direct turns on. */
    WebSocket turns() { return runner; }

    /** A turn, listen or line of this phone's own (not the relay's). */
    boolean owns(String id) { return runner.owns(id); }

    /** Molty's events on the link (besides the shake and say.done the turns use). */
    void onEvent(java.util.function.BiConsumer<String, JSONObject> listener) { runner.events = listener; }

    /** PhoneAgent's talk / cmd over the direct link; null when it must go by the relay. */
    JSONObject request(String operation, JSONObject body) throws Exception { return runner.request(operation, body); }

    boolean send(JSONObject m) {
        Peer p = peer;
        return p != null && p.send(TEXT, m.toString().getBytes(StandardCharsets.UTF_8));
    }

    boolean sendAudio(byte[] frame) {
        Peer p = peer;
        return p != null && p.send(AUDIO, frame);
    }

    private String hello() { return VoiceProtocol.json("t", "hello", "turns", ready).toString(); }

    // ── hooks from the voice service (its own thread) ───────────────────────────────

    /** A message from the relay: which listen is which device job. */
    void relayText(String message) {
        JSONObject m;
        try { m = new JSONObject(message); } catch (JSONException e) { return; }
        String t = m.optString("t"), id = m.optString("id");
        if (id.isEmpty()) return;
        if ("stt.start".equals(t)) {
            Stream s = new Stream(m.optString("turn_id"), m.optBoolean("hold"));
            streams.put(id, s);
            if (!s.turn.isEmpty()) turns.put(s.turn, id);
        } else if ("stt.end".equals(t) || "stt.cancel".equals(t)) {
            Stream s = streams.remove(id);
            if (s != null) turns.remove(s.turn);
        }
    }

    /** A relay audio frame: what of it the direct copy has not already delivered. */
    List<byte[]> relayAudio(byte[] wire) {
        VoiceProtocol.Frame frame;
        try { frame = VoiceProtocol.decode(wire); } catch (Exception e) { return Collections.singletonList(wire); }
        Stream s = streams.get(frame.id);
        if (s == null) return Collections.singletonList(wire);
        long off = s.relay;
        s.relay += frame.pcm.length;
        if (off == s.fed && s.ahead.isEmpty()) {
            s.fed += frame.pcm.length;
            return Collections.singletonList(wire);
        }
        return take(frame.id, s, off, frame.pcm);
    }

    /** A message the voice service sends the relay: its end of turn goes to Molty directly as well. */
    void relayOut(JSONObject m) {
        if (!"stt.turn_end".equals(m.optString("t"))) return;
        Stream s = streams.get(m.optString("id"));
        Peer p = peer;
        if (s == null || s.hold || s.turn.isEmpty() || p == null) return;
        p.send(TEXT, VoiceProtocol.json("t", "stt.turn_end", "id", s.turn, "reason", m.opt("reason")).toString());
    }

    /** A mic frame from Molty: header and PCM; null when malformed. */
    private static Object[] frame(byte[] body) {
        int split = 0;
        while (split < body.length && split < 512 && body[split] != '\n') split++;
        if (split >= body.length || body[split] != '\n') return null;
        try {
            return new Object[] {new JSONObject(new String(body, 0, split, StandardCharsets.UTF_8)),
                Arrays.copyOfRange(body, split + 1, body.length)};
        } catch (JSONException e) {
            return null;
        }
    }

    private void direct(JSONObject h, byte[] pcm) {
        try {
            String id = turns.get(h.getString("s"));
            Stream s = id == null ? null : streams.get(id);
            long off = h.getLong("o");
            int n = pcm.length;
            if (s == null || n == 0 || n > 16384 || n % 2 != 0 || off < 0 || off % 2 != 0) return;
            for (byte[] f : take(id, s, off, pcm)) deliver.accept(f);
        } catch (JSONException ignored) {
            // a malformed frame is dropped: the relay's copy carries it
        }
    }

    private List<byte[]> take(String id, Stream s, long off, byte[] pcm) {
        List<byte[]> out = new ArrayList<>(1);
        if (off > s.fed) {
            if (s.ahead.size() < AHEAD_MAX) s.ahead.put(off, pcm);   // a gap the other copy fills
            return out;
        }
        emit(id, s, off, pcm, out);
        Map.Entry<Long, byte[]> next;
        while ((next = s.ahead.firstEntry()) != null && next.getKey() <= s.fed) {
            s.ahead.pollFirstEntry();
            emit(id, s, next.getKey(), next.getValue(), out);
        }
        return out;
    }

    private static void emit(String id, Stream s, long off, byte[] pcm, List<byte[]> out) {
        long end = off + pcm.length;
        if (end <= s.fed) return;
        byte[] fresh = s.fed == off ? pcm : Arrays.copyOfRange(pcm, (int) (s.fed - off), pcm.length);
        s.fed = end;
        out.add(VoiceProtocol.encode(id, s.seq++, fresh, false));
    }

    // ── the link ────────────────────────────────────────────────────────────────────

    private final class Peer {
        final Socket socket;
        final DataOutputStream out;
        final Session session;
        Peer(Socket socket, Session session) throws IOException {
            this.socket = socket;
            this.out = new DataOutputStream(new BufferedOutputStream(socket.getOutputStream()));
            this.session = session;
        }
        /** Sealed and written together, so the counters follow the wire. */
        synchronized boolean send(byte type, byte[] body) {
            if (!fits(body.length)) return false;   // Molty drops the link on a record over its limit
            try {
                write(out, session.seal(type, body));
                return true;
            } catch (IOException | GeneralSecurityException e) {
                close(socket);
                return false;
            }
        }
        boolean send(byte type, String json) { return send(type, json.getBytes(StandardCharsets.UTF_8)); }
    }

    private void serve(Socket c, byte[] key) {
        Peer p = null;
        try {
            c.setSoTimeout(3000);
            c.setTcpNoDelay(true);
            DataInputStream in = new DataInputStream(new BufferedInputStream(c.getInputStream()));
            DataOutputStream out = new DataOutputStream(c.getOutputStream());
            byte[] hello = read(in, 64);
            if (hello.length != 20 || hello[0] != 'M' || hello[1] != 'L' || hello[2] != 'V' || hello[3] != '1') return;
            byte[] nm = Arrays.copyOfRange(hello, 4, 20), np = new byte[16];
            new SecureRandom().nextBytes(np);
            write(out, concat(np, tag(key, "phone", nm, np)));
            if (!MessageDigest.isEqual(tag(key, "molty", nm, np), read(in, 64))) return;   // no key: nothing more
            Peer held = peer;
            // The replay harness (scripts/replay.mjs, on this phone's loopback) keeps the link for its whole run.
            if (held != null && held.socket.getInetAddress().isLoopbackAddress() && !c.getInetAddress().isLoopbackAddress()) return;
            byte[] salt = concat(nm, np);
            p = new Peer(c, new Session(hkdf(salt, key, LABEL + "p2m"), hkdf(salt, key, LABEL + "m2p")));
            Peer old = peer;
            peer = p;
            if (old != null) close(old.socket);
            c.setSoTimeout(DEAD_MS);
            p.send(TEXT, hello());
            while (!closed) {
                byte[] plain = p.session.open(read(in, RECORD_MAX));
                if (plain.length == 0) continue;
                byte[] body = Arrays.copyOfRange(plain, 1, plain.length);
                if (plain[0] == AUDIO) {
                    Object[] f = frame(body);
                    if (f != null && !runner.frame((JSONObject) f[0], (byte[]) f[1])) executor.accept(() -> direct((JSONObject) f[0], (byte[]) f[1]));
                } else if (plain[0] == TEXT) {
                    JSONObject m = new JSONObject(new String(body, StandardCharsets.UTF_8));
                    if ("ping".equals(m.optString("t"))) p.send(TEXT, "{\"t\":\"pong\"}");
                    else runner.text(m);
                }
            }
        } catch (IOException | GeneralSecurityException | JSONException e) {
            // the link is gone, or the other end failed the key or the seal: the relay carries on
        } finally {
            if (p != null && peer == p) {
                peer = null;
                runner.down();
            }
            close(c);
        }
    }

    @Override public void close() {
        closed = true;
        if (nsd != null && advertised != null) {
            try { nsd.unregisterService(advertised); } catch (IllegalArgumentException ignored) {}
        }
        ServerSocket s = server;
        if (s != null) {
            try { s.close(); } catch (IOException ignored) {}
        }
        Peer p = peer;
        if (p != null) close(p.socket);
    }

    // ── the wire (local_voice_proto.h) ─────────────────────────────────────────────────

    static final class Session {
        private final SecretKeySpec tx, rx;
        private long ntx, nrx;
        Session(byte[] tx, byte[] rx) {
            this.tx = new SecretKeySpec(tx, "AES");
            this.rx = new SecretKeySpec(rx, "AES");
        }
        synchronized byte[] seal(byte type, byte[] body) throws GeneralSecurityException {
            byte[] plain = new byte[body.length + 1];
            plain[0] = type;
            System.arraycopy(body, 0, plain, 1, body.length);
            return gcm(Cipher.ENCRYPT_MODE, tx, ntx++).doFinal(plain);
        }
        /** Throws when forged or replayed: the counter moves only on success. */
        byte[] open(byte[] record) throws GeneralSecurityException {
            byte[] plain = gcm(Cipher.DECRYPT_MODE, rx, nrx).doFinal(record);
            nrx++;
            return plain;
        }
        private static Cipher gcm(int mode, SecretKeySpec key, long n) throws GeneralSecurityException {
            byte[] iv = new byte[12];
            for (int i = 0; i < 8; i++) iv[4 + i] = (byte) (n >>> (56 - 8 * i));
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(mode, key, new GCMParameterSpec(128, iv));
            return c;
        }
    }

    static byte[] tag(byte[] key, String who, byte[] nm, byte[] np) throws GeneralSecurityException {
        return hmac(key, (LABEL + who).getBytes(StandardCharsets.UTF_8), nm, np);
    }

    static byte[] hkdf(byte[] salt, byte[] key, String info) throws GeneralSecurityException {
        return hmac(hmac(salt, key), info.getBytes(StandardCharsets.UTF_8), new byte[] {1});
    }

    private static byte[] hmac(byte[] key, byte[]... parts) throws GeneralSecurityException {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        for (byte[] p : parts) mac.update(p);
        return mac.doFinal();
    }

    static byte[] concat(byte[] a, byte[] b) {
        byte[] out = Arrays.copyOf(a, a.length + b.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }

    /** Whether a body of this many bytes fits one sealed record (its type byte and GCM tag added). */
    static boolean fits(int bodyBytes) { return bodyBytes + 1 + 16 <= RECORD_MAX; }

    static byte[] read(DataInputStream in, int max) throws IOException {
        int n = in.readUnsignedShort();
        if (n > max) throw new IOException("Record too large");
        byte[] b = new byte[n];
        in.readFully(b);
        return b;
    }

    static void write(DataOutputStream out, byte[] b) throws IOException {
        out.writeShort(b.length);
        out.write(b);
        out.flush();
    }

    /** Molty's voice key as its console shows it: 64 lowercase hex characters. */
    static byte[] key(String hex) {
        if (hex == null || !hex.matches("[0-9a-f]{64}")) return null;
        byte[] key = new byte[32];
        for (int i = 0; i < 32; i++) key[i] = (byte) Integer.parseInt(hex.substring(2 * i, 2 * i + 2), 16);
        return key;
    }

    private static void close(Socket s) {
        try { s.close(); } catch (IOException ignored) {}
    }
}
