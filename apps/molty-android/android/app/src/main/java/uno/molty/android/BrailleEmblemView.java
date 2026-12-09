package uno.molty.android;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RadialGradient;
import android.graphics.Shader;
import android.os.SystemClock;
import android.view.View;

/**
 * Lightweight 60 fps native braille-dot fluid emblem for the guided pairing flow.
 * Uses Molty's authentic 2x4 braille dot lattice and pastel-mint iridescence.
 */
final class BrailleEmblemView extends View {
    private final Paint dotPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint bezelPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint rimPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint glowPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private boolean active = true;
    private boolean pulseFast = false;
    private boolean mintMode = false;
    private long startMs = SystemClock.uptimeMillis();

    BrailleEmblemView(Context context) {
        super(context);
        bezelPaint.setStyle(Paint.Style.FILL);
        bezelPaint.setColor(0xff090c0b);
        rimPaint.setStyle(Paint.Style.STROKE);
        rimPaint.setStrokeWidth(dp(1.2f));
        rimPaint.setColor(0xff1e2723);
    }

    private float dp(float v) {
        return v * getResources().getDisplayMetrics().density;
    }

    void setPairingState(boolean waitingForTap, boolean paired) {
        this.pulseFast = waitingForTap;
        this.mintMode = waitingForTap || paired;
        postInvalidateOnAnimation();
    }

    void setActive(boolean running) {
        this.active = running;
        if (running) postInvalidateOnAnimation();
    }

    @Override protected void onDraw(Canvas canvas) {
        int w = getWidth(), h = getHeight();
        if (w <= 0 || h <= 0) return;

        float t = (SystemClock.uptimeMillis() - startMs) / 1000f;
        float cx = w * 0.5f, cy = h * 0.5f;
        float maxR = Math.min(w, h) * 0.5f;
        float glassR = maxR - dp(12);

        float breath = 0.5f - 0.5f * (float) Math.cos(t * (pulseFast ? 2.8f : 1.5f));
        int accent = mintMode ? 0xff3ccf96 : 0xffb9a4ff;
        glowPaint.setShader(new RadialGradient(cx, cy, maxR,
            new int[]{withAlpha(accent, 0.16f + 0.08f * breath), Color.TRANSPARENT},
            new float[]{0.55f, 1f}, Shader.TileMode.CLAMP));
        canvas.drawCircle(cx, cy, maxR, glowPaint);

        canvas.drawCircle(cx, cy, glassR + dp(5), bezelPaint);
        canvas.drawCircle(cx, cy, glassR + dp(5), rimPaint);
        bezelPaint.setColor(0xff000000);
        canvas.drawCircle(cx, cy, glassR, bezelPaint);
        bezelPaint.setColor(0xff090c0b);

        // 18x18 braille-dot organic orb
        int cols = 20, rows = 20;
        float step = (glassR * 1.82f) / cols;
        float baseR = Math.max(dp(1.1f), step * 0.24f);
        float swell = 0.56f + 0.06f * (breath * 2f - 1f);

        for (int j = 0; j < rows; j++) {
            float ny = ((j + 0.5f) / rows) * 2f - 1f;
            for (int i = 0; i < cols; i++) {
                float nx = ((i + 0.5f) / cols) * 2f - 1f;
                float dist = (float) Math.hypot(nx, ny);
                if (dist > 0.94f) continue;

                // Two orbiting metaball lobes + ambient dust
                float c1x = 0.14f * (float) Math.cos(t * 0.8f);
                float c1y = 0.12f * (float) Math.sin(t * 1.1f);
                float c2x = -0.14f * (float) Math.cos(t * 0.65f + 1.4f);
                float c2y = 0.11f * (float) Math.sin(t * 0.9f + 0.7f);
                float d1 = (nx - c1x) * (nx - c1x) + (ny - c1y) * (ny - c1y);
                float d2 = (nx - c2x) * (nx - c2x) + (ny - c2y) * (ny - c2y);
                float field = (swell * swell * 0.24f) / (d1 + 0.045f) + (swell * swell * 0.22f) / (d2 + 0.055f);
                float wave = 0.5f + 0.5f * (float) Math.sin(nx * 4.2f + ny * 3.1f + t * (pulseFast ? 3.2f : 1.5f));

                float intensity;
                if (field > 0.82f) {
                    intensity = Math.min(1f, 0.45f + 0.55f * ((field - 0.82f) * 1.4f) * (0.72f + 0.28f * wave));
                } else {
                    float dust = ((i * 37 + j * 17) % 11) / 11f;
                    if (dust < 0.62f) continue;
                    intensity = 0.14f * (1f - dist) * (0.6f + 0.4f * wave);
                }

                int cA = mintMode ? 0xff6ef5be : 0xffffb3c7;
                int cB = mintMode ? 0xff9fc0ff : 0xffb9a4ff;
                int color = blend(cA, cB, wave);
                dotPaint.setColor(withAlpha(color, Math.min(1f, intensity)));
                float px = cx + nx * glassR * 0.9f;
                float py = cy + ny * glassR * 0.9f;
                canvas.drawCircle(px, py, baseR * (0.75f + 0.35f * intensity), dotPaint);
            }
        }

        if (active && isAttachedToWindow()) {
            postInvalidateOnAnimation();
        }
    }

    private static int withAlpha(int color, float alpha) {
        int a = Math.max(0, Math.min(255, Math.round(alpha * 255f)));
        return (color & 0x00ffffff) | (a << 24);
    }

    private static int blend(int a, int b, float t) {
        int r = (int) (Color.red(a) + (Color.red(b) - Color.red(a)) * t);
        int g = (int) (Color.green(a) + (Color.green(b) - Color.green(a)) * t);
        int bl = (int) (Color.blue(a) + (Color.blue(b) - Color.blue(a)) * t);
        return Color.rgb(r, g, bl);
    }
}
