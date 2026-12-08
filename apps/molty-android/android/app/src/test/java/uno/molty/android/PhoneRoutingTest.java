package uno.molty.android;

import org.junit.Test;
import static org.junit.Assert.*;

public class PhoneRoutingTest {
    @Test public void longTurnGoesToTheAgentWithoutTheRouter() throws Exception {
        String longTurn = "I looked at the build before lunch and made a few notes about what happened on the server, "
            + "and I would like to know which logs we should compare.";
        assertEquals("delegate", PhoneRouting.choose(1, longTurn, "", 0));   // port 1: no router there to ask
    }
}
