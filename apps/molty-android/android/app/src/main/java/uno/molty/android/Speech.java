package uno.molty.android;

import java.io.*;
import java.net.*;
import java.nio.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import org.json.JSONObject;

final class Speech {
    static final String[][] GAPS = {
        {
            "Let me check that.", "Give me a second.", "Let me look into it.", "Let me go through it.",
            "One sec, checking.", "Hang on, let me see.", "Let me think on that.", "Hold on a moment."
        },
        {
            "Dame un segundo.", "Dejame revisar eso.", "A ver.", "Ya lo miro.",
            "Un segundito.", "Esperame un toque.", "Dejame pensar.", "Ahí lo reviso."
        }
    };
    static final String[] STILL_WAITING = {"Still checking on that.", "Sigo revisando eso."};
    static final String[][] INTROS = {
        {"Let's look at the sky.", "Let's hear the rhythm.", "Let's hear the chord.", "Here we go."},
        {"Veamos el cielo.", "Vamos con el ritmo.", "Escuchemos el acorde.", "Dale."}
    };
    static final String[][] LINES = {
        {
            "Let me check that.", "Give me a second.", "Let me look into it.", "Let me go through it.",
            "One sec, checking.", "Hang on, let me see.", "Let me think on that.", "Hold on a moment.",
            "Still checking on that.", "Let's look at the sky.", "Let's hear the rhythm.",
            "Let's hear the chord.", "Here we go.", "I hear you."
        },
        {
            "Dame un segundo.", "Dejame revisar eso.", "A ver.", "Ya lo miro.",
            "Un segundito.", "Esperame un toque.", "Dejame pensar.", "Ahí lo reviso.",
            "Sigo revisando eso.", "Veamos el cielo.", "Vamos con el ritmo.",
            "Escuchemos el acorde.", "Dale.", "Te escucho."
        }
    };

    static final String[] DEFAULT_VOICES = {"alba", "lola"};
    static final String[] PREVIEWS = {"Hi, I'm Molty. This is how I sound.", "Hola, soy Molty. Así suena mi voz."};

    private static final Object EOF = new Object();

    private static final class Prepared {
        final BlockingQueue<Object> chunks = new LinkedBlockingQueue<>();
        volatile boolean cancelled;
    }

    final int port;
    final ConcurrentHashMap<String, byte[]> clips = new ConcurrentHashMap<>();
    /** Recent first parts of Piper lines (a reply's opening repeats across turns), played at once when they recur. */
    private final Map<String, byte[]> openers = Collections.synchronizedMap(new LinkedHashMap<String, byte[]>(64, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, byte[]> eldest) { return size() > 64; }
    });
    private final ConcurrentHashMap<String, Prepared> prepared = new ConcurrentHashMap<>();
    private final ExecutorService prepPool = Executors.newSingleThreadExecutor();
    private final java.util.concurrent.atomic.AtomicInteger busy = new java.util.concurrent.atomic.AtomicInteger();

    /** Waits until no line is being synthesized or queued, so background model work never starves the voice. */
    void awaitIdle(long maxMs) throws InterruptedException {
        long deadline = System.currentTimeMillis() + maxMs;
        while (busy.get() > 0 && System.currentTimeMillis() < deadline) Thread.sleep(50);
    }
    Speech(int port) { this.port = port; }

    /** Each language's voice, and whether it is a Piper model (Spanish Piper lines are split for a faster start). */
    private final String[] voices = DEFAULT_VOICES.clone();
    private final boolean[] piper = {false, false};
    private final ExecutorService warmer = Executors.newSingleThreadExecutor();

    /** Voices this phone can speak in a language: Pocket reference clips for both, Piper models for Spanish. */
    static List<String> voices(File models, int language) {
        List<String> names = new ArrayList<>();
        if (new File(models, "alba.wav").isFile()) names.add("alba");
        if (language == 1 && new File(models, "lola.wav").isFile()) names.add("lola");
        if (language == 1 && new File(models, "daniela").isDirectory()) names.add("daniela");
        File[] found = new File(models, "voices").listFiles();
        if (found != null) {
            Arrays.sort(found);
            for (File file : found) {
                String name = file.getName();
                if (file.isFile() && name.endsWith(".wav")) names.add(name.substring(0, name.length() - 4));
                else if (language == 1 && new File(file, "model.onnx").isFile()) names.add(name);
            }
        }
        return names;
    }

    static String voice(android.content.SharedPreferences saved, int language) {
        return saved.getString(language == 1 ? "voice_es" : "voice_en", DEFAULT_VOICES[language]);
    }

    /** Makes a voice the language's voice from the next line on; cached lines in the old voice are dropped. */
    boolean use(int language, String name) throws IOException {
        String kind;
        try (Connection connection = open('V')) {
            connection.output.write(language == 1 ? 'S' : 'E');
            connection.write(name.getBytes(StandardCharsets.UTF_8));
            kind = new String(connection.read(), StandardCharsets.UTF_8);
        }
        if (!"piper".equals(kind) && !"pocket".equals(kind)) return false;
        voices[language] = name;
        piper[language] = "piper".equals(kind);
        clips.keySet().removeIf(key -> key.startsWith(language + ":"));
        synchronized (openers) { openers.keySet().removeIf(key -> key.startsWith(language + ":")); }
        return true;
    }

    String current(int language) { return voices[language]; }

    /** Switches voice and re-renders the fixed lines in the background; turns meanwhile speak live in the new voice. */
    boolean choose(int language, String name) throws IOException {
        if (!use(language, name)) return false;
        try { warmer.execute(() -> { try { warm(language); } catch (IOException ignored) {} }); }
        catch (RejectedExecutionException ignored) {}
        return true;
    }

    /** Speaks a short line in any voice without changing Molty's. */
    void preview(String name, int language, Audio audio) throws IOException {
        try (Connection connection = open('P')) {
            connection.output.write(language == 1 ? 'S' : 'E');
            connection.write(name.getBytes(StandardCharsets.UTF_8));
            stream(connection, PREVIEWS[language], audio);
        }
    }

    Connection open(char command) throws IOException { return new Connection(port, command); }

    interface Audio { void send(byte[] pcm) throws IOException; }

    /** Voices a word and drops it, so a voice swapped out since the last turn is back before the reply. */
    void wake(int language) {
        try { render(language == 1 ? "Sí." : "Yes.", language, pcm -> {}); } catch (IOException ignored) {}
    }

    void warm() throws IOException {
        for (int language = 0; language < LINES.length; language++) warm(language);
    }

    private void warm(int language) throws IOException {
        String voice = voices[language];
        for (String line : LINES[language]) {
            ByteArrayOutputStream audio = new ByteArrayOutputStream();
            for (int attempt = 0; attempt < 2; attempt++) {
                audio.reset();
                synthesize(line, language, audio::write);
                if (!voice.equals(voices[language])) return;
                if (audio.size() < maxBytes(line)) {
                    clips.put(language + ":" + line, audio.toByteArray());
                    break;
                }
            }
        }
    }

    void prepare(String line, int language) {
        if (line == null || line.isEmpty()) return;
        String key = language + ":" + line;
        if (clips.containsKey(key) || prepared.containsKey(key)) return;
        Prepared item = new Prepared();
        if (prepared.putIfAbsent(key, item) != null) return;
        busy.incrementAndGet();
        try {
            prepPool.execute(() -> {
                if (item.cancelled) { prepared.remove(key, item); busy.decrementAndGet(); return; }
                try {
                    synthesizeDirect(line, language, pcm -> {
                        if (item.cancelled) throw new IOException("Cancelled");
                        item.chunks.offer(pcm);
                    });
                    item.chunks.offer(EOF);
                } catch (Exception e) {
                    item.chunks.offer(e);
                } finally {
                    busy.decrementAndGet();
                }
            });
        } catch (RejectedExecutionException ignored) {
            prepared.remove(key, item);
            busy.decrementAndGet();
        }
    }

    void cancelPrepared(String line, int language) {
        if (line == null || line.isEmpty()) return;
        Prepared item = prepared.remove(language + ":" + line);
        if (item != null) item.cancelled = true;
    }

    void close() {
        for (Prepared item : prepared.values()) item.cancelled = true;
        prepared.clear();
        prepPool.shutdownNow();
        warmer.shutdownNow();
    }

    void synthesize(String line, int language, Audio audio) throws IOException {
        String key = language + ":" + line;
        byte[] cached = clips.get(key);
        if (cached != null) {
            audio.send(cached);
            return;
        }
        Prepared ready = prepared.remove(key);
        if (ready != null) {
            try {
                while (true) {
                    Object item = ready.chunks.poll(15, TimeUnit.SECONDS);
                    if (item == null) throw new IOException("TTS timed out");
                    if (item == EOF) return;
                    if (item instanceof IOException) throw (IOException) item;
                    if (item instanceof Exception) throw new IOException(((Exception) item).getMessage(), (Exception) item);
                    audio.send((byte[]) item);
                }
            } catch (InterruptedException e) {
                ready.cancelled = true;
                Thread.currentThread().interrupt();
                throw new IOException("Cancelled", e);
            }
        }
        busy.incrementAndGet();
        try { synthesizeDirect(line, language, audio); }
        finally { busy.decrementAndGet(); }
    }

    private void synthesizeDirect(String line, int language, Audio audio) throws IOException {
        if (!piper[language]) {
            render(line, language, audio);
            return;
        }
        int split = firstPart(line);
        String key = language + ":" + (split > 0 ? line.substring(0, split) : line);
        byte[] opener = openers.get(key);
        if (opener != null) audio.send(opener);
        else {
            ByteArrayOutputStream kept = new ByteArrayOutputStream();
            render(key.substring(2), language, pcm -> { kept.write(pcm); audio.send(pcm); });
            openers.put(key, kept.toByteArray());
        }
        if (split > 0) render(line.substring(split).trim(), language, audio);
    }

    /**
     * Where to cut a Piper line so its first part is voiced sooner, or -1: Piper voices a whole sentence before its
     * first audio, so a line splits after its first clause or a few words. Pocket streams, so it needs no cut.
     */
    static int firstPart(String line) {
        java.util.regex.Matcher words = java.util.regex.Pattern.compile("\\S+").matcher(line);
        List<Integer> ends = new ArrayList<>();
        while (words.find()) ends.add(words.end());
        int count = ends.size();
        for (int i = 1; i < Math.min(count - 1, 4); i++) {
            if (",.!?;:".indexOf(line.charAt(ends.get(i) - 1)) >= 0) return ends.get(i);
        }
        return count >= 3 ? ends.get(count <= 4 ? 1 : 2) : -1;
    }

    private static int maxBytes(String text) {
        return (int) (Math.max(4, text.split("\\s+").length * 0.7 + 1) * 32000);
    }

    private void render(String line, int language, Audio audio) throws IOException {
        try (Connection connection = open(language == 1 ? 'S' : 'E')) {
            stream(connection, line, audio);
        }
    }

    private static void stream(Connection connection, String line, Audio audio) throws IOException {
        connection.write(line.getBytes(StandardCharsets.UTF_8));
        if (little(connection.read()).getInt() != 16000) throw new IOException("Unexpected TTS sample rate");
        boolean sent = false;
        int remaining = maxBytes(line);
        byte[] data;
        while ((data = connection.read()).length != 0) {
            ByteBuffer samples = little(data);
            ByteBuffer pcm = ByteBuffer.allocate(data.length / 2).order(ByteOrder.LITTLE_ENDIAN);
            while (samples.remaining() >= 4) {
                float sample = samples.getFloat();
                pcm.putShort((short) Math.round(Math.max(-1f, Math.min(1f, sample)) * 32767));
            }
            if (pcm.position() != 0) {
                byte[] clip = java.util.Arrays.copyOf(pcm.array(), Math.min(remaining, pcm.position()));
                audio.send(clip);
                remaining -= clip.length;
                sent = true;
                if (remaining == 0) return;
            }
        }
        if (!sent) throw new IOException("TTS returned no PCM");
    }

    static ByteBuffer little(byte[] data) { return ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN); }

    static final class Connection implements Closeable {
        final Socket socket;
        final DataInputStream input;
        final DataOutputStream output;

        Connection(int port, char command) throws IOException {
            socket = new Socket();
            try {
                socket.connect(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 1000);
                socket.setSoTimeout(15000);
                input = new DataInputStream(socket.getInputStream());
                output = new DataOutputStream(socket.getOutputStream());
                output.write(command);
            } catch (IOException e) {
                socket.close();
                throw e;
            }
        }

        void write(byte[] pcm) throws IOException {
            output.writeInt(Integer.reverseBytes(pcm.length));
            output.write(pcm);
        }

        byte[] read() throws IOException {
            int length = Integer.reverseBytes(input.readInt());
            if (length < 0 || length > 8 * 1024 * 1024) throw new IOException("Invalid speech packet");
            byte[] bytes = new byte[length];
            input.readFully(bytes);
            return bytes;
        }

        String text() throws Exception {
            return new JSONObject(new String(read(), StandardCharsets.UTF_8)).getString("text").trim();
        }

        @Override public void close() throws IOException { socket.close(); }
    }
}
