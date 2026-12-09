package uno.molty.android;

import static org.junit.Assert.assertEquals;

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
        assertEquals("Molty what is my um my star sign", SkillWords.correct("Moldigan what is my um my star sign"));
        assertEquals("un re menor en el Molty acá en la pantalla.", SkillWords.correct("un re menor en el multi acá en la pantalla."));
        assertEquals("a multi-step build in multiple files", SkillWords.correct("a multi-step build in multiple files"));
    }

    @Test public void otherWordsStay() {
        assertEquals("Play a simple rhythm.", SkillWords.correct("Play a simple rhythm."));
        assertEquals("Play a samba rhythm.", SkillWords.correct("Play a samba rhythm."));
        assertEquals("I saw a zombie movie.", SkillWords.correct("I saw a zombie movie."));
        assertEquals("Play a bossa nova beat.", SkillWords.correct("Play a bossa nova beat."));
    }
}
