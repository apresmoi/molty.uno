package uno.molty.android;

import org.junit.Test;
import static org.junit.Assert.*;

public class PhoneRoutingTest {
    @Test public void longTurnGoesToTheAgentWithoutTheRouter() throws Exception {
        String longTurn = "I looked at the build before lunch and made a few notes about what happened on the server, "
            + "and I would like to know which logs we should compare.";
        assertEquals("delegate", PhoneRouting.choose(1, longTurn, "", 0));   // port 1: no router there to ask
    }

    @Test public void aChartForABirthDateGoesToTheAgent() throws Exception {
        assertEquals("delegate", PhoneRouting.choose(1, "My chart is for the 3rd of March, 1985. I was born in Rosario.", "", 0));
        assertEquals("delegate", PhoneRouting.choose(1, "Mi carta natal es del 3 de marzo de 1985, mostrala.", "", 1));
        assertEquals("tool waves E minor", PhoneRouting.choose(1, "toca mi menor", "", 1));
    }

    @Test
    public void whyQuestionsNeverGoToASkill() {
        assertEquals("delegate", PhoneRouting.asked("Can you tell me why the sky looks blue during the day?", "tool atlas tonight"));
        assertEquals("delegate", PhoneRouting.asked("¿Por qué el cielo es azul?", "tool astro tonight"));
        assertEquals("tool atlas orion", PhoneRouting.asked("Show me Orion.", "tool atlas orion"));
        assertEquals("tool rhythm samba", PhoneRouting.asked("Tocá una samba porque me aburro.", "tool rhythm samba"));
        assertEquals("answer Because of Rayleigh scattering.", PhoneRouting.asked("Why is the sky blue?", "answer Because of Rayleigh scattering."));
    }
}
