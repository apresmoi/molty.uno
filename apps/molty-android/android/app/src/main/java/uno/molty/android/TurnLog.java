package uno.molty.android;

import android.content.Context;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;
import android.util.Log;
import org.json.JSONObject;
import java.io.*;
import java.nio.charset.StandardCharsets;

final class TurnLog {
    static final String TAG = "MoltyVoice";
    static final String FILE = "voice-turns.jsonl";
    static final String PREVIOUS = "voice-turns.previous.jsonl";
    private final Context context;

    TurnLog(Context context) { this.context = context; }

    synchronized void event(String id, String type, long ms, JSONObject data) {
        BatteryManager battery = context.getSystemService(BatteryManager.class);
        PowerManager power = context.getSystemService(PowerManager.class);
        JSONObject row = VoiceProtocol.json("time", System.currentTimeMillis(), "turn", id, "event", type,
            "ms", ms, "battery_pct", battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY),
            "thermal", Build.VERSION.SDK_INT >= 29 ? power.getCurrentThermalStatus() : -1, "data", data);
        String line = row.toString();
        Log.i(TAG, line);
        File file = new File(context.getFilesDir(), FILE);
        if (file.length() >= 8 * 1024 * 1024) {
            File previous = new File(context.getFilesDir(), PREVIOUS);
            if (!file.renameTo(previous)) Log.w(TAG, "Could not rotate turn log");
        }
        try (OutputStream out = new FileOutputStream(file, true)) {
            out.write((line + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (IOException e) {
            Log.e(TAG, "Could not write turn log", e);
        }
    }
}
