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
    private static final Set<String> KEEP = new HashSet<>(Arrays.asList(
        "simple", "sample", "symbol", "sober", "some", "same", "summer", "number", "rhythm", "ritmo"));

    /** How the recognizers hear "Molty" when it is said to Molty (owner's live session: "Multi", "Moldigan"). */
    private static final java.util.regex.Pattern NAME = java.util.regex.Pattern.compile(
        "(?i)(?<![\\p{L}-])(multi|multy|molti|moltie|moldi|moldigan|moltigan)(?![\\p{L}-])");

    static String correct(String text) {
        text = NAME.matcher(text).replaceAll("Molty");
        String[] words = text.trim().split("\\s+");
        boolean rhythm = false;
        for (String word : words) rhythm |= RHYTHM.contains(plain(word));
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
