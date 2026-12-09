package uno.molty.android;

import static uno.molty.android.PhoneStyle.*;

import android.annotation.SuppressLint;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.res.Configuration;
import android.graphics.Outline;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final String[] BRAILLE_SPIN = {"⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"};
    private static final long LIVE_POLL_MS = 350L;
    private static final long RELAY_POLL_MS = 5000L;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final OkHttpClient http = new OkHttpClient.Builder().callTimeout(5, TimeUnit.SECONDS).build();

    private SharedPreferences saved;
    private WebView stage;
    private FrameLayout stageFrame;
    private CreatureBezelView bezel;
    private View statusDot;
    private TextView statusPillText;
    private LinearLayout connectionDrawer;
    private TextView relayDetail, voiceDetail, pairPrompt;
    private View whisperDot;
    private TextView whisperText, whisperMeta;
    private TextView turnCountView;
    private LinearLayout turnsContainer;

    private List<TurnHistory.Turn> displayed = Collections.emptyList();
    private TurnHistory.LiveState currentLive = TurnHistory.LiveState.idle();
    private TurnHistory.LiveState previewOverride = null;
    private String relayState = "Checking";
    private String lastStageMood = "";
    private float lastStageLevel = -1f;
    private boolean stageLoaded = false;
    private boolean drawerOpen = false;
    private int generation = 0;
    private int spinTick = 0;

    private final Runnable spinAnimator = new Runnable() {
        @Override public void run() {
            if (currentLive.phase != TurnHistory.Phase.THINKING) return;
            spinTick = (spinTick + 1) % BRAILLE_SPIN.length;
            updateWhisper(currentLive);
            ui.postDelayed(this, 100);
        }
    };

    @SuppressLint("ClickableViewAccessibility")
    @Override public void onCreate(Bundle state) {
        androidx.core.splashscreen.SplashScreen.installSplashScreen(this);
        super.onCreate(state);
        window(this);
        saved = getSharedPreferences("voice", MODE_PRIVATE);

        stage = bridge.getWebView();
        ((ViewGroup) stage.getParent()).removeView(stage);
        stage.setContentDescription("Molty's animated braille creature");
        stage.setBackgroundColor(BG);
        stage.setVerticalScrollBarEnabled(false);
        stage.setHorizontalScrollBarEnabled(false);
        stage.setOverScrollMode(View.OVER_SCROLL_NEVER);
        stage.setOutlineProvider(new ViewOutlineProvider() {
            @Override public void getOutline(View view, Outline outline) {
                outline.setOval(0, 0, view.getWidth(), view.getHeight());
            }
        });
        stage.setClipToOutline(true);
        stage.setOnTouchListener((v, event) -> {
            if (event.getAction() == MotionEvent.ACTION_DOWN) {
                v.getParent().requestDisallowInterceptTouchEvent(true);
            } else if (event.getAction() == MotionEvent.ACTION_UP || event.getAction() == MotionEvent.ACTION_CANCEL) {
                v.getParent().requestDisallowInterceptTouchEvent(false);
            }
            return false;
        });
        stage.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                stageLoaded = true;
                lastStageMood = "";
                syncCreatureVisuals();
            }
        });

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(BG);
        scroll.setFillViewport(true);
        scroll.setOverScrollMode(View.OVER_SCROLL_NEVER);

        LinearLayout content = column(this, 20, 10);
        applySystemInsets(content, 20, 10, 20, 28);
        scroll.addView(content);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        root.addView(scroll, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        statusScrim(root);
        setContentView(root);

        // 1. Minimalist floating header: brand + glanceable status pill + settings icon
        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);

        LinearLayout brand = new LinearLayout(this);
        brand.setGravity(Gravity.CENTER_VERTICAL);
        TextView mark = mono(this, "⣿", 18f, MINT);
        brand.addView(mark);
        TextView wordmark = label(this, "Molty", 21f, TEXT, SANS_MEDIUM);
        wordmark.setLetterSpacing(-0.02f);
        LinearLayout.LayoutParams wmLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        wmLp.leftMargin = dp(this, 8);
        brand.addView(wordmark, wmLp);
        header.addView(brand, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        LinearLayout statusPill = new LinearLayout(this);
        statusPill.setGravity(Gravity.CENTER_VERTICAL);
        statusPill.setBackground(ripple(this, 0x223ccf96, box(this, GLASS, LINE, 999)));
        statusPill.setPadding(dp(this, 12), dp(this, 8), dp(this, 14), dp(this, 8));
        statusPill.setMinimumHeight(dp(this, 36));
        statusPill.setClickable(true);
        statusPill.setFocusable(true);
        statusPill.setContentDescription("Connection status");
        statusPill.setOnClickListener(v -> toggleConnectionDrawer());

        statusDot = new View(this);
        statusDot.setBackground(circle(this, MINT, 0));
        LinearLayout.LayoutParams sDotLp = new LinearLayout.LayoutParams(dp(this, 7), dp(this, 7));
        sDotLp.rightMargin = dp(this, 8);
        statusPill.addView(statusDot, sDotLp);

        statusPillText = mono(this, "Checking", 11.5f, TEXT_SOFT);
        statusPill.addView(statusPillText);

        LinearLayout.LayoutParams pillLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        pillLp.rightMargin = dp(this, 10);
        header.addView(statusPill, pillLp);

        header.addView(iconButton(this, R.drawable.ic_molty_settings, "Settings",
            () -> startActivity(new Intent(this, VoiceActivity.class))));
        content.addView(header);

        // Expandable connection detail strip (hidden until status pill tapped)
        connectionDrawer = cardGroup(this);
        connectionDrawer.setPadding(dp(this, 16), dp(this, 12), dp(this, 16), dp(this, 12));
        connectionDrawer.setVisibility(View.GONE);
        relayDetail = mono(this, "Checking relay...", 12f, TEXT_SOFT);
        voiceDetail = mono(this, VoiceService.status, 12f, MUTED);
        connectionDrawer.addView(connectionLine("RELAY", relayDetail));
        addRow(this, connectionDrawer, hairline(this, 0), 10);
        addRow(this, connectionDrawer, connectionLine("VOICE BOX", voiceDetail), 10);
        pairPrompt = compactPill(this, "Pair with Molty", MINT_TINT, MINT_BORDER, MINT_SOFT,
            () -> startActivity(new Intent(this, PairingActivity.class)));
        pairPrompt.setVisibility(View.GONE);
        addRow(this, connectionDrawer, pairPrompt, 12);
        addRow(this, content, connectionDrawer, 10);

        // 2. Hero creature stage: satin anodized bezel + unclipped circular braille fluid
        stageFrame = new FrameLayout(this);
        bezel = new CreatureBezelView(this, dp(this, 26));
        stageFrame.addView(bezel, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        stageFrame.addView(stage);
        LinearLayout.LayoutParams stageHolderLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        stageHolderLp.gravity = Gravity.CENTER_HORIZONTAL;
        stageHolderLp.topMargin = dp(this, 6);
        content.addView(stageFrame, stageHolderLp);
        sizeStage(getResources().getConfiguration());
        stage.loadUrl(bridge.getAppUrl() + "/?androidStage=1");

        // 3. Live reactive whisper caption right beneath the creature glass
        LinearLayout whisperBox = new LinearLayout(this);
        whisperBox.setOrientation(LinearLayout.VERTICAL);
        whisperBox.setGravity(Gravity.CENTER_HORIZONTAL);
        whisperBox.setMinimumHeight(dp(this, 44));
        whisperBox.setPadding(dp(this, 12), 0, dp(this, 12), 0);

        LinearLayout whisperRow = new LinearLayout(this);
        whisperRow.setGravity(Gravity.CENTER);
        whisperDot = new View(this);
        whisperDot.setBackground(circle(this, MINT, 0));
        whisperDot.setVisibility(View.GONE);
        LinearLayout.LayoutParams wDotLp = new LinearLayout.LayoutParams(dp(this, 6), dp(this, 6));
        wDotLp.rightMargin = dp(this, 8);
        whisperRow.addView(whisperDot, wDotLp);

        whisperText = label(this, "", 15f, TEXT, SANS);
        whisperText.setGravity(Gravity.CENTER);
        whisperText.setMaxLines(2);
        whisperText.setEllipsize(TextUtils.TruncateAt.END);
        whisperRow.addView(whisperText);
        whisperBox.addView(whisperRow);

        whisperMeta = mono(this, "", 11f, FAINT);
        whisperMeta.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams wMetaLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        wMetaLp.topMargin = dp(this, 4);
        whisperBox.addView(whisperMeta, wMetaLp);

        addRow(this, content, whisperBox, 4);

        // 4. Conversation stream
        LinearLayout convHead = new LinearLayout(this);
        convHead.setGravity(Gravity.CENTER_VERTICAL);
        convHead.addView(sectionCaption(this, "Conversation"),
            new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        turnCountView = mono(this, "", 11f, FAINT);
        convHead.addView(turnCountView);
        addRow(this, content, convHead, 20);
        addRow(this, content, hairline(this, 0), 10);

        turnsContainer = new LinearLayout(this);
        turnsContainer.setOrientation(LinearLayout.VERTICAL);
        addRow(this, content, turnsContainer, 6);

        applyDebugPreview(getIntent());
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        // BridgeActivity.onCreate replays the launch intent here before the home views exist.
        if (bezel == null) return;
        applyDebugPreview(intent);
        syncCreatureVisuals();
        updateHeader();
    }

    private void applyDebugPreview(Intent intent) {
        boolean debuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        if (!debuggable || intent == null) return;
        String phase = intent.getStringExtra("preview_phase");
        if (phase == null || phase.isEmpty()) {
            previewOverride = null;
            return;
        }
        TurnHistory.Phase p;
        switch (phase.toLowerCase(Locale.ROOT)) {
            case "listening": p = TurnHistory.Phase.LISTENING; break;
            case "thinking": p = TurnHistory.Phase.THINKING; break;
            case "speaking": p = TurnHistory.Phase.SPEAKING; break;
            default: p = TurnHistory.Phase.IDLE; break;
        }
        String cap = intent.getStringExtra("preview_caption");
        String route = intent.getStringExtra("preview_route");
        float lvl = intent.getFloatExtra("preview_level", 0.65f);
        previewOverride = new TurnHistory.LiveState(p, cap == null ? "" : cap,
            route == null ? "" : route, lvl, System.currentTimeMillis());
        currentLive = previewOverride;
    }

    private LinearLayout connectionLine(String key, TextView valueView) {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        TextView k = mono(this, key, 10.5f, FAINT);
        k.setLetterSpacing(0.1f);
        row.addView(k, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row.addView(valueView);
        return row;
    }

    private void toggleConnectionDrawer() {
        drawerOpen = !drawerOpen;
        connectionDrawer.setVisibility(drawerOpen ? View.VISIBLE : View.GONE);
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (stage != null) sizeStage(configuration);
    }

    private void sizeStage(Configuration configuration) {
        int bezelPadDp = 26;
        int maxGlassDp = Math.min(260, Math.min(configuration.screenWidthDp - 96,
            Math.round(configuration.screenHeightDp * 0.31f)));
        int glassDp = Math.max(150, maxGlassDp);
        int glassPx = dp(this, glassDp);
        int totalPx = glassPx + dp(this, bezelPadDp * 2);

        ViewGroup.LayoutParams frameLp = stageFrame.getLayoutParams();
        frameLp.width = totalPx;
        frameLp.height = totalPx;
        stageFrame.setLayoutParams(frameLp);

        FrameLayout.LayoutParams webLp = new FrameLayout.LayoutParams(glassPx, glassPx, Gravity.CENTER);
        stage.setLayoutParams(webLp);
    }

    @Override public void onResume() {
        super.onResume();
        if (stage == null) return;
        stage.onResume();
        bezel.setActive(true);
        int session = ++generation;
        pollLocal(session);
        pollRelay(session);
    }

    @Override public void onPause() {
        generation++;
        ui.removeCallbacksAndMessages(null);
        if (bezel != null) bezel.setActive(false);
        if (stage != null) stage.onPause();
        super.onPause();
    }

    private void pollLocal(int session) {
        new Thread(() -> {
            TurnHistory.Snapshot snap = TurnHistory.snapshot(getFilesDir(), System.currentTimeMillis());
            ui.post(() -> {
                if (session != generation) return;
                TurnHistory.LiveState effective = previewOverride != null ? previewOverride : snap.live;
                boolean phaseChanged = effective.phase != currentLive.phase;
                currentLive = effective;
                updateHeader();
                syncCreatureVisuals();
                updateWhisper(effective);
                if (phaseChanged) {
                    ui.removeCallbacks(spinAnimator);
                    if (effective.phase == TurnHistory.Phase.THINKING) ui.post(spinAnimator);
                }
                if (!snap.turns.equals(displayed)) {
                    showTurns(snap.turns);
                }
                ui.postDelayed(() -> pollLocal(session), LIVE_POLL_MS);
            });
        }, "molty-live").start();
    }

    private void pollRelay(int session) {
        new Thread(() -> {
            String status = relayStatus();
            ui.post(() -> {
                if (session != generation) return;
                relayState = status;
                updateHeader();
                syncCreatureVisuals();
                ui.postDelayed(() -> pollRelay(session), RELAY_POLL_MS);
            });
        }, "molty-relay").start();
    }

    private void updateHeader() {
        String voice = VoiceService.status == null ? "Stopped" : VoiceService.status;
        boolean voiceConnected = "Connected".equalsIgnoreCase(voice);
        boolean voiceWaking = "Loading models".equalsIgnoreCase(voice)
            || "Connecting".equalsIgnoreCase(voice) || "Reconnecting".equalsIgnoreCase(voice);
        boolean paired = !saved.getString("token", "").isEmpty() && !saved.getString("device", "").isEmpty();

        relayDetail.setText(relayState);
        relayDetail.setTextColor("Online via relay".equals(relayState) ? MINT_SOFT
            : "Offline".equals(relayState) ? WARN : MUTED);
        voiceDetail.setText(voice);
        voiceDetail.setTextColor(voiceConnected ? MINT_SOFT : voiceWaking ? WARN : MUTED);
        pairPrompt.setVisibility(paired ? View.GONE : View.VISIBLE);

        // Glanceable pill prioritizes active turn phase, then connection state
        if (currentLive.phase == TurnHistory.Phase.LISTENING) {
            setStatusPill("Listening", MINT, MINT_SOFT);
        } else if (currentLive.phase == TurnHistory.Phase.THINKING) {
            setStatusPill("Thinking", SKY, SKY);
        } else if (currentLive.phase == TurnHistory.Phase.SPEAKING) {
            setStatusPill("Speaking", CORAL, CORAL);
        } else if ("Online via relay".equals(relayState) && voiceConnected) {
            setStatusPill("Online", MINT, MINT_SOFT);
        } else if (voiceWaking) {
            setStatusPill("Waking", WARN, WARN);
        } else if (voiceConnected) {
            setStatusPill("Voice ready", MINT, MINT_SOFT);
        } else if (!paired) {
            setStatusPill("Set up", WARN, WARN);
        } else if ("Offline".equals(relayState)) {
            setStatusPill("Offline", FAINT, MUTED);
        } else {
            setStatusPill(voice, FAINT, MUTED);
        }
    }

    private void setStatusPill(String text, int dotColor, int labelColor) {
        statusPillText.setText(text);
        statusPillText.setTextColor(labelColor);
        statusDot.setBackground(circle(this, dotColor, 0));
    }

    private void syncCreatureVisuals() {
        String mood;
        float level = currentLive.level;
        String voice = VoiceService.status == null ? "Stopped" : VoiceService.status;
        boolean voiceConnected = "Connected".equalsIgnoreCase(voice);
        boolean voiceWaking = "Loading models".equalsIgnoreCase(voice)
            || "Connecting".equalsIgnoreCase(voice) || "Reconnecting".equalsIgnoreCase(voice);

        if (currentLive.phase == TurnHistory.Phase.LISTENING) {
            mood = "listening";
        } else if (currentLive.phase == TurnHistory.Phase.THINKING) {
            mood = "thinking";
        } else if (currentLive.phase == TurnHistory.Phase.SPEAKING) {
            mood = "speaking";
        } else if (voiceWaking) {
            mood = "connecting";
            level = 0.25f;
        } else if (!voiceConnected && !"Online via relay".equals(relayState)) {
            mood = "sleeping";
            level = 0f;
        } else {
            mood = "idle";
            level = 0f;
        }

        bezel.setMood(mood, level);
        if (stageLoaded && (!mood.equals(lastStageMood) || Math.abs(level - lastStageLevel) > 0.06f)) {
            lastStageMood = mood;
            lastStageLevel = level;
            String js = String.format(Locale.US,
                "window.__moltyStage && window.__moltyStage.setMood('%s', %.3f);", mood, level);
            stage.evaluateJavascript(js, null);
        }
    }

    private void updateWhisper(TurnHistory.LiveState live) {
        if (live.phase == TurnHistory.Phase.LISTENING) {
            whisperDot.setVisibility(View.VISIBLE);
            whisperDot.setBackground(circle(this, MINT, 0));
            whisperText.setText(live.caption.isEmpty() ? "Listening..." : live.caption);
            whisperText.setTextColor(TEXT);
            whisperMeta.setText("LISTENING");
            whisperMeta.setTextColor(MINT);
        } else if (live.phase == TurnHistory.Phase.THINKING) {
            whisperDot.setVisibility(View.GONE);
            String spin = BRAILLE_SPIN[spinTick];
            String routeHint = live.route.isEmpty() ? "Thinking" : "Thinking · " + live.route.toLowerCase(Locale.ROOT);
            whisperText.setText(live.caption.isEmpty() ? (spin + "  " + routeHint) : live.caption);
            whisperText.setTextColor(TEXT_SOFT);
            whisperMeta.setText(live.caption.isEmpty() ? "" : (spin + "  " + routeHint.toUpperCase(Locale.ROOT)));
            whisperMeta.setTextColor(SKY);
        } else if (live.phase == TurnHistory.Phase.SPEAKING) {
            whisperDot.setVisibility(View.VISIBLE);
            whisperDot.setBackground(circle(this, CORAL, 0));
            whisperText.setText(live.caption.isEmpty() ? "Speaking..." : live.caption);
            whisperText.setTextColor(TEXT);
            whisperMeta.setText("SPEAKING");
            whisperMeta.setTextColor(CORAL);
        } else {
            whisperDot.setVisibility(View.GONE);
            String voice = VoiceService.status == null ? "Stopped" : VoiceService.status;
            boolean online = "Online via relay".equals(relayState) && "Connected".equalsIgnoreCase(voice);
            whisperText.setText("");
            whisperMeta.setText(online ? "READY · SPEAK TO MOLTY"
                : "Connected".equalsIgnoreCase(voice) ? "VOICE BOX CONNECTED"
                : "Stopped".equalsIgnoreCase(voice) ? "VOICE BOX OFF · START IT IN SETTINGS"
                : voice.toUpperCase(Locale.ROOT));
            whisperMeta.setTextColor(FAINT);
        }
    }

    private String relayStatus() {
        String token = saved.getString("agent_token", "");
        String device = saved.getString("device", "");
        HttpUrl base = HttpUrl.parse(saved.getString("relay", ""));
        if (base == null || device.isEmpty()) return "Setup needed";
        if (token.isEmpty()) return "Agent token needed";
        HttpUrl url = base.newBuilder().addPathSegments("v1/devices").addPathSegment(device).addPathSegment("cmd").build();
        Request request = new Request.Builder().url(url).header("Authorization", "Bearer " + token)
            .post(RequestBody.create("{\"name\":\"status\",\"args\":{}}", VoiceService.JSON)).build();
        try (Response response = http.newCall(request).execute()) {
            if (response.code() == 401 || response.code() == 403) return "Access denied";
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
        turnsContainer.removeAllViews();
        long now = System.currentTimeMillis();
        turnCountView.setText(recent.isEmpty() ? "" : recent.size() + (recent.size() == 1 ? " turn" : " turns"));

        if (recent.isEmpty()) {
            TextView empty = label(this, "Speak to Molty to start a conversation.", 15f, MUTED, SANS);
            empty.setGravity(Gravity.CENTER);
            empty.setPadding(dp(this, 16), dp(this, 28), dp(this, 16), dp(this, 28));
            turnsContainer.addView(empty);
            return;
        }

        int maxUserWidth = Math.round(getResources().getDisplayMetrics().widthPixels * 0.78f);
        for (int i = 0; i < recent.size(); i++) {
            TurnHistory.Turn turn = recent.get(i);
            if (i > 0) {
                View sep = hairline(this, 0);
                LinearLayout.LayoutParams sepLp = (LinearLayout.LayoutParams) sep.getLayoutParams();
                sepLp.topMargin = dp(this, 16);
                sepLp.bottomMargin = dp(this, 16);
                turnsContainer.addView(sep, sepLp);
            }

            LinearLayout exchange = new LinearLayout(this);
            exchange.setOrientation(LinearLayout.VERTICAL);

            // User utterance: right-aligned glass bubble, no clunky "Heard" label
            if (!turn.heard.isEmpty()) {
                LinearLayout userWrap = new LinearLayout(this);
                userWrap.setGravity(Gravity.END);
                TextView bubble = label(this, turn.heard, 15.5f, TEXT_SOFT, SANS);
                bubble.setMaxWidth(maxUserWidth);
                bubble.setLineSpacing(dp(this, 3), 1f);
                bubble.setBackground(roundedBox(this, USER_BUBBLE, LINE, 18, 18, 5, 18));
                bubble.setPadding(dp(this, 15), dp(this, 11), dp(this, 15), dp(this, 11));
                userWrap.addView(bubble);
                exchange.addView(userWrap);
            }

            // Molty response: open editorial block on black glass with delicate route accent bar
            if (!turn.said.isEmpty()) {
                LinearLayout replyRow = new LinearLayout(this);
                replyRow.setOrientation(LinearLayout.HORIZONTAL);
                replyRow.setGravity(Gravity.TOP);

                View accentBar = new View(this);
                accentBar.setBackground(box(this, routeAccentColor(turn.route), 0, 999));
                LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(
                    dp(this, 2.5f), ViewGroup.LayoutParams.MATCH_PARENT);
                barLp.topMargin = dp(this, 3);
                barLp.bottomMargin = dp(this, 2);
                barLp.rightMargin = dp(this, 12);
                replyRow.addView(accentBar, barLp);

                TextView replyText = label(this, turn.said, 16f, TEXT, SANS);
                replyText.setLineSpacing(dp(this, 4), 1f);
                replyRow.addView(replyText, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                addRow(this, exchange, replyRow, turn.heard.isEmpty() ? 2 : 12);
            }

            // Quiet metadata row: route micro-badge + latency + relative time
            String latency = TurnHistory.formatLatency(turn.ms);
            String ago = TurnHistory.formatRelativeTime(turn.timestamp, now);
            if (!turn.route.isEmpty() || !latency.isEmpty() || !ago.isEmpty()) {
                LinearLayout meta = new LinearLayout(this);
                meta.setGravity(Gravity.CENTER_VERTICAL);
                meta.setPadding(dp(this, 14), 0, 0, 0);

                if (!turn.route.isEmpty()) {
                    String badgeLabel = turn.route.toLowerCase(Locale.ROOT);
                    if ("Skill".equals(turn.route) && !turn.detail.isEmpty()) {
                        badgeLabel = badgeLabel + " · " + turn.detail.toLowerCase(Locale.ROOT);
                    }
                    TextView pill = mono(this, badgeLabel, 10.5f, routeTextColor(turn.route));
                    pill.setBackground(box(this, routeBgColor(turn.route), routeBorderColor(turn.route), 999));
                    pill.setPadding(dp(this, 8), dp(this, 2.5f), dp(this, 8), dp(this, 2.5f));
                    LinearLayout.LayoutParams pLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                    pLp.rightMargin = dp(this, 8);
                    meta.addView(pill, pLp);
                }

                if (!latency.isEmpty()) {
                    TextView speed = mono(this, latency, 11f, MUTED);
                    meta.addView(speed);
                }

                View spacer = new View(this);
                meta.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1f));

                if (!ago.isEmpty()) {
                    meta.addView(mono(this, ago, 10.5f, FAINT));
                }

                addRow(this, exchange, meta, 8);
            }

            turnsContainer.addView(exchange);
        }
    }

    private static int routeAccentColor(String route) {
        if ("Answer".equals(route)) return MINT;
        if ("Skill".equals(route)) return SKY;
        if ("Agent".equals(route)) return LAVENDER;
        return LINE_STRONG;
    }

    private static int routeTextColor(String route) {
        if ("Answer".equals(route)) return MINT_SOFT;
        if ("Skill".equals(route)) return SKY;
        if ("Agent".equals(route)) return LAVENDER;
        return MUTED;
    }

    private static int routeBgColor(String route) {
        if ("Answer".equals(route)) return MINT_TINT;
        if ("Skill".equals(route)) return SKY_TINT;
        if ("Agent".equals(route)) return LAVENDER_TINT;
        return GLASS;
    }

    private static int routeBorderColor(String route) {
        if ("Answer".equals(route)) return MINT_BORDER;
        if ("Skill".equals(route)) return SKY_BORDER;
        if ("Agent".equals(route)) return LAVENDER_BORDER;
        return LINE;
    }
}
