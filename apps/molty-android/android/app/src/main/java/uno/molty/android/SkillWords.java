package uno.molty.android;

import java.text.Normalizer;
import java.util.*;

/**
 * Near misses on Molty's name and skill words. A word that sounds like a rhythm style ("zombie", "somber", "sempre" for samba) is
 * read as that style when the turn talks about a rhythm, so the router sees the skill the person asked for.
 */
final class SkillWords {
    private static final String[] STYLES = {"samba", "bossa nova"};
    private static final Set<String> RHYTHM = new HashSet<>(Arrays.asList(
        "rhythm", "beat", "groove", "ritmo", "toca", "tocame", "pone", "poneme"));
    private static final Set<String> PLAY = new HashSet<>(Arrays.asList("play", "toca", "tocame", "pone", "poneme"));
    private static final Set<String> KEEP = new HashSet<>(Arrays.asList(
        "simple", "sample", "symbol", "sober", "some", "same", "summer", "number", "rhythm", "ritmo",
        // words a rhythm turn says that sound one consonant off samba: "stop the rhythm", "¿cómo se llamaba el ritmo?"
        "stop", "step", "llamaba", "llamada", "lambda"));

    /** How the recognizers hear "Molty" when it is said to Molty (owner's live session: "Multi", "Moldigan"). */
    private static final java.util.regex.Pattern NAME = java.util.regex.Pattern.compile(
        "(?i)(?<![\\p{L}-])(multi|multy|molti|moltie|malty|moldi|moldigan|moltigan)(?![\\p{L}-])");

    /** "Cerrá esto" alone comes back as "Será esto" (a question nobody asks Molty on its own). */
    private static final java.util.regex.Pattern CLOSE = java.util.regex.Pattern.compile("(?iu)\\s*(será|sera|serrá|serra|cerra)\\s+esto\\s*[.!]?\\s*");

    /** A short request to take the screen down: "cerrá esto", "sacá eso", "close this", "hide it". */
    private static final java.util.regex.Pattern CLOSES = java.util.regex.Pattern.compile(
        "(?iu)\\W*(por favor,?\\s+)?(cerr[aá]|cerrame|sac[aá]|quit[aá]|close|hide|clear)\\s+(esto|eso|la pantalla|this|that|it|the screen)"
        + "(,?\\s+(por favor|please))?\\W*");

    static boolean closes(String text) { return CLOSES.matcher(text).matches(); }

    static String correct(String text) {
        text = NAME.matcher(text).replaceAll("Molty");
        if (CLOSE.matcher(text).matches()) return "Cerrá esto.";
        String[] words = text.trim().split("\\s+");
        boolean rhythm = false;
        for (String word : words) rhythm |= RHYTHM.contains(plain(word));
        // "Play a zombie." alone: a short request to play something is about a rhythm too
        rhythm |= words.length <= 4 && PLAY.contains(plain(words[0]));
        if (!rhythm) return text;
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < words.length; i++) {
            String match = null;
            int span = 1;
            for (String style : STYLES) {
                int n = style.split(" ").length;
                if (i + n > words.length) continue;
                StringBuilder heard = new StringBuilder();
                for (int k = 0; k < n; k++) heard.append(plain(words[i + k]));
                String said = heard.toString();
                if (said.length() >= 4 && !KEEP.contains(said) && !said.equals(style.replace(" ", ""))
                    && distance(sound(said), sound(style.replace(" ", ""))) <= 1) {
                    match = style;
                    span = n;
                    break;
                }
            }
            if (out.length() > 0) out.append(' ');
            if (match == null) {
                out.append(words[i]);
                continue;
            }
            String last = words[i + span - 1];
            out.append(match).append(last.replaceAll("^.*?([^\\p{L}\\p{N}]*)$", "$1"));
            i += span - 1;
        }
        return out.toString();
    }

    private static final String[] ROOTS = {"C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"};
    private static final List<String> SOLFEGE = Arrays.asList("do", "", "re", "", "mi", "fa", "", "sol", "", "la", "", "si");
    private static final java.util.regex.Pattern CHORD_ES = java.util.regex.Pattern.compile(
        "\\b(do|re|mi|fa|sol|la|si)( sostenido| bemol)? (mayor|menor)\\b");
    private static final java.util.regex.Pattern CHORD_EN = java.util.regex.Pattern.compile(
        "(?:^|[^a-z])([a-g])( sharp| flat|#|b)? (major|minor)\\b");
    /** Words that make "mi menor" or "a minor" a chord rather than "my younger" or "a small". */
    private static final java.util.regex.Pattern MUSIC = java.util.regex.Pattern.compile(
        "chord|acorde|play|toc|toq|show|mostr|muestr|hac|pon|now|ahora|switch|cambi");

    /**
     * The chord the person named, as Molty's waves skill takes it ("E minor", "Bb major"), or null. Spanish
     * solfège or English letters, sharp or flat, then major or minor: "toca mi menor", "play a C sharp major chord".
     */
    static String chord(String text) {
        String t = Normalizer.normalize(text.toLowerCase(Locale.ROOT), Normalizer.Form.NFD).replaceAll("\\p{M}", "")
            .replaceAll("[^a-z# ]", " ").replaceAll("\\s+", " ");
        if (!MUSIC.matcher(t).find() && t.trim().split(" ").length > 4) return null;
        java.util.regex.Matcher es = CHORD_ES.matcher(t), en = CHORD_EN.matcher(t);
        int pc;
        String accidental, quality;
        if (es.find()) {
            pc = SOLFEGE.indexOf(es.group(1));
            accidental = es.group(2) == null ? "" : es.group(2).trim();
            quality = es.group(3).equals("mayor") ? "major" : "minor";
        } else if (en.find()) {
            pc = SOLFEGE.indexOf(new String[] {"la", "si", "do", "re", "mi", "fa", "sol"}[en.group(1).charAt(0) - 'a']);
            accidental = en.group(2) == null ? "" : en.group(2).trim();
            quality = en.group(3);
        } else {
            return null;
        }
        if (accidental.equals("sostenido") || accidental.equals("sharp") || accidental.equals("#")) pc++;
        if (accidental.equals("bemol") || accidental.equals("flat") || accidental.equals("b")) pc--;
        return ROOTS[(pc + 12) % 12] + " " + quality;
    }

    private static String plain(String word) {
        return Normalizer.normalize(word.toLowerCase(Locale.ROOT), Normalizer.Form.NFD).replaceAll("[^a-z]", "");
    }

    /** A rough sound key: the first letter, then consonants with look-alike sounds merged and doubles collapsed. */
    static String sound(String word) {
        String w = word.replace("ph", "f").replaceAll("c(?=[eiy])", "s").replace('z', 's').replace('c', 'k')
            .replace('q', 'k').replace('v', 'b').replace('p', 'b').replace("h", "");
        StringBuilder key = new StringBuilder();
        for (int i = 0; i < w.length(); i++) {
            char c = w.charAt(i);
            if (i > 0 && "aeiouwy".indexOf(c) >= 0) continue;
            if (key.length() == 0 || key.charAt(key.length() - 1) != c) key.append(c);
        }
        return key.toString();
    }

    private static int distance(String a, String b) {
        int[] d = new int[b.length() + 1];
        for (int j = 0; j <= b.length(); j++) d[j] = j;
        for (int i = 1; i <= a.length(); i++) {
            int prev = d[0];
            d[0] = i;
            for (int j = 1; j <= b.length(); j++) {
                int next = Math.min(Math.min(d[j] + 1, d[j - 1] + 1), prev + (a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1));
                prev = d[j];
                d[j] = next;
            }
        }
        return d[b.length()];
    }
}
