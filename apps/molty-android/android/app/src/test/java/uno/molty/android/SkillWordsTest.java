package uno.molty.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class SkillWordsTest {
    @Test public void rhythmStylesSurviveNearMisses() {
        assertEquals("Play a samba rhythm.", SkillWords.correct("Play a zombie rhythm."));
        assertEquals("Play a samba rhythm", SkillWords.correct("Play a somber rhythm"));
        assertEquals("Toca un ritmo de samba.", SkillWords.correct("Toca un ritmo de sempre."));
        assertEquals("Play a samba rhythm.", SkillWords.correct("Play a Zomba rhythm."));
    }

    @Test public void moltysNameSurvivesNearMisses() {
        assertEquals("What's up Molty, how are you doing?", SkillWords.correct("What's up Multi, how are you doing?"));
        assertEquals("Cerrá esto.", SkillWords.correct("Será esto."));
        assertEquals("¿Será esto lo que pasó?", SkillWords.correct("¿Será esto lo que pasó?"));
        assertTrue(SkillWords.closes("Cerrá esto."));
        assertTrue(SkillWords.closes("Close this, please."));
        assertFalse(SkillWords.closes("Cerrá esto y mostrame Orión."));
        assertEquals("Molty what is my um my star sign", SkillWords.correct("Moldigan what is my um my star sign"));
        assertEquals("un re menor en el Molty acá en la pantalla.", SkillWords.correct("un re menor en el multi acá en la pantalla."));
        assertEquals("a multi-step build in multiple files", SkillWords.correct("a multi-step build in multiple files"));
    }

    @Test public void aNamedChordIsFound() {
        // the owner's live session
        assertEquals("E minor", SkillWords.chord("No deja, mostrame cómo hago un mi menor."));
        assertEquals("E minor", SkillWords.chord("No pero quiero que me muestres eh cómo es el mi menor acá en el, en el aparato, muéstrámelo"));
        assertEquals("E minor", SkillWords.chord("No, aquí lo que toques mi menor."));
        assertEquals("E minor", SkillWords.chord("No, por favor, toca mi menor."));
        assertEquals("D minor", SkillWords.chord("Puedes hacer un re menor."));
        assertEquals("D minor", SkillWords.chord("No, quiero que me muestres un re menor en el Molty acá en la pantalla."));
        assertEquals("C major", SkillWords.chord("Play a C major chord."));
        assertEquals("C# major", SkillWords.chord("play a C sharp major chord"));
        assertEquals("Bb minor", SkillWords.chord("tocá si bemol menor"));
        assertEquals("A minor", SkillWords.chord("A minor."));
        assertEquals("F# minor", SkillWords.chord("Now F sharp minor"));
        assertNull(SkillWords.chord("It's a minor thing, I just wanted to tell you about my day at work."));
        assertNull(SkillWords.chord("La menor de mis hijas cumple años el sábado que viene."));
        assertNull(SkillWords.chord("Now minor."));
        assertNull(SkillWords.chord("Play a samba rhythm."));
    }

    @Test public void otherWordsStay() {
        assertEquals("Play a simple rhythm.", SkillWords.correct("Play a simple rhythm."));
        assertEquals("Play a samba rhythm.", SkillWords.correct("Play a samba rhythm."));
        assertEquals("I saw a zombie movie.", SkillWords.correct("I saw a zombie movie."));
        assertEquals("Play a samba.", SkillWords.correct("Play a zombie."));
        assertEquals("Can you stop the rhythm?", SkillWords.correct("Can you stop the rhythm?"));
        assertEquals("¿Cómo se llamaba el ritmo que te dije?", SkillWords.correct("¿Cómo se llamaba el ritmo que te dije?"));
        assertEquals("Play the zombie song for my kids.", SkillWords.correct("Play the zombie song for my kids."));
        assertEquals("Play a bossa nova beat.", SkillWords.correct("Play a bossa nova beat."));
    }
}
