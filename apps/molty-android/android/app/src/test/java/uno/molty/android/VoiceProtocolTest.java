package uno.molty.android;

import java.util.Arrays;
import org.junit.Test;
import static org.junit.Assert.*;

public class VoiceProtocolTest {
    @Test public void audioFrameRoundTrip() throws Exception {
        byte[] pcm = {1, 2, 3, 4};
        VoiceProtocol.Frame frame = VoiceProtocol.decode(VoiceProtocol.encode("listen", 2, pcm, false));
        assertEquals("listen", frame.id);
        assertArrayEquals(pcm, frame.pcm);
    }

    @Test public void endsOnceAfterSpeech() {
        VoiceProtocol.EndRule rule = new VoiceProtocol.EndRule();
        assertNull(rule.feed(new byte[2560], false, 0));
        byte[] spoken = new byte[7680];
        Arrays.fill(spoken, (byte) 20);
        assertNull(rule.feed(spoken, false, 0));
        assertNull(rule.feed(new byte[2560], true, 0));
        assertEquals("silence", rule.feed(new byte[2560], true, 0));
        assertNull(rule.feed(new byte[7680], true, 0));
    }

    @Test public void normalSentenceEndsPromptly() {
        VoiceProtocol.EndRule rule = new VoiceProtocol.EndRule();
        assertNull(rule.feed(new byte[2560], false, 0));
        byte[] spoken = new byte[2560 * 40];
        Arrays.fill(spoken, (byte) 20);
        assertNull(rule.feed(spoken, true, 0));
        assertEquals("silence", rule.feed(new byte[2560 * 2], true, 0));
    }

    @Test public void sustainedSpeechKeepsAOneSecondPauseOpen() {
        VoiceProtocol.EndRule rule = new VoiceProtocol.EndRule();
        assertNull(rule.feed(new byte[2560], false, 0));
        byte[] spoken = new byte[2560 * 50];
        Arrays.fill(spoken, (byte) 20);
        assertNull(rule.feed(spoken, true, 0));
        assertNull(rule.feed(new byte[2560 * 12], true, 0));
        assertNull(rule.feed(spoken, true, 0));
        assertEquals("silence", rule.feed(new byte[2560 * 14], true, 0));
    }

    @Test public void silenceNeedsAnExplicitTimeout() {
        VoiceProtocol.EndRule rule = new VoiceProtocol.EndRule();
        for (int i = 0; i < 12; i++) assertNull(rule.feed(new byte[2560], false, 1000));
        assertEquals("no_speech", rule.feed(new byte[2560], false, 1000));
        assertNull(new VoiceProtocol.EndRule().feed(new byte[33280], false, 0));
    }
}
