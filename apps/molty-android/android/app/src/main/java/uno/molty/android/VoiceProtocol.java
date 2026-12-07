package uno.molty.android;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import org.json.JSONObject;

final class VoiceProtocol {
    static JSONObject json(Object... fields) {
        try {
            JSONObject result = new JSONObject();
            for (int i = 0; i < fields.length; i += 2) result.put((String) fields[i], fields[i + 1]);
            return result;
        } catch (org.json.JSONException e) {
            throw new IllegalArgumentException(e);
        }
    }

    static final class Frame {
        final String id;
        final byte[] pcm;
        Frame(String id, byte[] pcm) { this.id = id; this.pcm = pcm; }
    }

    static Frame decode(byte[] wire) throws org.json.JSONException {
        int split = 0;
        while (split < wire.length && split <= 512 && wire[split] != '\n') split++;
        if (split > 512) throw new IllegalArgumentException("Invalid audio header");
        JSONObject header = new JSONObject(new String(wire, 0, split, StandardCharsets.UTF_8));
        String id = header.getString("s");
        int start = Math.min(wire.length, split + 1);
        int size = wire.length - start;
        if (id.isEmpty() || id.length() > 128 || header.getInt("seq") < 0 ||
            !"pcm16".equals(header.getString("kind")) || header.getInt("rate") != 16000 ||
            size > 16384 || size % 2 != 0) throw new IllegalArgumentException("Invalid audio frame");
        return new Frame(id, Arrays.copyOfRange(wire, start, wire.length));
    }

    static byte[] encode(String id, int seq, byte[] pcm, boolean end) {
        byte[] head = json("s", id, "seq", seq, "kind", "pcm16", "rate", 16000, "end", end)
            .toString().getBytes(StandardCharsets.UTF_8);
        return ByteBuffer.allocate(head.length + 1 + pcm.length).put(head).put((byte) '\n').put(pcm).array();
    }

    static double rms(byte[] pcm) {
        ByteBuffer samples = ByteBuffer.wrap(pcm).order(ByteOrder.LITTLE_ENDIAN);
        double squares = 0;
        while (samples.remaining() >= 2) {
            double sample = samples.getShort() / 32768.0;
            squares += sample * sample;
        }
        return Math.sqrt(squares / Math.max(1, pcm.length / 2));
    }

    static final class EndRule {
        /** Quiet that opens a pause: the final pass starts here, while the turn stays open. */
        static final int PAUSE_MS = 160;
        /** Quiet that ends a turn whose transcript is not known yet. */
        static final int HOLD_MS = 1500;
        private static final int FRAME_SAMPLES = 1280;
        private int samples, frames, loud, firstLoud, lastLoud, firstWord, pausedAt = -1;
        private double squares, floor = Double.NaN;
        boolean fired;
        /** Quiet needed to end the turn; negative means decide from the audio alone. */
        volatile int waitMs = -1;

        /** True from the first pause until speech resumes or the turn ends. */
        boolean paused() { return pausedAt >= 0 && !fired; }
        int speechMs() { return Math.max(0, lastLoud - firstLoud) * 80; }

        int quietMs() { return (frames - Math.max(lastLoud, firstWord)) * 80; }
        int trimBytes() { return Math.max(0, firstLoud - 5) * FRAME_SAMPLES * 2; }

        String feed(byte[] pcm, boolean hasText, int noSpeechMs) {
            ByteBuffer audio = ByteBuffer.wrap(pcm).order(ByteOrder.LITTLE_ENDIAN);
            while (audio.remaining() >= 2) {
                double sample = audio.getShort() / 32768.0;
                squares += sample * sample;
                if (++samples == FRAME_SAMPLES) {
                    double db = 20 * Math.log10(Math.sqrt(squares / FRAME_SAMPLES) + 1e-9);
                    floor = Double.isNaN(floor) ? db : Math.min(db, floor + 0.05);
                    frames++;
                    if (db > floor + 12 && db > -55) {
                        if (loud++ == 0) firstLoud = frames;
                        lastLoud = frames;
                    }
                    samples = 0;
                    squares = 0;
                }
            }
            if (hasText && loud == 0 && firstWord == 0) firstWord = frames;
            int quietMs = (frames - Math.max(lastLoud, firstWord)) * 80;
            boolean spoke = hasText || loud >= 3;
            if (fired) return null;
            if (pausedAt >= 0 && lastLoud > pausedAt) pausedAt = -1;
            if (spoke && pausedAt < 0 && quietMs >= PAUSE_MS) pausedAt = Math.max(lastLoud, firstWord);
            int silence = waitMs >= 0 ? waitMs : lastLoud - firstLoud >= 46 ? 1080 : PAUSE_MS;
            if (spoke && quietMs >= silence) {
                fired = true;
                return "silence";
            }
            if (!spoke && noSpeechMs >= 1000 && noSpeechMs <= 10000 && quietMs >= noSpeechMs) {
                fired = true;
                return "no_speech";
            }
            return null;
        }

        /**
         * Quiet to wait after the final transcript of a pause: a question hands the turn over at once,
         * an unfinished clause waits longest, and a long statement waits out a breath between sentences.
         */
        static int waitFor(String text, int speechMs) {
            String clean = text.trim();
            if (clean.isEmpty()) return HOLD_MS;
            String[] words = clean.toLowerCase(java.util.Locale.ROOT).replaceAll("[^\\p{L}\\p{N}' ]", " ").trim().split("\\s+");
            if (UNFINISHED.contains(words[words.length - 1]) || clean.endsWith(",")) return HOLD_MS;
            if (clean.endsWith("?")) return 0;
            return speechMs >= 3000 ? 1100 : 600;
        }

        private static final java.util.Set<String> UNFINISHED = new java.util.HashSet<>(java.util.Arrays.asList(
            "a", "an", "the", "and", "or", "but", "so", "because", "if", "when", "that", "which", "who", "to", "of",
            "in", "on", "at", "for", "with", "from", "about", "into", "my", "your", "our", "their", "his", "her", "its",
            "is", "are", "was", "were", "be", "been", "have", "has", "had", "will", "would", "can", "could", "should",
            "i", "we", "you", "they", "it", "this", "these", "those", "than", "as", "like", "um", "uh", "then",
            "el", "la", "los", "las", "un", "una", "unos", "unas", "y", "o", "pero", "porque", "si", "que", "de",
            "del", "al", "en", "con", "por", "para", "sin", "sobre", "mi", "tu", "su", "mis", "tus", "sus", "nuestro",
            "nuestra", "es", "son", "está", "están", "fue", "era", "hay", "como", "cómo", "cuando", "donde", "quiero",
            "yo", "vos", "este", "esta", "ese", "esa", "eh", "entonces", "más", "muy"));
    }
}
