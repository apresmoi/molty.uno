package uno.molty.android;

import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import com.getcapacitor.BridgeActivity;

public class ConsoleActivity extends BridgeActivity {
    private String address;

    @Override public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        PhoneStyle.window(this);
        View content = findViewById(android.R.id.content);
        if (content != null) {
            content.setBackgroundColor(PhoneStyle.BG);
            PhoneStyle.applySystemInsets(content, 0, 0, 0, 0);
        }
    }

    @Override public void onResume() {
        super.onResume();
        PhoneStyle.window(this);
        if (bridge == null) return;
        bridge.getWebView().setBackgroundColor(PhoneStyle.BG);
        String next = getSharedPreferences("voice", MODE_PRIVATE).getString("console", "http://molty.local");
        if (!next.equals(address)) {
            address = next;
            bridge.getWebView().loadUrl(bridge.getAppUrl() + "/?device=" + Uri.encode(address));
        }
    }
}
