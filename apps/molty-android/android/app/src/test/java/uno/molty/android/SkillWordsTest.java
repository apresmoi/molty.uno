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

    @Test public void otherWordsStay() {
        assertEquals("Play a simple rhythm.", SkillWords.correct("Play a simple rhythm."));
        assertEquals("Play a samba rhythm.", SkillWords.correct("Play a samba rhythm."));
        assertEquals("I saw a zombie movie.", SkillWords.correct("I saw a zombie movie."));
        assertEquals("Play a bossa nova beat.", SkillWords.correct("Play a bossa nova beat."));
    }
}
