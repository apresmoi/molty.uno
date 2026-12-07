package uno.molty.android;

import static uno.molty.android.VoiceProtocol.json;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.webkit.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.*;
import org.json.*;

final class PhoneSkills {
    interface Commands { JSONObject send(String name, JSONObject args) throws Exception; }
    private static final String[][] BODIES = {
        {"Sun", "sun", "sol"}, {"Moon", "moon", "luna"}, {"Mercury", "mercury", "mercurio"},
        {"Venus", "venus", "venus"}, {"Mars", "mars", "marte"}, {"Jupiter", "jupiter", "júpiter"},
        {"Saturn", "saturn", "saturno"}, {"Uranus", "uranus", "urano"},
        {"Neptune", "neptune", "neptuno"}, {"Pluto", "pluto", "plutón"}
    };
    private final Context context;
    private volatile JSONObject cachedBundles;
    private volatile boolean atlasLoaded;

    PhoneSkills(Context context) { this.context = context; }

    String intro(String request, int lang) {
        String kind = request.split(" ", 2)[0];
        if ("astro".equals(kind) || "atlas".equals(kind)) return Speech.INTROS[lang][0];
        if ("rhythm".equals(kind)) return Speech.INTROS[lang][1];
        if ("waves".equals(kind)) return Speech.INTROS[lang][2];
        return Speech.INTROS[lang][3];
    }

    private JSONObject bundles() throws Exception {
        JSONObject local = cachedBundles;
        if (local != null) return local;
        try (InputStream source = context.getAssets().open("voice-skills/commands.json");
             ByteArrayOutputStream data = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int n;
            while ((n = source.read(buffer)) != -1) data.write(buffer, 0, n);
            local = new JSONObject(new String(data.toByteArray(), StandardCharsets.UTF_8));
            cachedBundles = local;
            return local;
        }
    }

    private static String chartBodyLine(JSONObject facts, String transcript, int lang) {
        if (facts == null || transcript == null) return "";
        JSONObject bodies = facts.optJSONObject("bodies");
        if (bodies == null) return "";
        String lower = transcript.toLowerCase(Locale.ROOT);
        for (String[] entry : BODIES) {
            if (lower.contains(entry[1]) || lower.contains(entry[2])
                    || lower.contains(entry[2].replace("ú", "u").replace("ó", "o"))) {
                String value = bodies.optString(entry[0], "");
                if (!value.isEmpty()) {
                    String name = lang == 1 ? entry[2].substring(0, 1).toUpperCase(Locale.ROOT) + entry[2].substring(1) : entry[0];
                    return lang == 1 ? name + " está en " + value + "." : name + " is in " + value + ".";
                }
            }
        }
        return "";
    }

    JSONObject run(String request, String transcript, int lang, Commands commands) throws Exception {
        String[] parts = request.split(" ", 2);
        if (parts.length != 2) throw new IOException("Unknown skill");
        JSONObject plan;
        if ("astro".equals(parts[0]) && parts[1].matches("tonight|chart|eclipse")) {
            plan = astro(parts[1]);
        } else if ("mood happy".equals(request) || "act nod".equals(request)) {
            commands.send(parts[0], json("mood".equals(parts[0]) ? "mood" : "action", parts[1]));
            return json("skill", request, "say", lang == 1 ? "Listo." : "Done.", "localized", true);
        } else {
            plan = bundles().getJSONObject(request);
        }
        JSONArray cmds = plan.getJSONArray("cmds");
        JSONArray applied = new JSONArray();
        boolean isAtlas = "atlas".equals(parts[0]);
        boolean sawLoad = false;
        for (int i = 0; i < cmds.length(); i++) {
            JSONObject cmd = cmds.getJSONObject(i);
            String name = cmd.getString("name");
            if (!name.matches("(scene\\.(play|queue)|atlas\\.(load|show)|rhythm\\.(play|set|stop)|wave\\.(play|set|stop))")) {
                throw new IOException("Unexpected skill command");
            }
            if (isAtlas && "atlas.load".equals(name)) {
                sawLoad = true;
                if (atlasLoaded) continue;
            }
            JSONObject result = commands.send(name, cmd.getJSONObject("args"));
            applied.put(json("name", name, "result", result));
        }
        if (isAtlas && sawLoad) atlasLoaded = true;
        String say = plan.optString("say");
        boolean localized = false;
        if ("astro chart".equals(request)) {
            String specific = chartBodyLine(plan.optJSONObject("facts"), transcript, lang);
            if (!specific.isEmpty()) {
                say = specific;
                localized = true;
            }
        }
        return json("skill", request, "say", say, "localized", localized,
            "facts", plan.opt("facts"), "commands", applied);
    }

    private JSONObject astro(String command) throws Exception {
        CompletableFuture<JSONObject> result = new CompletableFuture<>();
        Handler ui = new Handler(Looper.getMainLooper());
        ui.post(() -> {
            WebView engine = new WebView(context);
            engine.getSettings().setJavaScriptEnabled(true);
            engine.getSettings().setBlockNetworkLoads(true);
            engine.setWebViewClient(new WebViewClient() {
                @Override public void onPageFinished(WebView view, String url) {
                    view.evaluateJavascript("moltyAstro(" + JSONObject.quote(command) + ")", raw -> {
                        try {
                            result.complete(new JSONObject((String) new JSONTokener(raw).nextValue()));
                        } catch (Exception e) { result.completeExceptionally(e); }
                        engine.destroy();
                    });
                }
            });
            engine.loadUrl("file:///android_asset/voice-skills/astro.html");
        });
        return result.get(6, TimeUnit.SECONDS);
    }
}
