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

    @Test public void longTurnPausePassReadsOnlyTheTail() {
        int second = 16000 * 2;
        assertEquals(second, VoiceProtocol.EndRule.pauseFrom(9 * second, second));
        assertEquals(4 * second, VoiceProtocol.EndRule.pauseFrom(12 * second, second));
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

    @Test public void pauseHoldsTheTurnUntilTheTranscriptDecides() {
        VoiceProtocol.EndRule rule = new VoiceProtocol.EndRule();
        rule.waitMs = VoiceProtocol.EndRule.HOLD_MS;
        assertNull(rule.feed(new byte[2560], false, 0));
        byte[] spoken = new byte[2560 * 20];
        Arrays.fill(spoken, (byte) 20);
        assertNull(rule.feed(spoken, true, 0));
        assertNull(rule.feed(new byte[2560 * 2], true, 0));
        assertTrue(rule.paused());
        assertNull(rule.feed(new byte[2560 * 5], true, 0));
        assertNull(rule.feed(spoken, true, 0));
        assertFalse(rule.paused());
        rule.waitMs = 0;
        assertEquals("silence", rule.feed(new byte[2560 * 2], true, 0));
    }

    @Test public void transcriptSetsTheWait() {
        assertEquals(0, VoiceProtocol.EndRule.waitFor("What is your name?", 1200));
        assertEquals(1500, VoiceProtocol.EndRule.waitFor("Antes de cambiar como hacemos el", 2000));
        assertEquals(1500, VoiceProtocol.EndRule.waitFor("I looked at the build and", 2000));
        assertEquals(250, VoiceProtocol.EndRule.waitFor("My sister's name is Clara.", 1500));
        assertEquals(250, VoiceProtocol.EndRule.waitFor("Y reviso primero antes de volver a correrlo.", 2500));
        assertEquals(1100, VoiceProtocol.EndRule.waitFor("I was checking the new release and found something strange in the first report.", 4000));
        assertEquals(250, VoiceProtocol.EndRule.waitFor("There was one failed run, and I would like to know which logs we should compare.", 5000));
        assertEquals(1500, VoiceProtocol.EndRule.waitFor("Before we change the release workflow.", 2000));
        assertEquals(0, VoiceProtocol.EndRule.waitFor("When would you decide to roll back?", 1800));
        assertEquals(1500, VoiceProtocol.EndRule.waitFor("Can you tell me?", 1200));
        assertEquals(1500, VoiceProtocol.EndRule.waitFor("¿Me podés decir... sabés?", 1200));
        assertEquals(0, VoiceProtocol.EndRule.waitFor("Can you tell me the time?", 1200));
        assertEquals(0, VoiceProtocol.EndRule.waitFor("¿Cuándo hacemos el deploy?", 1800));
        assertEquals(700, VoiceProtocol.EndRule.waitFor("my sister is called Clara", 1500));
    }

    @Test public void oneOrTwoWordsWaitOutACommasBreath() {
        assertEquals(VoiceProtocol.EndRule.SHORT_MS, VoiceProtocol.EndRule.waitFor("No?", 400));
        assertEquals(VoiceProtocol.EndRule.SHORT_MS, VoiceProtocol.EndRule.waitFor("Por favor.", 600));
        assertEquals(0, VoiceProtocol.EndRule.waitFor("Where is Mars?", 900));
        assertEquals(VoiceProtocol.EndRule.SHORT_MS, VoiceProtocol.EndRule.waitFor("Hola Molty.", 700));
        assertEquals(VoiceProtocol.EndRule.SHORT_MS, VoiceProtocol.EndRule.waitFor("Bueno.", 400));
    }

    @Test public void aQuestionMayEndOnAPreposition() {
        assertEquals(0, VoiceProtocol.EndRule.waitFor("What sign is Mars in?", 1200));
        assertEquals(1500, VoiceProtocol.EndRule.waitFor("What sign is Mars in", 1200));
    }

    @Test public void aRequestAtTheEndHandsTheTurnOver() {
        assertEquals(250, VoiceProtocol.EndRule.waitFor(
            "Mi carta natal es del 3 de marzo de 1985, a las nueve y media de la mañana, en Rosario. Mostrala.", 6000));
    }

    @Test public void aShortCommandIsTheWholeTurn() {
        assertEquals(250, VoiceProtocol.EndRule.waitFor("Stop.", 400));
        assertEquals(250, VoiceProtocol.EndRule.waitFor("Cerrá esto.", 600));
        assertEquals(250, VoiceProtocol.EndRule.waitFor("Gracias.", 500));
    }
}
