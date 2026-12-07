package uno.molty.android;

import static uno.molty.android.VoiceProtocol.json;

import android.annotation.SuppressLint;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.webkit.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.*;
import org.json.*;

/**
 * The phone's skills: what Molty shows and says for a routed tool. A turn is planned first (its line from the skill's
 * real result, in the turn's language), then Molty speaks the line, then the screen follows (firmware before scenes
 * stayed through a turn ended a scene when a line spoken over it ended). A follow-up turn talks over the scene; its
 * scene.play of the same live layout keeps it in place. Another kind of turn gives the screen back (leave).
 */
final class PhoneSkills {
    interface Commands { JSONObject send(String name, JSONObject args) throws Exception; }

    /** A planned turn: changes already applied, loads to send while Molty speaks, the screen to show after. */
    static final class Turn {
        final String request, say;
        final JSONArray prep = new JSONArray(), show = new JSONArray(), applied = new JSONArray();
        final Object facts;
        boolean atlasLoads;
        Turn(String request, String say, Object facts) { this.request = request; this.say = say; this.facts = facts; }
        JSONObject json() throws JSONException {
            return VoiceProtocol.json("skill", request, "say", say, "facts", facts, "commands", applied);
        }
    }

    static final long LINE_BUDGET_MS = 700;
    private static final String SHOWN = "scene\\.(play|queue|clear)|atlas\\.show|rhythm\\.play|wave\\.play";
    private static final String CHANGES = "rhythm\\.(set|stop)|wave\\.(set|stop)";
    private final Context context;
    private final ExecutorService planner = Executors.newSingleThreadExecutor();
    private volatile JSONObject cachedBundles;
    private CompletableFuture<WebView> skyReady;
    private volatile String atlasSubject;
    private volatile int bpm = 100;

    PhoneSkills(Context context) {
        this.context = context;
        ready();
    }

    String intro(String request, int lang) {
        String kind = request.split(" ", 2)[0];
        if ("astro".equals(kind) || "atlas".equals(kind)) return Speech.INTROS[lang][0];
        if ("rhythm".equals(kind)) return Speech.INTROS[lang][1];
        if ("waves".equals(kind)) return Speech.INTROS[lang][2];
        return Speech.INTROS[lang][3];
    }

    /** Plans the turn on the skills' own thread: a change (slower, minor, stop) is applied here, so its line can say what happened. */
    Future<Turn> plan(String request, String transcript, int lang, Commands commands) {
        return planner.submit(() -> planNow(request, transcript, lang, commands));
    }

    /** The loads Molty needs before the screen (the atlas's objects), sent while it speaks. */
    void prepare(Turn turn, Commands commands) throws Exception {
        if (turn.atlasLoads) {
            JSONArray loads = new JSONArray(evaluate("moltyAtlasLoads(" + System.currentTimeMillis() + ")"));
            for (int i = 0; i < loads.length(); i++) turn.prep.put(loads.get(i));
        }
        apply(turn, turn.prep, commands);
    }

    /** A turn for the agent (the user asked for something else): a skill's scene up gives the screen back. */
    void leave(Commands commands) {
        try { commands.send("scene.clear", new JSONObject()); } catch (Exception ignored) { }
    }

    /** The screen, once the line is spoken. */
    void show(Turn turn, Commands commands) throws Exception { apply(turn, turn.show, commands); }

    private void apply(Turn turn, JSONArray cmds, Commands commands) throws Exception {
        for (int i = 0; i < cmds.length(); i++) {
            JSONObject cmd = cmds.getJSONObject(i);
            JSONObject result = commands.send(cmd.getString("name"), cmd.getJSONObject("args"));
            turn.applied.put(json("name", cmd.getString("name"), "result", result));
            if ("rhythm.play".equals(cmd.getString("name"))) bpm = result.optInt("bpm", bpm);
        }
    }

    private Turn planNow(String request, String transcript, int lang, Commands commands) throws Exception {
        String[] parts = request.split(" ", 2);
        if (parts.length != 2) throw new IOException("Unknown skill");
        if ("mood happy".equals(request) || "act nod".equals(request)) {
            Turn turn = new Turn(request, lang == 1 ? "Listo." : "Done.", null);
            JSONObject args = json("mood".equals(parts[0]) ? "mood" : "action", parts[1]);
            turn.applied.put(json("name", parts[0], "result", commands.send(parts[0], args)));
            return turn;
        }
        if ("astro".equals(parts[0]) || "atlas".equals(parts[0])) return planSky(request, transcript, lang);
        JSONObject bundle = bundles().getJSONObject(request);
        String say = bundle.getJSONArray("say").getString(lang);
        Turn turn = null;
        JSONArray cmds = bundle.getJSONArray("cmds");
        for (int i = 0; i < cmds.length(); i++) {
            JSONObject cmd = new JSONObject(cmds.getJSONObject(i).toString());
            String name = cmd.getString("name");
            if (name.matches(CHANGES)) {
                if ("rhythm.set".equals(name)) cmd.getJSONObject("args").put("bpm", Math.max(40, bpm - 20));
                JSONObject result;
                try {
                    result = commands.send(name, cmd.getJSONObject("args"));
                } catch (IOException idle) {
                    if (!bundle.has("idle")) throw idle;
                    return new Turn(request, bundle.getJSONArray("idle").getString(lang), json("playing", false));
                }
                if ("rhythm.set".equals(name)) bpm = result.optInt("bpm", bpm);
                if (turn == null) turn = new Turn(request, String.format(java.util.Locale.ROOT, say, bpm), bundle.opt("facts"));
                turn.applied.put(json("name", name, "result", result));
            } else {
                if (turn == null) turn = new Turn(request, String.format(java.util.Locale.ROOT, say, bpm), bundle.opt("facts"));
                if (!name.matches(SHOWN)) throw new IOException("Unexpected skill command");
                turn.show.put(cmd);
            }
        }
        if (turn == null) throw new IOException("Empty skill");
        return turn;
    }

    private Turn planSky(String request, String transcript, int lang) throws Exception {
        String call = "moltyPlan(" + JSONObject.quote(request) + "," + JSONObject.quote(transcript == null ? "" : transcript) + ","
            + lang + "," + (atlasSubject == null ? "null" : JSONObject.quote(atlasSubject)) + "," + System.currentTimeMillis() + ")";
        JSONObject plan = new JSONObject(evaluate(call));
        Turn turn = new Turn(request, plan.getString("say"), plan.opt("facts"));
        if (plan.optBoolean("loads")) {
            atlasSubject = plan.optString("subject", null);
            turn.atlasLoads = true;
        }
        JSONArray cmds = plan.getJSONArray("cmds");
        for (int i = 0; i < cmds.length(); i++) {
            if (!cmds.getJSONObject(i).getString("name").matches(SHOWN)) throw new IOException("Unexpected skill command");
            turn.show.put(cmds.get(i));
        }
        return turn;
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

    @SuppressLint("SetJavaScriptEnabled")
    private synchronized CompletableFuture<WebView> ready() {
        if (skyReady != null && !skyReady.isCompletedExceptionally()) return skyReady;
        CompletableFuture<WebView> loading = new CompletableFuture<>();
        skyReady = loading;
        new Handler(Looper.getMainLooper()).post(() -> {
            WebView engine = new WebView(context);
            engine.getSettings().setJavaScriptEnabled(true);
            engine.getSettings().setBlockNetworkLoads(true);
            engine.setWebViewClient(new WebViewClient() {
                @Override public void onPageFinished(WebView view, String url) { loading.complete(view); }
            });
            engine.loadUrl("file:///android_asset/voice-skills/sky.html");
        });
        return loading;
    }

    private String evaluate(String call) throws Exception {
        WebView engine = ready().get(8, TimeUnit.SECONDS);
        CompletableFuture<String> result = new CompletableFuture<>();
        new Handler(Looper.getMainLooper()).post(() -> engine.evaluateJavascript(call, raw -> {
            try {
                Object value = new JSONTokener(raw).nextValue();
                if (value instanceof String) result.complete((String) value);
                else result.completeExceptionally(new IOException("Sky engine failed"));
            } catch (Exception e) { result.completeExceptionally(e); }
        }));
        return result.get(10, TimeUnit.SECONDS);
    }
}
