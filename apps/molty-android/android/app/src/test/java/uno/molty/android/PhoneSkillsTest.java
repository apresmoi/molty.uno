package uno.molty.android;

import static org.junit.Assert.assertEquals;

import java.util.Map;
import org.junit.Test;

public class PhoneSkillsTest {
    @Test
    public void aStopActsOnWhateverIsSounding() {
        // Live: the samba played, the chord had faded, and the router named the chord's stop.
        assertEquals("rhythm stop", PhoneSkills.stopFor("waves stop", Map.of("wave", false, "rhythm", true)));
        assertEquals("waves stop", PhoneSkills.stopFor("waves stop", Map.of("wave", true, "rhythm", true)));
        assertEquals("waves stop", PhoneSkills.stopFor("waves stop", Map.of("wave", false, "rhythm", false)));
        assertEquals("waves stop", PhoneSkills.stopFor("waves stop", Map.of()));
        assertEquals("rhythm slower", PhoneSkills.stopFor("rhythm slower", Map.of("wave", true)));
    }
}
