package uno.molty.android;

import static uno.molty.android.PhoneStyle.*;

import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import com.getcapacitor.BridgeActivity;
import java.util.List;
import java.util.concurrent.TimeUnit;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final OkHttpClient http = new OkHttpClient.Builder().callTimeout(5, TimeUnit.SECONDS).build();
    private TextView voice, relay;
    private LinearLayout turns;
    private WebView stage;
    private SharedPreferences saved;
    private List<TurnHistory.Turn> displayed;
    private int generation;

    @Override public void onCreate(Bundle state) {
        androidx.core.splashscreen.SplashScreen.installSplashScreen(this);
        super.onCreate(state);
        window(this);
        saved = getSharedPreferences("voice", MODE_PRIVATE);
        stage = bridge.getWebView();
        ((ViewGroup) stage.getParent()).removeView(stage);
        stage.setContentDescription("Molty's animated braille creature");
        stage.setBackgroundColor(INK);
        stage.setVerticalScrollBarEnabled(false);
        stage.loadUrl(bridge.getAppUrl() + "/?androidStage=1");

        LinearLayout content = column(this, 22);
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(INK);
        scroll.setFillViewport(true);
        scroll.addView(content);
        setContentView(scroll);

        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.addView(text(this, "Molty", 34, TEXT, true), new LinearLayout.LayoutParams(0, -2, 1));
        header.addView(button(this, "Settings", () -> startActivity(new Intent(this, VoiceActivity.class))));
        content.addView(header);

        content.addView(stage);
        sizeStage(getResources().getConfiguration());

        LinearLayout connection = column(this, 16);
        connection.setBackground(surface(this, SURFACE, 18));
        relay = text(this, "Molty · Checking relay", 16, MINT, true);
        voice = text(this, "Voice box · " + VoiceService.status, 14, MUTED, false);
        connection.addView(relay);
        row(this, connection, voice, 5);
        row(this, content, connection, 8);
        row(this, content, text(this, "Recent turns", 23, TEXT, true), 26);
        turns = column(this, 0);
        content.addView(turns);
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (stage != null) sizeStage(configuration);
    }

    private void sizeStage(Configuration configuration) {
        int size = dp(this, Math.max(1, Math.min(290,
            Math.min(configuration.screenWidthDp - 44, configuration.screenHeightDp / 2))));
        LinearLayout.LayoutParams placement = new LinearLayout.LayoutParams(size, size);
        placement.gravity = Gravity.CENTER_HORIZONTAL;
        placement.topMargin = dp(this, 10);
        stage.setLayoutParams(placement);
    }

    @Override public void onResume() {
        super.onResume();
        if (stage == null) return;
        stage.onResume();
        int session = ++generation;
        refresh(session);
    }

    @Override public void onPause() {
        generation++;
        ui.removeCallbacksAndMessages(null);
        if (stage != null) stage.onPause();
        super.onPause();
    }

    private void refresh(int session) {
        new Thread(() -> {
            List<TurnHistory.Turn> recent = TurnHistory.read(getFilesDir());
            ui.post(() -> {
                if (session != generation) return;
                voice.setText("Voice box · " + VoiceService.status);
                if (!recent.equals(displayed)) showTurns(recent);
            });
            String status = relayStatus();
            ui.post(() -> {
                if (session != generation) return;
                relay.setText("Molty · " + status);
                ui.postDelayed(() -> refresh(session), 4000);
            });
        }, "molty-home").start();
    }

    private String relayStatus() {
        String token = saved.getString("agent_token", "");
        String device = saved.getString("device", "");
        HttpUrl base = HttpUrl.parse(saved.getString("relay", ""));
        if (base == null || device.isEmpty()) return "Setup needed";
        if (token.isEmpty()) return "Agent token needed for status";
        HttpUrl url = base.newBuilder().addPathSegments("v1/devices").addPathSegment(device).addPathSegment("cmd").build();
        Request request = new Request.Builder().url(url).header("Authorization", "Bearer " + token)
            .post(RequestBody.create("{\"name\":\"status\",\"args\":{}}", VoiceService.JSON)).build();
        try (Response response = http.newCall(request).execute()) {
            if (response.code() == 401 || response.code() == 403) return "Status access denied";
            if (response.body() == null) return "Relay unavailable";
            JSONObject envelope = new JSONObject(response.body().string());
            JSONObject result = envelope.optJSONObject("result");
            JSONObject state = result == null ? null : result.optJSONObject("relay");
            if (state != null && state.has("online")) return state.optBoolean("online") ? "Online via relay" : "Offline";
            JSONObject error = envelope.optJSONObject("error");
            String code = error == null ? envelope.optString("error") : error.optString("code");
            if ("offline".equals(code) || "device_offline".equals(code)) return "Offline";
        } catch (Exception ignored) {}
        return "Status unavailable";
    }

    private void showTurns(List<TurnHistory.Turn> recent) {
        displayed = recent;
        turns.removeAllViews();
        if (recent.isEmpty()) row(this, turns, text(this, "Voice conversations will appear here.", 15, MUTED, false), 10);
        for (TurnHistory.Turn turn : recent) {
            LinearLayout card = column(this, 16);
            card.setBackground(surface(this, SURFACE, 18));
            if (!turn.heard.isEmpty()) {
                card.addView(text(this, "Heard", 13, MUTED, true));
                row(this, card, text(this, turn.heard, 16, TEXT, false), 3);
            }
            if (!turn.said.isEmpty()) {
                row(this, card, text(this, "Molty said", 13, MINT, true), turn.heard.isEmpty() ? 0 : 10);
                row(this, card, text(this, turn.said, 16, TEXT, false), 3);
            }
            String latency = turn.ms < 0 ? "" : turn.ms + " ms to first audio";
            String footer = turn.route + (turn.route.isEmpty() || latency.isEmpty() ? "" : " · ") + latency;
            if (!footer.isEmpty()) row(this, card, text(this, footer, 13, MUTED, true), 10);
            row(this, turns, card, 10);
        }
    }
}
