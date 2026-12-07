package uno.molty.android;

import android.net.Uri;
import com.getcapacitor.BridgeActivity;

public class ConsoleActivity extends BridgeActivity {
    private String address;

    @Override public void onResume() {
        super.onResume();
        PhoneStyle.window(this);
        if (bridge == null) return;
        String next = getSharedPreferences("voice", MODE_PRIVATE).getString("console", "http://molty.local");
        if (!next.equals(address)) {
            address = next;
            bridge.getWebView().loadUrl(bridge.getAppUrl() + "/?device=" + Uri.encode(address));
        }
    }
}
