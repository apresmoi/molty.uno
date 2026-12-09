package uno.molty.android;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class PhoneAgentTest {
    @Test public void theAgentMayAskMoltyOnlyForItsSkills() {
        for (String ok : new String[] {"astro chart 1985-03-03T09:30-03:00", "astro chart", "waves E minor", "waves Bb major",
                "rhythm bossa-nova", "screen clear", "atlas orion"}) {
            assertTrue(ok, ok.matches(PhoneAgent.ACTIONS));
        }
        for (String no : new String[] {"waves H minor", "astro chart June 6", "send email", "rhythm samba; screen clear"}) {
            assertFalse(no, no.matches(PhoneAgent.ACTIONS));
        }
    }
}
