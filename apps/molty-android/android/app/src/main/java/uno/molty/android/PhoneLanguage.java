package uno.molty.android;

import java.io.*;
import java.nio.*;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.*;

final class PhoneLanguage {
    private static final Set<String> AMBIGUOUS = new HashSet<>(Arrays.asList(
        "ok", "okay", "o k", "dale", "no", "ah", "oh", "hm", "hmm", "mm", "mhm", "mm hm"));
    private final IntBuffer transitions, rows, features;
    private final FloatBuffer weights;
    private final float prior;

    PhoneLanguage(File file) throws IOException {
        try (FileChannel input = new FileInputStream(file).getChannel()) {
            ByteBuffer data = input.map(FileChannel.MapMode.READ_ONLY, 0, input.size()).order(ByteOrder.LITTLE_ENDIAN);
            if (data.remaining() < 20 || data.getInt() != 0x474e4c4d) throw new IOException("Invalid language model");
            int moves = data.getInt(), states = data.getInt(), count = data.getInt();
            prior = data.getFloat();
            if (moves <= 0 || states <= 0 || count <= 0 || 4L * (moves + 2L * states + count) != data.remaining()) {
                throw new IOException("Invalid language model size");
            }
            IntBuffer ints = data.asIntBuffer();
            transitions = ints.slice();
            ints.position(moves);
            rows = ints.slice();
            ints.position(moves + states);
            features = ints.slice();
            data.position(20 + 4 * (moves + 2 * states));
            weights = data.asFloatBuffer();
        }
    }

    static String words(String text) {
        return text.toLowerCase(Locale.ROOT).replaceAll("[^\\p{L}]+", " ").trim();
    }

    static boolean ambiguous(String text) { return AMBIGUOUS.contains(words(text)); }

    int classify(String text, int unknown) {
        String words = words(text);
        if (words.isEmpty() || AMBIGUOUS.contains(words)) return unknown;
        switch (words) {
            case "hello": case "hi": case "hey": return 0;
            case "hola": case "bien": case "decime": return 1;
            default: break;
        }
        if (text.equals(text.toUpperCase(Locale.ROOT))) text = text.toLowerCase(Locale.ROOT);
        byte[] bytes = Normalizer.normalize(text, Normalizer.Form.NFC).getBytes(StandardCharsets.UTF_8);
        Map<Integer, Integer> counts = new HashMap<>();
        int state = 0;
        for (byte value : bytes) {
            state = transitions.get((rows.get(state) << 8) | (value & 255));
            int feature = features.get(state);
            if (feature >= 0) counts.merge(feature, 1, Integer::sum);
        }
        if (counts.isEmpty()) return unknown;
        double score = prior;
        for (Map.Entry<Integer, Integer> feature : counts.entrySet()) {
            score += Math.log1p(feature.getValue()) * weights.get(feature.getKey());
        }
        return Math.abs(score) < Math.log(4) * Math.sqrt(bytes.length) ? unknown : score > 0 ? 0 : 1;
    }
}
