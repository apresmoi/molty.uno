package uno.molty.android;

import static uno.molty.android.VoiceProtocol.json;
import static uno.molty.android.PhoneStyle.*;

import android.app.*;
import android.content.*;
import android.net.Uri;
import android.os.*;
import android.text.InputType;
import android.widget.*;
import java.io.*;
import java.util.*;
import java.util.zip.*;
import okhttp3.*;
import org.json.*;

public final class VoiceActivity extends Activity {
    private static final int IMPORT = 1, EXPORT = 2;
    private static final long MODEL_LIMIT = 4L * 1024 * 1024 * 1024;
    private static final String[] LOGS = { TurnLog.PREVIOUS, TurnLog.FILE };
    private final Handler ui = new Handler(Looper.getMainLooper());
    private LinearLayout panel;
    private TextView status;
    private EditText console, relay, device, code, owner, agent;
    private SharedPreferences saved;
    private boolean busy;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        saved = getSharedPreferences("voice", MODE_PRIVATE);
        window(this);
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(INK);
        LinearLayout content = column(this, 22);
        scroll.addView(content);
        setContentView(scroll);
        content.addView(text(this, "Settings", 32, TEXT, true));
        status = text(this, VoiceService.status, 15, MINT, true);
        row(this, content, status, 8);
        section(content, "Device console");
        console = field("Console address", saved.getString("console", "http://molty.local"), false);
        button("Open console", () -> {
            try {
                String url = base(console);
                saved.edit().putString("console", url).apply();
                startActivity(new Intent(this, ConsoleActivity.class));
            } catch (IllegalArgumentException e) { show(e.getMessage()); }
        });
        section(content, "Pairing");
        relay = field("Relay URL", saved.getString("relay", ""), false);
        device = field("Molty device ID", saved.getString("device", ""), false);
        code = field("Link code", "", false);
        button("Read relay, ID and owner key from local Molty", () -> {
            String address = base(console);
            work(() -> {
                JSONObject link = request("GET", address + "/api/link", null, null, null);
                ui.post(() -> {
                    relay.setText(link.optString("relay_url").replaceFirst("^ws", "http"));
                    device.setText(link.optString("device_id"));
                    code.setText(link.optString("link_code"));
                    owner.setText(link.optString("owner_key"));
                    if (link.has("owner_key")) saved.edit().putString(ownerPreference(), value(owner)).apply();
                });
                return "Read local Molty settings";
            });
        });
        button("Pair voice box", this::pair);
        section(content, "Agent");
        EditText api = field("Subscription API base URL", saved.getString("delegate_url", ""), false);
        EditText apiKey = field("Subscription API key", saved.getString("delegate_key", ""), true);
        EditText apiModel = field("Subscription model", saved.getString("delegate_model", "codex"), false);
        EditText controls = field("Paired agent token for answering and skills", saved.getString("agent_token", ""), true);
        button("Save agent settings", () -> {
            String address = value(api);
            if (!address.isEmpty() && HttpUrl.parse(address) == null) {
                show("Enter a valid subscription API URL");
                return;
            }
            saved.edit().putString("delegate_url", address).putString("delegate_key", value(apiKey))
                .putString("delegate_model", value(apiModel)).putString("agent_token", value(controls)).apply();
            show("Agent settings saved");
        });
        section(content, "Voice box");
        button("Import model pack", () -> picker(IMPORT, Intent.ACTION_OPEN_DOCUMENT, "application/zip"));
        button("Start voice box", () -> {
            if (busy) return;
            startForegroundService(new Intent(this, VoiceService.class));
            ui.postDelayed(this::refreshStatus, 500);
        });
        button("Stop voice box", () -> {
            stopService(new Intent(this, VoiceService.class));
            show("Stopped");
        });
        section(content, "Relay controls");
        owner = field("Molty owner key", saved.getString(ownerPreference(), ""), true);
        Spinner mode = new Spinner(this);
        String[] modes = {"auto", "box", "cloud", "off"};
        mode.setAdapter(new ArrayAdapter<String>(this, android.R.layout.simple_spinner_item, modes) {
            @Override public android.view.View getView(int position, android.view.View view, android.view.ViewGroup parent) {
                return option(position);
            }

            @Override public android.view.View getDropDownView(int position, android.view.View view, android.view.ViewGroup parent) {
                return option(position);
            }

            private TextView option(int position) {
                TextView view = text(VoiceActivity.this, modes[position], 15, TEXT, false);
                int inset = dp(VoiceActivity.this, 12);
                view.setPadding(inset, inset, inset, inset);
                return view;
            }
        });
        mode.setPopupBackgroundDrawable(surface(this, SURFACE, 12));
        mode.setBackground(surface(this, SURFACE, 12));
        mode.setContentDescription("Voice mode");
        mode.setMinimumHeight(dp(this, 48));
        row(this, panel, mode, 8);
        button("Set voice mode", () -> ownerRequest("POST", "/voice", json("mode", mode.getSelectedItem())));
        button("Show agents", () -> ownerRequest("GET", "/agents", null));
        EditText revoke = field("Agent ID to revoke", "", false);
        button("Revoke agent", () -> {
            String id = value(revoke);
            if (id.isEmpty()) throw new IllegalArgumentException("Enter an agent ID");
            new AlertDialog.Builder(this).setMessage("Revoke this agent's access?")
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Revoke", (d, w) -> ownerRequest("DELETE", "/agents/" + Uri.encode(id), null)).show();
        });
        agent = field("Paired agent token for Molty picker", "", true);
        button("Pick Molty over relay", this::pickCreature);
        section(content, "Logs");
        button("Export turn log", () -> picker(EXPORT, Intent.ACTION_CREATE_DOCUMENT, "application/x-ndjson"));

    }

    @Override protected void onResume() {
        super.onResume();
        ui.removeCallbacks(poll);
        ui.post(poll);
    }

    @Override protected void onPause() {
        ui.removeCallbacks(poll);
        super.onPause();
    }

    private final Runnable poll = new Runnable() {
        @Override public void run() { refreshStatus(); ui.postDelayed(this, 2000); }
    };

    private String previousStatus;
    private void refreshStatus() {
        String next = VoiceService.status;
        if (!busy && !next.equals(previousStatus)) {
            previousStatus = next;
            show(next);
        }
    }

    private void section(LinearLayout content, String title) {
        TextView heading = text(this, title, 19, TEXT, true);
        panel = column(this, 14);
        panel.setBackground(surface(this, SURFACE, 18));
        panel.addView(heading);
        row(this, content, panel, 16);
    }

    private EditText field(String hint, String text, boolean secret) {
        EditText field = new EditText(this);
        field.setSingleLine(true);
        if (secret) field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        TextView caption = text(this, hint, 13, MUTED, true);
        field.setId(android.view.View.generateViewId());
        caption.setLabelFor(field.getId());
        row(this, panel, caption, 10);
        field.setTextSize(15);
        field.setTextColor(TEXT);
        field.setBackground(surface(this, INK, 10));
        field.setPadding(dp(this, 12), dp(this, 10), dp(this, 12), dp(this, 10));
        field.setMinHeight(dp(this, 48));
        field.setText(text);
        row(this, panel, field, 4);
        return field;
    }

    private void button(String text, Runnable click) {
        row(this, panel, PhoneStyle.button(this, text, () -> {
            try { click.run(); } catch (IllegalArgumentException e) { show(e.getMessage()); }
        }), 8);
    }

    private String value(EditText input) { return input.getText().toString().trim(); }
    private String base(EditText input) {
        String endpoint = value(input).replaceFirst("^ws", "http").replaceAll("/+$", "");
        HttpUrl url = HttpUrl.parse(endpoint);
        if (url == null || !url.username().isEmpty() || !url.password().isEmpty() ||
            url.query() != null || url.fragment() != null) throw new IllegalArgumentException("Enter a valid HTTP or HTTPS address");
        return endpoint;
    }

    private void show(String text) {
        status.setText(text);
        if (!text.equals(VoiceService.status)) Toast.makeText(this, text, Toast.LENGTH_SHORT).show();
    }

    interface Job { String run() throws Exception; }
    private void work(Job job) {
        if (busy) return;
        busy = true;
        show("Working");
        new Thread(() -> {
            String message;
            try { message = job.run(); }
            catch (Exception e) { message = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage(); }
            String result = message;
            ui.post(() -> { busy = false; if (!isDestroyed()) show(result); });
        }, "molty-settings").start();
    }

    private void pair() {
        String address = base(relay), id = value(device), link = value(code).toUpperCase(Locale.ROOT);
        if (id.isEmpty() || !link.matches("[A-Z2-9]{8}")) throw new IllegalArgumentException("Enter a device ID and eight-character link code");
        work(() -> {
            String endpoint = address + "/v1/pair";
            JSONObject state = request("POST", endpoint, json("device_id", id, "link_code", link, "agent_name",
                "Molty Android", "role", "voice", "wait_s", 0), null, null);
            long deadline = SystemClock.elapsedRealtime() + 1000L * state.optInt("expires_in_s", 120);
            if (state.has("pair_id")) {
                String challenge = state.optString("code");
                ui.post(() -> show("Tap Molty to approve " + challenge));
            }
            while ("pending".equals(state.optString("status")) && SystemClock.elapsedRealtime() < deadline) {
                Thread.sleep(1000);
                state = request("POST", endpoint, json("device_id", id, "pair_id", state.getString("pair_id"), "wait_s", 0), null, null);
            }
            String token = state.optString("agent_token");
            if (token.isEmpty()) throw new IOException("Pairing did not complete");
            stopService(new Intent(this, VoiceService.class));
            saved.edit().putString("relay", address).putString("device", id).putString("token", token).apply();
            ui.post(() -> code.setText(""));
            return "Paired. Start voice box when models are ready.";
        });
    }

    private String deviceEndpoint() {
        String id = value(device);
        if (id.isEmpty()) throw new IllegalArgumentException("Enter a Molty device ID");
        return base(relay) + "/v1/devices/" + Uri.encode(id);
    }

    private String ownerPreference() {
        return "owner:" + value(relay).replaceAll("/+$", "") + ":" + value(device);
    }

    private void ownerRequest(String method, String path, JSONObject body) {
        String endpoint = deviceEndpoint(), key = value(owner);
        if (key.isEmpty()) { show("Read or enter the Molty owner key"); return; }
        String preference = ownerPreference();
        work(() -> {
            JSONObject result = request(method, endpoint + path, body, "X-Molty-Owner-Key", key);
            saved.edit().putString(preference, key).apply();
            if (method.equals("GET")) ui.post(() -> new AlertDialog.Builder(this).setTitle("Agents")
                .setMessage(result.toString()).setPositiveButton("Close", null).show());
            return "Relay settings updated";
        });
    }

    private void pickCreature() {
        String endpoint = deviceEndpoint() + "/cmd", token = value(agent);
        if (token.isEmpty()) throw new IllegalArgumentException("Enter a paired agent token");
        work(() -> {
            JSONObject data = request("POST", endpoint, json("name", "creature.list", "args", json()),
                "Authorization", "Bearer " + token).getJSONObject("result");
            JSONArray list = data.getJSONArray("creatures");
            String[] names = new String[list.length()], ids = new String[list.length()];
            for (int i = 0; i < list.length(); i++) {
                ids[i] = list.getJSONObject(i).getString("id");
                names[i] = list.getJSONObject(i).optString("name", ids[i]);
            }
            ui.post(() -> new AlertDialog.Builder(this).setTitle("Pick Molty").setItems(names, (d, index) ->
                work(() -> {
                    request("POST", endpoint, json("name", "creature.select", "args", json("id", ids[index])),
                        "Authorization", "Bearer " + token);
                    return "Selected " + names[index];
                })).setNegativeButton("Cancel", null).show());
            return "Choose a Molty";
        });
    }

    private static JSONObject request(String method, String url, JSONObject data, String header, String value) throws Exception {
        Request.Builder request = new Request.Builder().url(url).method(method,
            data == null ? null : RequestBody.create(data.toString(), VoiceService.JSON));
        if (header != null) request.header(header, value);
        try (Response response = VoiceService.HTTP.newCall(request.build()).execute()) {
            JSONObject answer = new JSONObject(response.body().string());
            if (!response.isSuccessful() || !answer.optBoolean("ok", true)) {
                throw new IOException(answer.optString("error", "HTTP " + response.code()));
            }
            return answer;
        }
    }

    private void picker(int request, String action, String mime) {
        Intent picker = new Intent(action).addCategory(Intent.CATEGORY_OPENABLE).setType(mime);
        if (request == EXPORT) picker.putExtra(Intent.EXTRA_TITLE, TurnLog.FILE);
        startActivityForResult(picker, request);
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (result != RESULT_OK || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        if (request == IMPORT) {
            stopService(new Intent(this, VoiceService.class));
            work(() -> importModels(uri));
        } else if (request == EXPORT) work(() -> exportLog(uri));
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
            for (String file : new String[]{VoiceService.MODEL, "language.bin", "en/encoder.onnx", "es/encoder.onnx", "alba.wav",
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
