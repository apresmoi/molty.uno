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
        private static final int FRAME_SAMPLES = 1280;
        private int samples, frames, loud, firstLoud, lastLoud, firstWord;
        private double squares, floor = Double.NaN;
        boolean fired;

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
            int silence = lastLoud - firstLoud >= 30 ? 1240 : 160;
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
    }
}
