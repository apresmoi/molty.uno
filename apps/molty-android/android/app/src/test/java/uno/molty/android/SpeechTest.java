package uno.molty.android;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class SpeechTest {
    @Test public void piperSplitsAfterTheFirstClauseOrAFewWords() {
        String line = "Marte está en Géminis ahora mismo.";
        assertEquals("Marte está en", line.substring(0, Speech.firstPart(line)));
        String clause = "Sí, claro que sí.";
        assertEquals("Sí, claro", clause.substring(0, Speech.firstPart(clause)));
        assertEquals(-1, Speech.firstPart("Hola Molty."));
    }
}
