package uno.molty.android;

import static uno.molty.android.PhoneStyle.*;
import static uno.molty.android.VoiceProtocol.json;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputFilter;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.IOException;
import java.util.Locale;
import okhttp3.HttpUrl;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONObject;

/**
 * Guided 3-step pairing flow for connecting Molty Android to a physical Molty.
 * Step 1: Discover on local Wi-Fi or choose manual setup.
 * Step 2: Enter the 8-character link code (with advanced relay/ID tucked cleanly away).
 * Step 3: Tap Molty to approve the live challenge code.
 */
public final class PairingActivity extends Activity {
    private static final String[] SPINNER = {"⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"};

    private final Handler ui = new Handler(Looper.getMainLooper());
    private SharedPreferences saved;
    private BrailleEmblemView emblem;
    private Banner banner;
    private View[] stepBars;
    private TextView stepCaption;
    private LinearLayout step1View, step2View, step3View;
    private EditText codeInput, relayInput, deviceInput;
    private LinearLayout detailsBody;
    private ImageView detailsChevron;
    private TextView detailsSummary;
    private TextView challengeCodeView, waitLabel, step3Title, step3Subtitle, doneButton;
    private ImageView doneCheck;
    private boolean detailsOpen;
    private boolean busy;
    private boolean waitingForTap;
    private volatile boolean destroyed;
    private int currentStep = 1;
    private int spinFrame = 0;

    private final Runnable spinTick = new Runnable() {
        @Override public void run() {
            if (!waitingForTap || destroyed) return;
            spinFrame = (spinFrame + 1) % SPINNER.length;
            waitLabel.setText(SPINNER[spinFrame] + "  Waiting for tap on Molty");
            ui.postDelayed(this, 100);
        }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        saved = getSharedPreferences("voice", MODE_PRIVATE);
        window(this);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(BG);

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(BG);
        scroll.setFillViewport(true);
        scroll.setOverScrollMode(View.OVER_SCROLL_NEVER);
        root.addView(scroll, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout content = column(this, 22, 12);
        applySystemInsets(content, 22, 12, 22, 28);
        scroll.addView(content);

        // Top bar: close + step progress bars
        LinearLayout topBar = new LinearLayout(this);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.addView(iconButton(this, R.drawable.ic_molty_close, "Close pairing", this::finish));

        LinearLayout progressWrap = new LinearLayout(this);
        progressWrap.setOrientation(LinearLayout.VERTICAL);
        progressWrap.setGravity(Gravity.CENTER_HORIZONTAL);
        LinearLayout barsRow = new LinearLayout(this);
        barsRow.setGravity(Gravity.CENTER);
        stepBars = new View[3];
        for (int i = 0; i < 3; i++) {
            View bar = new View(this);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(this, 32), dp(this, 3.5f));
            if (i > 0) lp.leftMargin = dp(this, 6);
            barsRow.addView(bar, lp);
            stepBars[i] = bar;
        }
        progressWrap.addView(barsRow);
        stepCaption = mono(this, "STEP 1 OF 3", 10.5f, FAINT);
        stepCaption.setLetterSpacing(0.14f);
        LinearLayout.LayoutParams capLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        capLp.topMargin = dp(this, 6);
        progressWrap.addView(stepCaption, capLp);
        topBar.addView(progressWrap, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        View balance = new View(this);
        topBar.addView(balance, new LinearLayout.LayoutParams(dp(this, 42), dp(this, 42)));
        content.addView(topBar);

        // Living braille emblem
        emblem = new BrailleEmblemView(this);
        int emblemSize = dp(this, 148);
        LinearLayout.LayoutParams emblemLp = new LinearLayout.LayoutParams(emblemSize, emblemSize);
        emblemLp.gravity = Gravity.CENTER_HORIZONTAL;
        emblemLp.topMargin = dp(this, 18);
        content.addView(emblem, emblemLp);

        buildStep1();
        buildStep2();
        buildStep3();

        addRow(this, content, step1View, 14);
        addRow(this, content, step2View, 14);
        addRow(this, content, step3View, 14);

        statusScrim(root);
        banner = new Banner(this, root);
        setContentView(root);

        int initialStep = getIntent().getIntExtra("step", 1);
        showStep(initialStep >= 1 && initialStep <= 3 ? initialStep : 1);
    }

    private void buildStep1() {
        step1View = new LinearLayout(this);
        step1View.setOrientation(LinearLayout.VERTICAL);
        step1View.setGravity(Gravity.CENTER_HORIZONTAL);

        String existingDevice = saved.getString("device", "");
        boolean hasToken = !saved.getString("token", "").isEmpty();
        if (hasToken && !existingDevice.isEmpty()) {
            LinearLayout badge = new LinearLayout(this);
            badge.setGravity(Gravity.CENTER_VERTICAL);
            badge.setBackground(box(this, MINT_TINT, MINT_BORDER, 999));
            badge.setPadding(dp(this, 12), dp(this, 6), dp(this, 14), dp(this, 6));
            badge.addView(icon(this, R.drawable.ic_molty_check, 14, MINT));
            TextView pairedText = mono(this, "Paired to " + existingDevice, 11.5f, MINT_SOFT);
            LinearLayout.LayoutParams ptLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            ptLp.leftMargin = dp(this, 6);
            badge.addView(pairedText, ptLp);
            LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            bLp.bottomMargin = dp(this, 16);
            step1View.addView(badge, bLp);
        }

        TextView title = label(this, "Connect to your Molty", 25f, TEXT, SANS_MEDIUM);
        title.setGravity(Gravity.CENTER);
        title.setLetterSpacing(-0.02f);
        step1View.addView(title);

        TextView copy = label(this,
            "On the same Wi-Fi, your phone can read Molty's relay, device ID, and link code automatically.",
            15f, MUTED, SANS);
        copy.setGravity(Gravity.CENTER);
        copy.setLineSpacing(dp(this, 4), 1f);
        LinearLayout.LayoutParams copyLp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        copyLp.topMargin = dp(this, 10);
        copyLp.leftMargin = dp(this, 8);
        copyLp.rightMargin = dp(this, 8);
        step1View.addView(copy, copyLp);

        // Quick 3-beat overview card
        LinearLayout guideCard = cardGroup(this);
        guideCard.setPadding(dp(this, 18), dp(this, 14), dp(this, 18), dp(this, 14));
        guideCard.addView(guideRow("01", "Find Molty on Wi-Fi or enter its code"));
        addRow(this, guideCard, hairline(this, 30), 12);
        addRow(this, guideCard, guideRow("02", "Send a voice-box pair request over relay"), 12);
        addRow(this, guideCard, hairline(this, 30), 12);
        addRow(this, guideCard, guideRow("03", "Tap Molty's screen once to approve"), 12);
        addRow(this, step1View, guideCard, 24);

        addRow(this, step1View, primaryButton(this, "Find Molty on Wi-Fi", this::readFromLocalMolty), 24);
        addRow(this, step1View, secondaryButton(this, "Enter code manually", () -> showStep(2)), 10);
    }

    private LinearLayout guideRow(String num, String text) {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        TextView index = mono(this, num, 11.5f, MINT);
        LinearLayout.LayoutParams idxLp = new LinearLayout.LayoutParams(dp(this, 30), ViewGroup.LayoutParams.WRAP_CONTENT);
        row.addView(index, idxLp);
        TextView desc = label(this, text, 14f, TEXT_SOFT, SANS);
        row.addView(desc, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        return row;
    }

    private void buildStep2() {
        step2View = new LinearLayout(this);
        step2View.setOrientation(LinearLayout.VERTICAL);
        step2View.setGravity(Gravity.CENTER_HORIZONTAL);

        TextView title = label(this, "Enter the link code", 25f, TEXT, SANS_MEDIUM);
        title.setGravity(Gravity.CENTER);
        title.setLetterSpacing(-0.02f);
        step2View.addView(title);

        TextView copy = label(this,
            "Type the 8-character code shown on your Molty or its local console.",
            14.5f, MUTED, SANS);
        copy.setGravity(Gravity.CENTER);
        copy.setLineSpacing(dp(this, 3), 1f);
        addRow(this, step2View, copy, 8);

        // Hero 8-char code well
        codeInput = new EditText(this);
        codeInput.setSingleLine(true);
        codeInput.setHint("A B C D 2 3 4 5");
        codeInput.setHintTextColor(0xff303b35);
        codeInput.setTextColor(MINT_SOFT);
        codeInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f);
        codeInput.setTypeface(MONO, android.graphics.Typeface.BOLD);
        codeInput.setLetterSpacing(0.24f);
        codeInput.setGravity(Gravity.CENTER);
        codeInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        codeInput.setFilters(new InputFilter[]{new InputFilter.AllCaps(), new InputFilter.LengthFilter(8)});
        codeInput.setBackground(box(this, WELL, LINE_STRONG, 16));
        codeInput.setPadding(dp(this, 16), dp(this, 18), dp(this, 16), dp(this, 18));
        codeInput.setMinHeight(dp(this, 64));
        codeInput.setOnFocusChangeListener((v, focused) ->
            codeInput.setBackground(box(this, WELL, focused ? MINT : LINE_STRONG, 16)));
        addRow(this, step2View, codeInput, 22);

        // Collapsible connection details (relay + device ID)
        LinearLayout detailsCard = cardGroup(this);
        LinearLayout detailsHeader = new LinearLayout(this);
        detailsHeader.setGravity(Gravity.CENTER_VERTICAL);
        detailsHeader.setPadding(dp(this, 16), dp(this, 14), dp(this, 14), dp(this, 14));
        detailsHeader.setClickable(true);
        detailsHeader.setFocusable(true);

        LinearLayout headerText = new LinearLayout(this);
        headerText.setOrientation(LinearLayout.VERTICAL);
        headerText.addView(label(this, "Connection details", 14.5f, TEXT, SANS_MEDIUM));
        detailsSummary = mono(this, "", 11.5f, MUTED);
        addRow(this, headerText, detailsSummary, 3);
        detailsHeader.addView(headerText, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        detailsChevron = icon(this, R.drawable.ic_molty_chevron_down, 20, MUTED);
        detailsHeader.addView(detailsChevron);
        detailsCard.addView(detailsHeader);

        detailsBody = column(this, 16, 0);
        detailsBody.setPadding(dp(this, 16), 0, dp(this, 16), dp(this, 16));
        detailsBody.addView(hairline(this, 0));
        addRow(this, detailsBody, sectionCaption(this, "Relay URL"), 14);
        relayInput = inputField(this, "https://relay.molty.uno", saved.getString("relay", ""), false, true);
        addRow(this, detailsBody, relayInput, 6);
        addRow(this, detailsBody, sectionCaption(this, "Molty device ID"), 14);
        deviceInput = inputField(this, "molty-xxxxxxxx", saved.getString("device", ""), false, true);
        addRow(this, detailsBody, deviceInput, 6);
        detailsCard.addView(detailsBody);

        detailsOpen = saved.getString("relay", "").isEmpty() || saved.getString("device", "").isEmpty();
        applyDetailsVisibility();
        detailsHeader.setOnClickListener(v -> {
            detailsOpen = !detailsOpen;
            applyDetailsVisibility();
        });
        addRow(this, step2View, detailsCard, 18);

        addRow(this, step2View, primaryButton(this, "Pair voice box", this::startPairing), 22);
        addRow(this, step2View, quietButton(this, "Back to Wi-Fi discovery", MUTED, () -> showStep(1)), 6);
    }

    private void buildStep3() {
        step3View = new LinearLayout(this);
        step3View.setOrientation(LinearLayout.VERTICAL);
        step3View.setGravity(Gravity.CENTER_HORIZONTAL);

        doneCheck = icon(this, R.drawable.ic_molty_check, 32, MINT);
        doneCheck.setVisibility(View.GONE);
        LinearLayout.LayoutParams chkLp = new LinearLayout.LayoutParams(dp(this, 32), dp(this, 32));
        chkLp.bottomMargin = dp(this, 10);
        step3View.addView(doneCheck, chkLp);

        step3Title = label(this, "Tap Molty to approve", 25f, TEXT, SANS_MEDIUM);
        step3Title.setGravity(Gravity.CENTER);
        step3Title.setLetterSpacing(-0.02f);
        step3View.addView(step3Title);

        step3Subtitle = label(this, "Match this code on your Molty's screen, then tap it once.", 14.5f, MUTED, SANS);
        step3Subtitle.setGravity(Gravity.CENTER);
        step3Subtitle.setLineSpacing(dp(this, 3), 1f);
        addRow(this, step3View, step3Subtitle, 8);

        challengeCodeView = mono(this, "----", 34f, MINT_SOFT);
        challengeCodeView.setTypeface(MONO, android.graphics.Typeface.BOLD);
        challengeCodeView.setLetterSpacing(0.28f);
        challengeCodeView.setGravity(Gravity.CENTER);
        challengeCodeView.setBackground(box(this, MINT_TINT, MINT_BORDER, 18));
        challengeCodeView.setPadding(dp(this, 24), dp(this, 22), dp(this, 24), dp(this, 22));
        addRow(this, step3View, challengeCodeView, 22);

        waitLabel = mono(this, "⠋  Waiting for tap on Molty", 12.5f, MUTED);
        waitLabel.setGravity(Gravity.CENTER);
        addRow(this, step3View, waitLabel, 18);

        doneButton = primaryButton(this, "Done", this::finish);
        doneButton.setVisibility(View.GONE);
        addRow(this, step3View, doneButton, 24);
    }

    private void applyDetailsVisibility() {
        detailsBody.setVisibility(detailsOpen ? View.VISIBLE : View.GONE);
        detailsChevron.setRotation(detailsOpen ? 180f : 0f);
        String dev = deviceInput.getText().toString().trim();
        String rel = relayInput.getText().toString().trim().replaceFirst("^https?://", "");
        if (!dev.isEmpty() && !rel.isEmpty()) {
            detailsSummary.setText(dev + " · " + rel);
        } else if (!dev.isEmpty()) {
            detailsSummary.setText(dev);
        } else {
            detailsSummary.setText("Relay URL and device ID required");
        }
    }

    private void showStep(int step) {
        currentStep = step;
        step1View.setVisibility(step == 1 ? View.VISIBLE : View.GONE);
        step2View.setVisibility(step == 2 ? View.VISIBLE : View.GONE);
        step3View.setVisibility(step == 3 ? View.VISIBLE : View.GONE);
        stepCaption.setText("STEP " + step + " OF 3");
        for (int i = 0; i < 3; i++) {
            stepBars[i].setBackground(box(this, i < step ? MINT : LINE_STRONG, 0, 999));
        }
        if (step == 2) applyDetailsVisibility();
        emblem.setPairingState(step == 3 && waitingForTap, false);
    }

    private void readFromLocalMolty() {
        if (busy) return;
        String address = saved.getString("console", "http://molty.local").replaceFirst("^ws", "http").replaceAll("/+$", "");
        if (HttpUrl.parse(address) == null) {
            banner.show("Check your local console address in Settings", true);
            return;
        }
        busy = true;
        banner.show("Looking for Molty on Wi-Fi...", false);
        new Thread(() -> {
            try {
                JSONObject link = request("GET", address + "/api/link", null);
                ui.post(() -> {
                    busy = false;
                    if (destroyed) return;
                    String r = link.optString("relay_url").replaceFirst("^ws", "http");
                    String d = link.optString("device_id");
                    String c = link.optString("link_code");
                    String ownerKey = link.optString("owner_key");
                    if (!r.isEmpty()) relayInput.setText(r);
                    if (!d.isEmpty()) deviceInput.setText(d);
                    if (!c.isEmpty()) codeInput.setText(c.toUpperCase(Locale.ROOT));
                    if (!ownerKey.isEmpty() && !r.isEmpty() && !d.isEmpty()) {
                        saved.edit().putString("owner:" + r.replaceAll("/+$", "") + ":" + d, ownerKey).apply();
                    }
                    String voiceKey = link.optString("voice_key");   // the direct voice link's (LocalVoice)
                    if (LocalVoice.key(voiceKey) != null && !d.isEmpty()) saved.edit().putString("voice_key:" + d, voiceKey).apply();
                    detailsOpen = r.isEmpty() || d.isEmpty();
                    showStep(2);
                    banner.show("Found Molty on Wi-Fi", false);
                });
            } catch (Exception e) {
                ui.post(() -> {
                    busy = false;
                    if (destroyed) return;
                    banner.show("Could not reach " + address.replaceFirst("^https?://", ""), true);
                });
            }
        }, "molty-discover").start();
    }

    private void startPairing() {
        if (busy) return;
        String address = relayInput.getText().toString().trim().replaceFirst("^ws", "http").replaceAll("/+$", "");
        HttpUrl parsed = HttpUrl.parse(address);
        if (parsed == null || !parsed.username().isEmpty() || !parsed.password().isEmpty()
            || parsed.query() != null || parsed.fragment() != null) {
            detailsOpen = true;
            applyDetailsVisibility();
            banner.show("Enter a valid relay URL", true);
            return;
        }
        String id = deviceInput.getText().toString().trim();
        String link = codeInput.getText().toString().trim().toUpperCase(Locale.ROOT);
        if (id.isEmpty()) {
            detailsOpen = true;
            applyDetailsVisibility();
            banner.show("Enter your Molty device ID", true);
            return;
        }
        if (!link.matches("[A-Z2-9]{8}")) {
            banner.show("Enter the 8-character link code", true);
            return;
        }

        busy = true;
        waitingForTap = true;
        doneCheck.setVisibility(View.GONE);
        doneButton.setVisibility(View.GONE);
        challengeCodeView.setVisibility(View.VISIBLE);
        challengeCodeView.setText("····");
        step3Title.setText("Tap Molty to approve");
        step3Subtitle.setText("Match this code on your Molty's screen, then tap it once.");
        waitLabel.setVisibility(View.VISIBLE);
        showStep(3);
        ui.removeCallbacks(spinTick);
        ui.post(spinTick);

        new Thread(() -> {
            try {
                String endpoint = address + "/v1/pair";
                JSONObject state = request("POST", endpoint, json("device_id", id, "link_code", link,
                    "agent_name", "Molty Android", "role", "voice", "wait_s", 0));
                long deadline = SystemClock.elapsedRealtime() + 1000L * state.optInt("expires_in_s", 120);
                if (state.has("pair_id")) {
                    String challenge = state.optString("code");
                    ui.post(() -> {
                        if (!destroyed && !challenge.isEmpty()) challengeCodeView.setText(challenge);
                    });
                }
                while (!destroyed && "pending".equals(state.optString("status"))
                    && SystemClock.elapsedRealtime() < deadline) {
                    Thread.sleep(1000);
                    state = request("POST", endpoint, json("device_id", id,
                        "pair_id", state.getString("pair_id"), "wait_s", 0));
                }
                String token = state.optString("agent_token");
                if (token.isEmpty()) throw new IOException("Pairing did not complete");
                stopService(new Intent(this, VoiceService.class));
                saved.edit().putString("relay", address).putString("device", id).putString("token", token).apply();
                ui.post(() -> {
                    busy = false;
                    waitingForTap = false;
                    if (destroyed) return;
                    emblem.setPairingState(false, true);
                    doneCheck.setVisibility(View.VISIBLE);
                    challengeCodeView.setVisibility(View.GONE);
                    waitLabel.setVisibility(View.GONE);
                    step3Title.setText("Paired and ready");
                    step3Subtitle.setText("Start the voice box in Settings once models are imported.");
                    doneButton.setVisibility(View.VISIBLE);
                });
            } catch (Exception e) {
                String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                ui.post(() -> {
                    busy = false;
                    waitingForTap = false;
                    if (destroyed) return;
                    showStep(2);
                    banner.show(msg, true);
                });
            }
        }, "molty-pair").start();
    }

    private static JSONObject request(String method, String url, JSONObject data) throws Exception {
        Request request = new Request.Builder().url(url).method(method,
            data == null ? null : RequestBody.create(data.toString(), VoiceService.JSON)).build();
        try (Response response = VoiceService.HTTP.newCall(request).execute()) {
            JSONObject answer = new JSONObject(response.body().string());
            if (!response.isSuccessful() || !answer.optBoolean("ok", true)) {
                throw new IOException(answer.optString("error", "HTTP " + response.code()));
            }
            return answer;
        }
    }

    @Override protected void onResume() {
        super.onResume();
        emblem.setActive(true);
    }

    @Override protected void onPause() {
        emblem.setActive(false);
        super.onPause();
    }

    @Override protected void onDestroy() {
        destroyed = true;
        waitingForTap = false;
        ui.removeCallbacksAndMessages(null);
        super.onDestroy();
    }
}
