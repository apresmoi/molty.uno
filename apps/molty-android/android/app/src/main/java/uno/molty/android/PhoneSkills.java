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
 * real result, in the turn's language), then the screen shows as Molty starts the line (on firmware without the
 * scene_turns cap, which ends a scene when a line over it ends, after the line). Any later turn talks over the scene (the
 * agent's answers too); a follow-up's scene.play of the same live layout keeps it in place, another skill's replaces it.
 */
final class PhoneSkills {
    interface Commands { JSONObject send(String name, JSONObject args) throws Exception; }

    /** A planned turn: changes already applied, loads to send while Molty speaks, the screen to show after, and the
     *  loads it does not need to show (the atlas's other kinds) after that. */
    static final class Turn {
        final String request, say;
        final JSONArray prep = new JSONArray(), show = new JSONArray(), later = new JSONArray(), applied = new JSONArray();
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
    /** Whether each of Molty's players ("rhythm", "wave") sounds: set by the phone's own play and stop, and by Molty's
     *  events when one stops by itself (auto-stop). Absent until known, so a stop then still goes through. */
    private final java.util.Map<String, Boolean> sounding = new ConcurrentHashMap<>();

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

    /** The loads Molty needs before the screen (the shown object's kind), sent while it speaks. Ten kinds took about
     *  four seconds, so the screen came after the line; the other nine follow the screen. */
    void prepare(Turn turn, Commands commands) throws Exception {
        if (turn.atlasLoads) {
            String kind = "";
            for (int i = 0; i < turn.show.length(); i++) {
                JSONObject cmd = turn.show.getJSONObject(i);
                if ("atlas.show".equals(cmd.getString("name"))) kind = cmd.getJSONObject("args").optString("kind");
            }
            JSONArray loads = new JSONArray(evaluate("moltyAtlasLoads(" + System.currentTimeMillis() + ","
                + JSONObject.quote(kind) + ")"));
            for (int i = 0; i < loads.length(); i++) (i == 0 ? turn.prep : turn.later).put(loads.get(i));
        }
        apply(turn, turn.prep, commands);
    }

    /** The screen, once the line is spoken. */
    void show(Turn turn, Commands commands) throws Exception { apply(turn, turn.show, commands); }

    /** What the screen can do without at first (the atlas's other kinds). */
    void finish(Turn turn, Commands commands) throws Exception { apply(turn, turn.later, commands); }

    private void apply(Turn turn, JSONArray cmds, Commands commands) throws Exception {
        for (int i = 0; i < cmds.length(); i++) {
            JSONObject cmd = cmds.getJSONObject(i);
            JSONObject result = commands.send(cmd.getString("name"), cmd.getJSONObject("args"));
            turn.applied.put(json("name", cmd.getString("name"), "result", result));
            if ("rhythm.play".equals(cmd.getString("name"))) bpm = result.optInt("bpm", bpm);
            if (cmd.getString("name").matches("(rhythm|wave)\\.play")) sounding.put(player(cmd.getString("name")), true);
        }
    }

    /** Molty's rhythm and wave events: a player that reports stopped (its own auto-stop included) is silent. */
    void event(String name, JSONObject data) {
        if (("rhythm".equals(name) || "wave".equals(name)) && data.has("state")) {
            sounding.put(name, !"stopped".equals(data.optString("state")));
        }
    }

    private static final java.util.Map<String, String> STOPS = java.util.Map.of("rhythm stop", "rhythm", "waves stop", "wave");

    /** "Stop" means whatever is sounding: the router may name the player that already ended. */
    static String stopFor(String request, java.util.Map<String, Boolean> sounding) {
        if (!STOPS.containsKey(request) || Boolean.TRUE.equals(sounding.get(STOPS.get(request)))) return request;
        for (java.util.Map.Entry<String, String> stop : STOPS.entrySet()) {
            if (Boolean.TRUE.equals(sounding.get(stop.getValue()))) return stop.getKey();
        }
        return request;
    }

    private static String player(String command) { return command.substring(0, command.indexOf('.')); }

    private Turn planNow(String request, String transcript, int lang, Commands commands) throws Exception {
        request = stopFor(request, sounding);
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
                if (bundle.has("idle") && Boolean.FALSE.equals(sounding.get(player(name)))) {
                    return new Turn(request, bundle.getJSONArray("idle").getString(lang), json("playing", false));
                }
                if ("rhythm.set".equals(name)) cmd.getJSONObject("args").put("bpm", Math.max(40, bpm - 20));
                JSONObject result;
                try {
                    result = commands.send(name, cmd.getJSONObject("args"));
                } catch (IOException idle) {
                    if (!bundle.has("idle")) throw idle;
                    return new Turn(request, bundle.getJSONArray("idle").getString(lang), json("playing", false));
                }
                if ("rhythm.set".equals(name)) bpm = result.optInt("bpm", bpm);
                if (name.endsWith(".stop")) sounding.put(player(name), false);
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

    /** The birth moment of the last chart asked for one ("astro chart 1991-06-06T11:45-03:00"): "my chart" shows it again. */
    private volatile String born;
    private static final java.util.regex.Pattern MINE = java.util.regex.Pattern.compile(
        "(?i)\\b(my|mi)\\b.{0,12}\\b(chart|carta)|natal");

    private Turn planSky(String request, String transcript, int lang) throws Exception {
        if (request.startsWith("astro chart ")) born = request.substring(12);
        else if (request.equals("astro chart") && born != null && transcript != null && MINE.matcher(transcript).find()) {
            request = "astro chart " + born;
        }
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
