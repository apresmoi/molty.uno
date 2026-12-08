package uno.molty.android;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class SpeechTest {
    @Test public void pocketSplitsOnlyAtAnEarlyClause() {
        String line = "Orion is in the east, 4 degrees up. It's highest at 00:21.";
        assertEquals("Orion is in the east,", line.substring(0, Speech.firstPart(line, false)));
        assertEquals(-1, Speech.firstPart("Builds usually fail because of a missing dependency.", false));
        assertEquals(-1, Speech.firstPart("Yes, sure.", false));
        assertEquals(-1, Speech.firstPart("My name is Molty.", false));
    }

    @Test public void piperSplitsAfterTheFirstClauseOrAFewWords() {
        String line = "Marte está en Géminis ahora mismo.";
        assertEquals("Marte está en", line.substring(0, Speech.firstPart(line, true)));
        String clause = "Sí, claro que sí.";
        assertEquals("Sí, claro", clause.substring(0, Speech.firstPart(clause, true)));
        assertEquals(-1, Speech.firstPart("Hola Molty.", true));
    }
}
