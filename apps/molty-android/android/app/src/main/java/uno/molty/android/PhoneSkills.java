package uno.molty.android;

import static uno.molty.android.VoiceProtocol.json;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.webkit.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.*;
import org.json.*;

final class PhoneSkills {
    interface Commands { JSONObject send(String name, JSONObject args) throws Exception; }
    private final Context context;

    PhoneSkills(Context context) { this.context = context; }

    String intro(String request, int lang) {
        String kind = request.split(" ", 2)[0];
        if ("astro".equals(kind) || "atlas".equals(kind)) return lang == 1 ? "Veamos el cielo." : "Let's look at the sky.";
        if ("rhythm".equals(kind)) return lang == 1 ? "Vamos con el ritmo." : "Let's hear the rhythm.";
        if ("waves".equals(kind)) return lang == 1 ? "Escuchemos el acorde." : "Let's hear the chord.";
        return lang == 1 ? "Dale." : "Here we go.";
    }

    JSONObject run(String request, Commands commands) throws Exception {
        String[] parts = request.split(" ", 2);
        if (parts.length != 2) throw new IOException("Unknown skill");
        JSONObject plan;
        if ("astro".equals(parts[0]) && parts[1].matches("tonight|chart|eclipse")) {
            plan = astro(parts[1]);
        } else if ("mood happy".equals(request) || "act nod".equals(request)) {
            commands.send(parts[0], json("mood".equals(parts[0]) ? "mood" : "action", parts[1]));
            return json("skill", request, "say", "Done.");
        } else if ("atlas tonight".equals(request)) {
            return json("skill", request, "say", "Tell me your town so I can tell where to look.");
        } else {
            try (InputStream source = context.getAssets().open("voice-skills/commands.json");
                 ByteArrayOutputStream data = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192];
                int n;
                while ((n = source.read(buffer)) != -1) data.write(buffer, 0, n);
                plan = new JSONObject(new String(data.toByteArray(), StandardCharsets.UTF_8)).getJSONObject(request);
            }
        }
        JSONArray cmds = plan.getJSONArray("cmds");
        JSONArray applied = new JSONArray();
        for (int i = 0; i < cmds.length(); i++) {
            JSONObject cmd = cmds.getJSONObject(i);
            String name = cmd.getString("name");
            if (!name.matches("(scene\\.(play|queue)|atlas\\.(load|show)|rhythm\\.(play|set|stop)|wave\\.(play|set|stop))")) {
                throw new IOException("Unexpected skill command");
            }
            JSONObject result = commands.send(name, cmd.getJSONObject("args"));
            applied.put(json("name", name, "result", result));
        }
        return json("skill", request, "say", plan.optString("say"), "facts", plan.opt("facts"),
            "commands", applied);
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
