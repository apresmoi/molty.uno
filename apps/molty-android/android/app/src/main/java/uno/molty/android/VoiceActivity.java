package uno.molty.android;

import static uno.molty.android.PhoneStyle.*;
import static uno.molty.android.VoiceProtocol.json;

import android.app.Activity;
import android.app.Dialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import okhttp3.HttpUrl;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Calm, grouped Settings screen with progressive disclosure.
 * Advanced connection fields and agent credentials stay tucked away until expanded.
 */
public final class VoiceActivity extends Activity {
    private static final int IMPORT = 1, EXPORT = 2;
    private static final long MODEL_LIMIT = 4L * 1024 * 1024 * 1024;
    private static final String[] LOGS = { TurnLog.PREVIOUS, TurnLog.FILE };

    private final Handler ui = new Handler(Looper.getMainLooper());
    private SharedPreferences saved;
    private Banner banner;

    private View headerDot;
    private TextView headerStatus;
    private View boxDot;
    private TextView boxSubtitle, boxAction;
    private TextView modelStatus;
    private TextView pairingSubtitle, consoleSubtitle, assistantSummary;

    private EditText consoleInput, relayInput, deviceInput, ownerInput;
    private EditText apiInput, apiKeyInput, apiModelInput, agentTokenInput;
    private SegmentedControl voiceModeControl;

    private boolean busy;
    private String lastServiceStatus = "";

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            refreshState();
            ui.postDelayed(this, 1500);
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

        LinearLayout content = column(this, 20, 12);
        applySystemInsets(content, 20, 12, 20, 32);
        scroll.addView(content);

        // Top navigation bar
        LinearLayout topBar = new LinearLayout(this);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.addView(iconButton(this, R.drawable.ic_molty_back, "Back to Molty", this::finish));

        TextView title = label(this, "Settings", 21f, TEXT, SANS_MEDIUM);
        title.setLetterSpacing(-0.02f);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        titleLp.leftMargin = dp(this, 14);
        topBar.addView(title, titleLp);

        LinearLayout statusPill = new LinearLayout(this);
        statusPill.setGravity(Gravity.CENTER_VERTICAL);
        statusPill.setBackground(box(this, GLASS, LINE, 999));
        statusPill.setPadding(dp(this, 11), dp(this, 6), dp(this, 13), dp(this, 6));
        headerDot = new View(this);
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(this, 7), dp(this, 7));
        dotLp.rightMargin = dp(this, 7);
        statusPill.addView(headerDot, dotLp);
        headerStatus = mono(this, VoiceService.status, 11.5f, MINT_SOFT);
        statusPill.addView(headerStatus);
        topBar.addView(statusPill);
        content.addView(topBar);

        // 1. Voice box hero card
        addRow(this, content, sectionCaption(this, "Voice box"), 22);
        LinearLayout boxCard = cardGroup(this);
        LinearLayout boxTop = new LinearLayout(this);
        boxTop.setGravity(Gravity.CENTER_VERTICAL);
        boxTop.setPadding(dp(this, 16), dp(this, 16), dp(this, 14), dp(this, 16));

        boxDot = new View(this);
        LinearLayout.LayoutParams bDotLp = new LinearLayout.LayoutParams(dp(this, 9), dp(this, 9));
        bDotLp.rightMargin = dp(this, 12);
        boxTop.addView(boxDot, bDotLp);

        LinearLayout boxInfo = new LinearLayout(this);
        boxInfo.setOrientation(LinearLayout.VERTICAL);
        boxInfo.addView(label(this, "Phone voice box", 15.5f, TEXT, SANS_MEDIUM));
        boxSubtitle = mono(this, "", 11.5f, MUTED);
        addRow(this, boxInfo, boxSubtitle, 3);
        boxTop.addView(boxInfo, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        boxAction = compactPill(this, "Start", MINT, 0, MINT_INK, this::toggleVoiceBox);
        boxTop.addView(boxAction);
        boxCard.addView(boxTop);
        boxCard.addView(hairline(this, 16));

        LinearLayout modelRow = new LinearLayout(this);
        modelRow.setGravity(Gravity.CENTER_VERTICAL);
        modelRow.setPadding(dp(this, 16), dp(this, 13), dp(this, 14), dp(this, 13));
        LinearLayout modelInfo = new LinearLayout(this);
        modelInfo.setOrientation(LinearLayout.VERTICAL);
        modelInfo.addView(label(this, "On-device models", 14.5f, TEXT_SOFT, SANS));
        modelStatus = mono(this, "", 11.5f, MUTED);
        addRow(this, modelInfo, modelStatus, 2);
        modelRow.addView(modelInfo, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        modelRow.addView(compactPill(this, "Import ZIP", ELEVATED, LINE_STRONG, TEXT_SOFT,
            () -> picker(IMPORT, Intent.ACTION_OPEN_DOCUMENT, "application/zip")));
        boxCard.addView(modelRow);
        addRow(this, content, boxCard, 8);

        // 2. Molty device group
        addRow(this, content, sectionCaption(this, "Molty"), 24);
        LinearLayout moltyCard = cardGroup(this);

        pairingSubtitle = mono(this, "", 11.5f, MUTED);
        moltyCard.addView(navRow("Pair with Molty", pairingSubtitle, () ->
            startActivity(new Intent(this, PairingActivity.class))));
        moltyCard.addView(hairline(this, 16));

        consoleSubtitle = mono(this, "", 11.5f, MUTED);
        moltyCard.addView(navRow("Device console", consoleSubtitle, this::openConsole));
        moltyCard.addView(hairline(this, 16));

        moltyCard.addView(navRow("Change creature", mono(this, "Pick Molty over relay", 11.5f, MUTED),
            this::pickCreature));
        moltyCard.addView(hairline(this, 16));

        LinearLayout modeRow = column(this, 16, 14);
        LinearLayout modeHead = new LinearLayout(this);
        modeHead.setGravity(Gravity.CENTER_VERTICAL);
        modeHead.addView(label(this, "Voice mode", 15f, TEXT, SANS_MEDIUM),
            new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        modeHead.addView(mono(this, "relay", 11f, FAINT));
        modeRow.addView(modeHead);
        voiceModeControl = new SegmentedControl(
            this,
            new String[]{"Auto", "Box", "Cloud", "Off"},
            new String[]{"auto", "box", "cloud", "off"},
            modeIndex(saved.getString("voice_mode", "auto")),
            this::setVoiceMode
        );
        addRow(this, modeRow, voiceModeControl.view, 10);
        moltyCard.addView(modeRow);
        addRow(this, content, moltyCard, 8);

        // 3. Assistant (collapsible)
        addRow(this, content, sectionCaption(this, "Assistant"), 24);
        assistantSummary = mono(this, "", 11.5f, MUTED);
        LinearLayout assistantFields = column(this, 16, 0);
        assistantFields.setPadding(dp(this, 16), 0, dp(this, 16), dp(this, 16));
        assistantFields.addView(hairline(this, 0));

        addRow(this, assistantFields, fieldCaption("Paired agent token"), 14);
        agentTokenInput = inputField(this, "Token for on-device answers & skills",
            saved.getString("agent_token", ""), true, true);
        addRow(this, assistantFields, agentTokenInput, 6);

        addRow(this, assistantFields, fieldCaption("Delegation API base URL"), 14);
        apiInput = inputField(this, "https://api.example.com/v1",
            saved.getString("delegate_url", ""), false, true);
        addRow(this, assistantFields, apiInput, 6);

        addRow(this, assistantFields, fieldCaption("API key"), 14);
        apiKeyInput = inputField(this, "Optional bearer key",
            saved.getString("delegate_key", ""), true, true);
        addRow(this, assistantFields, apiKeyInput, 6);

        addRow(this, assistantFields, fieldCaption("Model"), 14);
        apiModelInput = inputField(this, PhoneAgent.DEFAULT_MODEL,
            PhoneAgent.delegateModel(saved), false, true);
        addRow(this, assistantFields, apiModelInput, 6);

        addRow(this, assistantFields, primaryButton(this, "Save assistant settings", this::saveAssistant), 16);
        addRow(this, content, disclosureCard("On-device & agent", assistantSummary, assistantFields), 8);

        // 4. Advanced & diagnostics (tucked away)
        addRow(this, content, sectionCaption(this, "Advanced"), 24);
        LinearLayout advCard = cardGroup(this);

        LinearLayout advFields = column(this, 16, 0);
        advFields.setPadding(dp(this, 16), 0, dp(this, 16), dp(this, 16));
        advFields.addView(hairline(this, 0));

        addRow(this, advFields, fieldCaption("Local console address"), 14);
        consoleInput = inputField(this, "http://molty.local",
            saved.getString("console", "http://molty.local"), false, true);
        addRow(this, advFields, consoleInput, 6);

        addRow(this, advFields, fieldCaption("Relay URL"), 14);
        relayInput = inputField(this, "https://relay.molty.uno",
            saved.getString("relay", ""), false, true);
        addRow(this, advFields, relayInput, 6);

        addRow(this, advFields, fieldCaption("Molty device ID"), 14);
        deviceInput = inputField(this, "molty-xxxxxxxx",
            saved.getString("device", ""), false, true);
        addRow(this, advFields, deviceInput, 6);

        addRow(this, advFields, fieldCaption("Molty owner key"), 14);
        ownerInput = inputField(this, "Saved from local console",
            saved.getString(ownerPreference(), ""), true, true);
        addRow(this, advFields, ownerInput, 6);

        LinearLayout advActions = new LinearLayout(this);
        advActions.setOrientation(LinearLayout.HORIZONTAL);
        TextView saveConn = secondaryButton(this, "Save connection", this::saveConnection);
        LinearLayout.LayoutParams leftLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        leftLp.rightMargin = dp(this, 8);
        advActions.addView(saveConn, leftLp);
        TextView manageAgents = secondaryButton(this, "Manage agents", this::showAgentsSheet);
        advActions.addView(manageAgents, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        addRow(this, advFields, advActions, 16);

        advCard.addView(disclosureSection("Connection & owner controls",
            mono(this, "Console URL, relay, device ID, agents", 11.5f, MUTED), advFields));
        advCard.addView(hairline(this, 16));
        advCard.addView(navRow("Export turn log",
            mono(this, "JSONL transcript and timings", 11.5f, MUTED),
            () -> picker(EXPORT, Intent.ACTION_CREATE_DOCUMENT, "application/x-ndjson")));
        addRow(this, content, advCard, 8);

        statusScrim(root);
        banner = new Banner(this, root);
        setContentView(root);
        refreshState();
    }

    private View navRow(String title, TextView subtitle, Runnable action) {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(this, 16), dp(this, 15), dp(this, 14), dp(this, 15));
        row.setBackground(ripple(this, 0x1a3ccf96, box(this, 0x00000000, 0, 0)));
        row.setClickable(true);
        row.setFocusable(true);
        row.setOnClickListener(v -> action.run());

        LinearLayout textCol = new LinearLayout(this);
        textCol.setOrientation(LinearLayout.VERTICAL);
        textCol.addView(label(this, title, 15f, TEXT, SANS_MEDIUM));
        subtitle.setSingleLine(true);
        subtitle.setEllipsize(TextUtils.TruncateAt.END);
        addRow(this, textCol, subtitle, 3);
        row.addView(textCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        row.addView(icon(this, R.drawable.ic_molty_chevron_right, 18, FAINT));
        return row;
    }

    private LinearLayout disclosureCard(String title, TextView subtitle, LinearLayout body) {
        LinearLayout card = cardGroup(this);
        card.addView(disclosureSection(title, subtitle, body));
        return card;
    }

    private LinearLayout disclosureSection(String title, TextView subtitle, LinearLayout body) {
        LinearLayout wrapper = new LinearLayout(this);
        wrapper.setOrientation(LinearLayout.VERTICAL);

        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(dp(this, 16), dp(this, 15), dp(this, 14), dp(this, 15));
        header.setBackground(ripple(this, 0x1a3ccf96, box(this, 0x00000000, 0, 0)));
        header.setClickable(true);
        header.setFocusable(true);

        LinearLayout textCol = new LinearLayout(this);
        textCol.setOrientation(LinearLayout.VERTICAL);
        textCol.addView(label(this, title, 15f, TEXT, SANS_MEDIUM));
        subtitle.setSingleLine(true);
        subtitle.setEllipsize(TextUtils.TruncateAt.END);
        addRow(this, textCol, subtitle, 3);
        header.addView(textCol, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        ImageView chevron = icon(this, R.drawable.ic_molty_chevron_down, 18, MUTED);
        header.addView(chevron);
        body.setVisibility(View.GONE);
        header.setOnClickListener(v -> {
            boolean open = body.getVisibility() != View.VISIBLE;
            body.setVisibility(open ? View.VISIBLE : View.GONE);
            chevron.animate().rotation(open ? 180f : 0f).setDuration(180).start();
        });

        wrapper.addView(header);
        wrapper.addView(body);
        return wrapper;
    }

    private TextView fieldCaption(String text) {
        return label(this, text, 12.5f, MUTED, SANS_MEDIUM);
    }

    @Override protected void onResume() {
        super.onResume();
        syncSavedFields();
        refreshState();
        ui.removeCallbacks(poll);
        ui.postDelayed(poll, 1500);
    }

    @Override protected void onPause() {
        ui.removeCallbacks(poll);
        super.onPause();
    }

    private void syncSavedFields() {
        if (consoleInput != null && !consoleInput.hasFocus()) {
            consoleInput.setText(saved.getString("console", "http://molty.local"));
        }
        if (relayInput != null && !relayInput.hasFocus()) {
            relayInput.setText(saved.getString("relay", ""));
        }
        if (deviceInput != null && !deviceInput.hasFocus()) {
            deviceInput.setText(saved.getString("device", ""));
        }
        if (ownerInput != null && !ownerInput.hasFocus()) {
            ownerInput.setText(saved.getString(ownerPreference(), ""));
        }
    }

    private void refreshState() {
        String st = VoiceService.status == null ? "Stopped" : VoiceService.status;
        boolean connected = "Connected".equalsIgnoreCase(st);
        boolean active = connected || "Loading models".equalsIgnoreCase(st)
            || "Connecting".equalsIgnoreCase(st) || "Reconnecting".equalsIgnoreCase(st);
        int dotColor = connected ? MINT : active ? WARN : FAINT;

        headerDot.setBackground(circle(this, dotColor, 0));
        headerStatus.setText(st);
        headerStatus.setTextColor(connected ? MINT_SOFT : active ? WARN : MUTED);

        boxDot.setBackground(circle(this, dotColor, 0));
        String deviceId = saved.getString("device", "");
        boolean paired = !saved.getString("token", "").isEmpty() && !deviceId.isEmpty();
        if (connected && !deviceId.isEmpty()) {
            boxSubtitle.setText("Connected · " + deviceId);
            boxSubtitle.setTextColor(MINT_SOFT);
        } else {
            boxSubtitle.setText(st);
            boxSubtitle.setTextColor(active ? WARN : MUTED);
        }

        if (active) {
            boxAction.setText("Stop");
            boxAction.setTextColor(DANGER);
            boxAction.setBackground(ripple(this, 0x33ff8a7a, box(this, DANGER_TINT, DANGER_BORDER, 999)));
        } else {
            boxAction.setText("Start");
            boxAction.setTextColor(MINT_INK);
            boxAction.setBackground(ripple(this, 0x33000000, box(this, MINT, 0, 999)));
        }

        boolean modelsReady = VoiceService.talkerModel(new File(getFilesDir(), "models")) != null;
        modelStatus.setText(modelsReady ? "Installed and ready" : "Not imported yet");
        modelStatus.setTextColor(modelsReady ? MINT_SOFT : WARN);

        if (paired) {
            pairingSubtitle.setText("Paired · " + deviceId);
            pairingSubtitle.setTextColor(MINT_SOFT);
        } else {
            pairingSubtitle.setText("Not paired yet");
            pairingSubtitle.setTextColor(WARN);
        }

        String consoleHost = saved.getString("console", "http://molty.local").replaceFirst("^https?://", "");
        consoleSubtitle.setText(consoleHost);

        boolean hasToken = !saved.getString("agent_token", "").isEmpty();
        boolean hasSub = !saved.getString("delegate_url", "").isEmpty();
        String model = PhoneAgent.delegateModel(saved);
        if (hasToken && hasSub) {
            assistantSummary.setText("On-device + " + (model.isEmpty() ? "agent" : model));
            assistantSummary.setTextColor(MINT_SOFT);
        } else if (hasToken) {
            assistantSummary.setText("On-device answers and skills");
            assistantSummary.setTextColor(MINT_SOFT);
        } else {
            assistantSummary.setText("Add agent token to enable replies");
            assistantSummary.setTextColor(MUTED);
        }

        lastServiceStatus = st;
    }

    private void toggleVoiceBox() {
        if (busy) return;
        String st = VoiceService.status == null ? "Stopped" : VoiceService.status;
        boolean active = "Connected".equalsIgnoreCase(st) || "Loading models".equalsIgnoreCase(st)
            || "Connecting".equalsIgnoreCase(st) || "Reconnecting".equalsIgnoreCase(st);
        if (active) {
            stopService(new Intent(this, VoiceService.class));
            banner.show("Voice box stopped", false);
        } else {
            startForegroundService(new Intent(this, VoiceService.class));
            banner.show("Starting voice box...", false);
        }
        ui.postDelayed(this::refreshState, 400);
    }

    private void openConsole() {
        try {
            String url = parseBase(consoleInput.getText().toString().trim());
            saved.edit().putString("console", url).apply();
            startActivity(new Intent(this, ConsoleActivity.class));
        } catch (IllegalArgumentException e) {
            banner.show(e.getMessage(), true);
        }
    }

    private void saveAssistant() {
        String address = apiInput.getText().toString().trim();
        if (!address.isEmpty() && HttpUrl.parse(address) == null) {
            banner.show("Enter a valid API base URL", true);
            return;
        }
        saved.edit()
            .putString("delegate_url", address)
            .putString("delegate_key", apiKeyInput.getText().toString().trim())
            .putString("delegate_model", apiModelInput.getText().toString().trim())
            .putString("agent_token", agentTokenInput.getText().toString().trim())
            .apply();
        refreshState();
        banner.show("Assistant settings saved", false);
    }

    private void saveConnection() {
        try {
            String consoleUrl = parseBase(consoleInput.getText().toString().trim());
            String relayUrl = relayInput.getText().toString().trim();
            if (!relayUrl.isEmpty()) relayUrl = parseBase(relayUrl);
            String dev = deviceInput.getText().toString().trim();
            String owner = ownerInput.getText().toString().trim();
            SharedPreferences.Editor ed = saved.edit()
                .putString("console", consoleUrl)
                .putString("relay", relayUrl)
                .putString("device", dev);
            if (!owner.isEmpty() && !relayUrl.isEmpty() && !dev.isEmpty()) {
                ed.putString("owner:" + relayUrl.replaceAll("/+$", "") + ":" + dev, owner);
            }
            ed.apply();
            refreshState();
            banner.show("Connection settings saved", false);
        } catch (IllegalArgumentException e) {
            banner.show(e.getMessage(), true);
        }
    }

    private void setVoiceMode(String mode) {
        String key = currentOwnerKey();
        if (key.isEmpty()) {
            banner.show("Add Molty owner key in Advanced first", true);
            return;
        }
        String endpoint;
        try {
            endpoint = deviceEndpoint();
        } catch (IllegalArgumentException e) {
            banner.show(e.getMessage(), true);
            return;
        }
        saved.edit().putString("voice_mode", mode).apply();
        work(() -> {
            request("POST", endpoint + "/voice", json("mode", mode), "X-Molty-Owner-Key", key);
            return "Voice mode set to " + mode;
        });
    }

    private void pickCreature() {
        String token = saved.getString("agent_token", "").trim();
        if (token.isEmpty()) token = agentTokenInput.getText().toString().trim();
        if (token.isEmpty()) {
            banner.show("Add a paired agent token in Assistant first", true);
            return;
        }
        String endpoint;
        try {
            endpoint = deviceEndpoint() + "/cmd";
        } catch (IllegalArgumentException e) {
            banner.show(e.getMessage(), true);
            return;
        }
        final String bearer = token;
        work(() -> {
            JSONObject data = request("POST", endpoint, json("name", "creature.list", "args", json()),
                "Authorization", "Bearer " + bearer).getJSONObject("result");
            JSONArray list = data.getJSONArray("creatures");
            String activeId = data.optString("active", "");
            List<String> ids = new ArrayList<>();
            List<String> names = new ArrayList<>();
            for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.getJSONObject(i);
                ids.add(item.getString("id"));
                names.add(item.optString("name", item.getString("id")));
            }
            ui.post(() -> showCreatureSheet(endpoint, bearer, ids, names, activeId));
            return "";
        });
    }

    private void showCreatureSheet(String endpoint, String bearer, List<String> ids, List<String> names, String activeId) {
        if (isDestroyed()) return;
        LinearLayout list = cardGroup(this);
        final Dialog[] holder = new Dialog[1];
        for (int i = 0; i < ids.size(); i++) {
            final String id = ids.get(i);
            final String name = names.get(i);
            boolean isCurrent = id.equals(activeId);
            if (i > 0) list.addView(hairline(this, 16));
            LinearLayout row = new LinearLayout(this);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(dp(this, 16), dp(this, 15), dp(this, 16), dp(this, 15));
            row.setBackground(ripple(this, 0x223ccf96, box(this, 0x00000000, 0, 0)));
            row.setClickable(true);
            row.setFocusable(true);
            row.addView(label(this, name, 15.5f, isCurrent ? MINT_SOFT : TEXT, SANS_MEDIUM),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            if (isCurrent) {
                row.addView(icon(this, R.drawable.ic_molty_check, 18, MINT));
            } else {
                row.addView(mono(this, id, 11.5f, FAINT));
            }
            row.setOnClickListener(v -> {
                if (holder[0] != null) holder[0].dismiss();
                work(() -> {
                    request("POST", endpoint, json("name", "creature.select", "args", json("id", id)),
                        "Authorization", "Bearer " + bearer);
                    return "Switched to " + name;
                });
            });
            list.addView(row);
        }
        holder[0] = sheet(this, "Choose a Molty", "Changes the creature on your device over relay.", list);
        holder[0].show();
    }

    private void showAgentsSheet() {
        String key = currentOwnerKey();
        if (key.isEmpty()) {
            banner.show("Enter Molty owner key first", true);
            return;
        }
        String endpoint;
        try {
            endpoint = deviceEndpoint();
        } catch (IllegalArgumentException e) {
            banner.show(e.getMessage(), true);
            return;
        }
        work(() -> {
            JSONObject result = request("GET", endpoint + "/agents", null, "X-Molty-Owner-Key", key);
            JSONArray agents = result.optJSONArray("agents");
            if (agents == null && result.optJSONObject("result") != null) {
                agents = result.optJSONObject("result").optJSONArray("agents");
            }
            JSONArray finalList = agents == null ? new JSONArray() : agents;
            ui.post(() -> renderAgentsSheet(endpoint, key, finalList));
            return "";
        });
    }

    private void renderAgentsSheet(String endpoint, String ownerKey, JSONArray agents) {
        if (isDestroyed()) return;
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        final Dialog[] holder = new Dialog[1];

        if (agents.length() == 0) {
            TextView empty = label(this, "No paired agents found on this Molty.", 14.5f, MUTED, SANS);
            empty.setPadding(0, dp(this, 6), 0, dp(this, 6));
            body.addView(empty);
        } else {
            LinearLayout card = cardGroup(this);
            for (int i = 0; i < agents.length(); i++) {
                JSONObject item = agents.optJSONObject(i);
                if (item == null) continue;
                String id = item.optString("id", item.optString("agent_id", ""));
                String name = item.optString("name", id);
                String role = item.optString("role", "agent");
                if (i > 0) card.addView(hairline(this, 16));

                LinearLayout row = new LinearLayout(this);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setPadding(dp(this, 16), dp(this, 13), dp(this, 12), dp(this, 13));

                LinearLayout info = new LinearLayout(this);
                info.setOrientation(LinearLayout.VERTICAL);
                info.addView(label(this, name, 15f, TEXT, SANS_MEDIUM));
                addRow(this, info, mono(this, role + " · " + id, 11f, MUTED), 2);
                row.addView(info, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                if (!id.isEmpty()) {
                    row.addView(compactPill(this, "Revoke", DANGER_TINT, DANGER_BORDER, DANGER, () -> {
                        if (holder[0] != null) holder[0].dismiss();
                        confirmRevoke(endpoint, ownerKey, id, name);
                    }));
                }
                card.addView(row);
            }
            body.addView(card);
        }
        addRow(this, body, secondaryButton(this, "Close", () -> {
            if (holder[0] != null) holder[0].dismiss();
        }), 14);
        holder[0] = sheet(this, "Paired agents", "Devices and assistants authorized on this Molty.", body);
        holder[0].show();
    }

    private void confirmRevoke(String endpoint, String ownerKey, String id, String name) {
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        final Dialog[] holder = new Dialog[1];
        body.addView(dangerButton(this, "Revoke access", () -> {
            if (holder[0] != null) holder[0].dismiss();
            work(() -> {
                request("DELETE", endpoint + "/agents/" + Uri.encode(id), null, "X-Molty-Owner-Key", ownerKey);
                return "Revoked " + name;
            });
        }));
        addRow(this, body, quietButton(this, "Cancel", MUTED, () -> {
            if (holder[0] != null) holder[0].dismiss();
        }), 8);
        holder[0] = sheet(this, "Revoke " + name + "?", "This agent will no longer be able to reach your Molty.", body);
        holder[0].show();
    }

    private String currentOwnerKey() {
        String typed = ownerInput == null ? "" : ownerInput.getText().toString().trim();
        return !typed.isEmpty() ? typed : saved.getString(ownerPreference(), "");
    }

    private String ownerPreference() {
        String r = saved.getString("relay", "").replaceAll("/+$", "");
        String d = saved.getString("device", "");
        return "owner:" + r + ":" + d;
    }

    private String deviceEndpoint() {
        String id = saved.getString("device", "").trim();
        if (id.isEmpty() && deviceInput != null) id = deviceInput.getText().toString().trim();
        if (id.isEmpty()) throw new IllegalArgumentException("Set a Molty device ID first");
        String rel = saved.getString("relay", "").trim();
        if (rel.isEmpty() && relayInput != null) rel = relayInput.getText().toString().trim();
        return parseBase(rel) + "/v1/devices/" + Uri.encode(id);
    }

    private static String parseBase(String raw) {
        String endpoint = raw.replaceFirst("^ws", "http").replaceAll("/+$", "");
        HttpUrl url = HttpUrl.parse(endpoint);
        if (url == null || !url.username().isEmpty() || !url.password().isEmpty()
            || url.query() != null || url.fragment() != null) {
            throw new IllegalArgumentException("Enter a valid HTTP or HTTPS address");
        }
        return endpoint;
    }

    private static int modeIndex(String mode) {
        if ("box".equalsIgnoreCase(mode)) return 1;
        if ("cloud".equalsIgnoreCase(mode)) return 2;
        if ("off".equalsIgnoreCase(mode)) return 3;
        return 0;
    }

    interface Job { String run() throws Exception; }

    private void work(Job job) {
        if (busy) return;
        busy = true;
        new Thread(() -> {
            String message;
            boolean error = false;
            try {
                message = job.run();
            } catch (Exception e) {
                error = true;
                message = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            }
            String result = message;
            boolean isError = error;
            ui.post(() -> {
                busy = false;
                if (isDestroyed()) return;
                refreshState();
                if (result != null && !result.isEmpty()) banner.show(result, isError);
            });
        }, "molty-settings").start();
    }

    private static JSONObject request(String method, String url, JSONObject data, String header, String value) throws Exception {
        Request.Builder req = new Request.Builder().url(url).method(method,
            data == null ? null : RequestBody.create(data.toString(), VoiceService.JSON));
        if (header != null) req.header(header, value);
        try (Response response = VoiceService.HTTP.newCall(req.build()).execute()) {
            JSONObject answer = new JSONObject(response.body().string());
            if (!response.isSuccessful() || !answer.optBoolean("ok", true)) {
                throw new IOException(answer.optString("error", "HTTP " + response.code()));
            }
            return answer;
        }
    }

    private void picker(int requestCode, String action, String mime) {
        Intent picker = new Intent(action).addCategory(Intent.CATEGORY_OPENABLE).setType(mime);
        if (requestCode == EXPORT) picker.putExtra(Intent.EXTRA_TITLE, TurnLog.FILE);
        startActivityForResult(picker, requestCode);
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (resultCode != RESULT_OK || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        if (requestCode == IMPORT) {
            stopService(new Intent(this, VoiceService.class));
            banner.show("Importing model pack...", false);
            work(() -> importModels(uri));
        } else if (requestCode == EXPORT) {
            work(() -> exportLog(uri));
        }
    }

    private static void delete(File node) {
        File[] children = node.listFiles();
        if (children != null) for (File child : children) delete(child);
        node.delete();
    }

    private String importModels(Uri uri) throws IOException {
        File incoming = new File(getFilesDir(), "models-incoming");
        File target = new File(getFilesDir(), "models");
        File backup = new File(getFilesDir(), "models-previous");
        if (!target.exists() && backup.exists() && !backup.renameTo(target)) throw new IOException("Cannot restore model pack");
        delete(incoming);
        if (!incoming.mkdir()) throw new IOException("Cannot open model folder");
        long bytes = 0;
        try {
            try (ZipInputStream zip = new ZipInputStream(new BufferedInputStream(getContentResolver().openInputStream(uri)))) {
                ZipEntry entry;
                byte[] buffer = new byte[65536];
                while ((entry = zip.getNextEntry()) != null) {
                    File file = new File(incoming, entry.getName()).getCanonicalFile();
                    if (!file.getPath().startsWith(incoming.getCanonicalPath() + "/")) throw new IOException("Invalid model path");
                    if (entry.isDirectory()) continue;
                    if (!file.getParentFile().isDirectory() && !file.getParentFile().mkdirs()) throw new IOException("Cannot create model directory");
                    try (OutputStream out = new FileOutputStream(file)) {
                        int n;
                        while ((n = zip.read(buffer)) != -1) {
                            bytes += n;
                            if (bytes > MODEL_LIMIT) throw new IOException("Model pack exceeds size limit");
                            out.write(buffer, 0, n);
                        }
                    }
                }
            }
            if (VoiceService.talkerModel(incoming) == null) throw new IOException("Missing " + VoiceService.MODELS[0]);
            for (String file : new String[]{"language.bin", "en/encoder.onnx", "es/encoder.onnx", "alba.wav",
                "pocket/lm_main.int8.onnx", "daniela/es_AR-daniela-high.onnx", "moonshine-en/encoder_model.ort"}) {
                if (!new File(incoming, file).isFile()) throw new IOException("Missing " + file);
            }
            delete(backup);
            if (target.exists() && !target.renameTo(backup)) throw new IOException("Cannot move old model pack");
            if (!incoming.renameTo(target)) {
                backup.renameTo(target);
                throw new IOException("Cannot install model pack");
            }
            delete(backup);
        } finally { delete(incoming); }
        return "Models ready";
    }

    private String exportLog(Uri uri) throws IOException {
        try (OutputStream out = getContentResolver().openOutputStream(uri, "wt")) {
            for (String name : LOGS) {
                File file = new File(getFilesDir(), name);
                if (file.isFile()) try (InputStream in = new FileInputStream(file)) {
                    byte[] buffer = new byte[8192];
                    int n;
                    while ((n = in.read(buffer)) != -1) out.write(buffer, 0, n);
                }
            }
        }
        return "Turn log exported";
    }
}
