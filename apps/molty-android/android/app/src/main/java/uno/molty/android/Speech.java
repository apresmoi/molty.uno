package uno.molty.android;

import java.io.*;
import java.net.*;
import java.nio.*;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONObject;

final class Speech {
    static final String[][] LINES = {
        {"Let me check that.", "Give me a second.", "Let me look into it.", "Let me go through it.", "I hear you.", "Let me think.", "One moment."},
        {"Dame un segundo.", "Dejame revisar eso.", "A ver.", "Ya lo miro.", "Te escucho.", "Un momento."}
    };

    final int port;
    final ConcurrentHashMap<String, byte[]> clips = new ConcurrentHashMap<>();
    Speech(int port) { this.port = port; }

    Connection open(char command) throws IOException { return new Connection(port, command); }

    interface Audio { void send(byte[] pcm) throws IOException; }

    void warm() throws IOException {
        for (int language = 0; language < LINES.length; language++) {
            for (String line : LINES[language]) {
                ByteArrayOutputStream audio = new ByteArrayOutputStream();
                for (int attempt = 0; attempt < 2; attempt++) {
                    audio.reset();
                    synthesize(line, language, audio::write);
                    if (audio.size() < maxBytes(line)) {
                        clips.put(language + ":" + line, audio.toByteArray());
                        break;
                    }
                }
            }
        }
    }

    void synthesize(String line, int language, Audio audio) throws IOException {
        byte[] cached = clips.get(language + ":" + line);
        if (cached != null) {
            audio.send(cached);
            return;
        }
        if (language == 1) {
            java.util.regex.Matcher words = java.util.regex.Pattern.compile("\\S+").matcher(line);
            int[] ends = new int[4];
            int count = 0;
            while (words.find()) {
                if (count < ends.length) ends[count] = words.end();
                count++;
            }
            if (count >= 3) {
                int split = ends[count <= 4 ? 1 : 2];
                for (int i = 1; i < Math.min(count - 1, ends.length); i++) {
                    if (",.!?;:".indexOf(line.charAt(ends[i] - 1)) >= 0) {
                        split = ends[i];
                        break;
                    }
                }
                render(line.substring(0, split), language, audio);
                render(line.substring(split).trim(), language, audio);
                return;
            }
        }
        render(line, language, audio);
    }

    private static int maxBytes(String text) {
        return (int) (Math.max(4, text.split("\\s+").length * 0.7 + 1) * 32000);
    }

    private void render(String line, int language, Audio audio) throws IOException {
        try (Connection connection = open(language == 1 ? 'S' : 'E')) {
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
