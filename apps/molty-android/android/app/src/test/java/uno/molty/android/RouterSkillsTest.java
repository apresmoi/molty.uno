package uno.molty.android;

import static org.junit.Assert.assertEquals;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import org.junit.Test;

public class RouterSkillsTest {
    /** The fixtures are prompt7.py's system prompt and grammar for Molty's skills, the ones stage 7 was evaluated on. */
    private static String fixture(String name) throws Exception {
        return new String(Files.readAllBytes(Paths.get(RouterSkillsTest.class.getResource("/router/" + name).toURI())),
            StandardCharsets.UTF_8);
    }

    @Test public void systemPromptIsTheEvaluatedOne() throws Exception {
        assertEquals(fixture("s7-system.txt"), RouterSkills.system(RouterSkills.MOLTY));
    }

    @Test public void grammarIsTheEvaluatedOne() throws Exception {
        assertEquals(fixture("s7-grammar.txt"), RouterSkills.grammar(RouterSkills.MOLTY));
    }

    @Test public void aNewSkillIsOneLine() {
        String[][] skills = {{"lights", "on / off / set <color> [<level>]", "room lights"}};
        assertEquals("s0 ::= \"lights\" (\" on\" | \" off\" | \" set\" \" \" val (\" \" val)?)",
            RouterSkills.grammar(skills).split("\n")[4]);
    }
}
