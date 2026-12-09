package uno.molty.android;

import static org.junit.Assert.assertEquals;

import java.io.*;
import java.net.*;
import java.nio.*;
import java.util.*;
import org.junit.Test;

public class SpeechTest {
    @Test public void piperSplitsAfterTheFirstClauseOrAFewWords() {
        String line = "Marte está en Géminis ahora mismo.";
        assertEquals("Marte está en", line.substring(0, Speech.firstPart(line)));
        String clause = "Sí, claro que sí.";
        assertEquals("Sí, claro", clause.substring(0, Speech.firstPart(clause)));
        assertEquals(-1, Speech.firstPart("Hola Molty."));
    }

    @Test public void aRepeatedOpeningPlaysWithoutBeingVoicedAgain() throws Exception {
        List<String> voiced = Collections.synchronizedList(new ArrayList<>());
        try (ServerSocket server = new ServerSocket(0, 8, InetAddress.getLoopbackAddress())) {
            // The speech server: 'V', a language and a name, then the voice's kind; or 'S', a line, then
            // 16 kHz rate, one float, end.
            Thread fake = new Thread(() -> {
                while (true) {
                    try (Socket c = server.accept()) {
                        DataInputStream in = new DataInputStream(c.getInputStream());
                        DataOutputStream out = new DataOutputStream(c.getOutputStream());
                        boolean choose = in.read() == 'V';
                        if (choose) in.read();
                        byte[] line = new byte[Integer.reverseBytes(in.readInt())];
                        in.readFully(line);
                        if (!choose) voiced.add(new String(line, "UTF-8"));
                        byte[][] reply = choose ? new byte[][] {"piper".getBytes("UTF-8")}
                            : new byte[][] {le(16000), le(Float.floatToIntBits(0.5f)), new byte[0]};
                        for (byte[] packet : reply) {
                            out.writeInt(Integer.reverseBytes(packet.length));
                            out.write(packet);
                        }
                    } catch (IOException e) { return; }
                }
            });
            fake.setDaemon(true);
            fake.start();
            Speech speech = new Speech(server.getLocalPort());
            speech.use(1, "daniela");   // Piper: Spanish lines split after the first clause
            ByteArrayOutputStream first = new ByteArrayOutputStream(), again = new ByteArrayOutputStream();
            speech.synthesize("Acá va una samba, a cien pulsos.", 1, first::write);
            speech.synthesize("Acá va una samba, a noventa pulsos.", 1, again::write);
            assertEquals(Arrays.asList("Acá va una samba,", "a cien pulsos.", "a noventa pulsos."), voiced);
            assertEquals(first.size(), again.size());
        }
    }

    private static byte[] le(int value) { return ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(value).array(); }
}
