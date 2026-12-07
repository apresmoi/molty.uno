package uno.molty.android;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.Button;
import androidx.coordinatorlayout.widget.CoordinatorLayout;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private String address;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        Button voice = new Button(this);
        voice.setText("Phone settings");
        voice.setOnClickListener(v -> startActivity(new Intent(this, VoiceActivity.class)));
        CoordinatorLayout.LayoutParams placement = new CoordinatorLayout.LayoutParams(-2, -2);
        placement.gravity = Gravity.BOTTOM | Gravity.END;
        ((CoordinatorLayout) bridge.getWebView().getParent()).addView(voice, placement);
    }

    @Override public void onResume() {
        super.onResume();
        if (bridge == null) return;
        String next = getSharedPreferences("voice", MODE_PRIVATE).getString("console", "http://molty.local");
        if (!next.equals(address)) {
            address = next;
            bridge.getWebView().loadUrl(bridge.getAppUrl() + "/?device=" + Uri.encode(address));
        }
    }
}
