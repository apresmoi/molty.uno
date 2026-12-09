package uno.molty.android;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class PhoneLanguageTest {
    @Test public void shortGreetingsTakeTheirOpenersLanguage() {
        assertEquals(1, PhoneLanguage.opener(PhoneLanguage.words("Hola Morty.")));
        assertEquals(1, PhoneLanguage.opener(PhoneLanguage.words("Buenas, Molty")));
        assertEquals(0, PhoneLanguage.opener(PhoneLanguage.words("Hi Molty!")));
        assertEquals(-1, PhoneLanguage.opener(PhoneLanguage.words("Hola, I wanted to ask about the release plan")));
        assertEquals(-1, PhoneLanguage.opener(PhoneLanguage.words("What is my sister's name?")));
    }
}
