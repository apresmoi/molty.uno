package uno.molty.android;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RadialGradient;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.SweepGradient;
import android.os.SystemClock;
import android.view.View;

/**
 * Satin anodized circular bezel + living ambient halo around Molty's braille stage.
 * Runs at display refresh rate while visible and reacts smoothly to creature mood.
 */
final class CreatureBezelView extends View {
    private final Paint glowPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint bezelFill = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint bezelRing = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint rimHighlight = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint stateArc = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final RectF arcBounds = new RectF();

    private String mood = "idle";
    private float targetLevel = 0f;
    private float smoothLevel = 0f;
    private int currentColor = 0xffb9a4ff;
    private int targetColor = 0xffb9a4ff;
    private long lastFrameMs = 0L;
    private float phase = 0f;
    private boolean animating = false;
    private float insetPx;

    CreatureBezelView(Context context, int bezelInsetPx) {
        super(context);
        this.insetPx = bezelInsetPx;
        bezelFill.setStyle(Paint.Style.FILL);
        bezelFill.setColor(0xff0b0f0d);

        bezelRing.setStyle(Paint.Style.STROKE);
        bezelRing.setStrokeWidth(dp(1.2f));
        bezelRing.setColor(0xff1e2723);

        rimHighlight.setStyle(Paint.Style.STROKE);
        rimHighlight.setStrokeWidth(dp(1f));
        rimHighlight.setColor(0x22d7ebe1);

        stateArc.setStyle(Paint.Style.STROKE);
        stateArc.setStrokeCap(Paint.Cap.ROUND);
        stateArc.setStrokeWidth(dp(2.2f));
    }

    private float dp(float v) {
        return v * getResources().getDisplayMetrics().density;
    }

    void setMood(String nextMood, float level) {
        this.mood = nextMood == null ? "idle" : nextMood;
        this.targetLevel = Math.max(0f, Math.min(1f, level));
        switch (this.mood) {
            case "listening":
                targetColor = 0xff3ccf96;
                break;
            case "thinking":
                targetColor = 0xff9fc0ff;
                break;
            case "speaking":
                targetColor = 0xffffb3c7;
                break;
            case "connecting":
                targetColor = 0xffffcf7a;
                break;
            case "sleeping":
                targetColor = 0xff5a607a;
                break;
            default:
                targetColor = 0xffb9a4ff;
                break;
        }
        postInvalidateOnAnimation();
    }

    void setActive(boolean active) {
        this.animating = active;
        if (active) {
            lastFrameMs = SystemClock.uptimeMillis();
            postInvalidateOnAnimation();
        }
    }

    @Override protected void onDraw(Canvas canvas) {
        int w = getWidth(), h = getHeight();
        if (w <= 0 || h <= 0) return;

        long now = SystemClock.uptimeMillis();
        float dt = lastFrameMs == 0L ? 0.016f : Math.min(0.08f, (now - lastFrameMs) / 1000f);
        lastFrameMs = now;
        phase += dt;

        float k = 1f - (float) Math.exp(-dt * 4.5f);
        smoothLevel += (targetLevel - smoothLevel) * k;
        currentColor = blendColor(currentColor, targetColor, k);

        float cx = w * 0.5f;
        float cy = h * 0.5f;
        float outerR = Math.min(w, h) * 0.5f;
        float glassR = Math.max(dp(24), outerR - insetPx);
        float bezelOuterR = glassR + dp(9);

        float breathPeriod = "sleeping".equals(mood) ? 6.4f
            : "speaking".equals(mood) ? 2.2f
            : "listening".equals(mood) ? 2.6f
            : 4.0f;
        float breath = 0.5f - 0.5f * (float) Math.cos((phase / breathPeriod) * Math.PI * 2.0);

        float glowAlpha = "sleeping".equals(mood) ? 0.06f
            : "idle".equals(mood) ? 0.11f + 0.05f * breath
            : 0.19f + 0.12f * breath + 0.12f * smoothLevel;
        float glowRadius = Math.min(outerR, bezelOuterR + dp(24) + dp(8) * breath + dp(10) * smoothLevel);
        int centerGlow = withAlpha(currentColor, glowAlpha);
        int midGlow = withAlpha(currentColor, glowAlpha * 0.35f);
        glowPaint.setShader(new RadialGradient(cx, cy, Math.max(1f, glowRadius),
            new int[]{centerGlow, midGlow, Color.TRANSPARENT},
            new float[]{Math.min(0.72f, glassR / glowRadius), 0.85f, 1f},
            Shader.TileMode.CLAMP));
        canvas.drawCircle(cx, cy, glowRadius, glowPaint);

        // Satin anodized hardware bezel ring
        bezelFill.setColor(0xff0b0f0d);
        canvas.drawCircle(cx, cy, bezelOuterR, bezelFill);
        canvas.drawCircle(cx, cy, bezelOuterR, bezelRing);
        canvas.drawCircle(cx, cy, glassR + dp(1.5f), rimHighlight);

        // Dynamic living ring accent on active states
        if ("listening".equals(mood) || "thinking".equals(mood) || "speaking".equals(mood) || "connecting".equals(mood)) {
            float ringR = bezelOuterR + dp(0.5f);
            arcBounds.set(cx - ringR, cy - ringR, cx + ringR, cy + ringR);
            if ("thinking".equals(mood) || "connecting".equals(mood)) {
                int bright = withAlpha(currentColor, 0.88f);
                int tail = withAlpha(currentColor, 0.0f);
                SweepGradient sweep = new SweepGradient(cx, cy,
                    new int[]{tail, tail, withAlpha(currentColor, 0.32f), bright, tail},
                    new float[]{0f, 0.48f, 0.72f, 0.94f, 1f});
                stateArc.setShader(sweep);
                canvas.save();
                canvas.rotate((phase * ("thinking".equals(mood) ? 115f : 72f)) % 360f, cx, cy);
                canvas.drawCircle(cx, cy, ringR, stateArc);
                canvas.restore();
                stateArc.setShader(null);
            } else {
                float pulse = "speaking".equals(mood)
                    ? 0.45f + 0.55f * (0.5f + 0.5f * (float) Math.sin(phase * 7.2f))
                    : 0.35f + 0.45f * breath + 0.25f * smoothLevel;
                stateArc.setShader(null);
                stateArc.setColor(withAlpha(currentColor, 0.22f + 0.58f * pulse));
                stateArc.setStrokeWidth(dp(1.8f + 0.9f * pulse));
                canvas.drawCircle(cx, cy, ringR, stateArc);
            }
        }

        if (animating && isAttachedToWindow()) {
            postInvalidateOnAnimation();
        }
    }

    private static int withAlpha(int color, float alpha) {
        int a = Math.max(0, Math.min(255, Math.round(alpha * 255f)));
        return (color & 0x00ffffff) | (a << 24);
    }

    private static int blendColor(int from, int to, float t) {
        int r = (int) (Color.red(from) + (Color.red(to) - Color.red(from)) * t);
        int g = (int) (Color.green(from) + (Color.green(to) - Color.green(from)) * t);
        int b = (int) (Color.blue(from) + (Color.blue(to) - Color.blue(from)) * t);
        return Color.rgb(r, g, b);
    }
}
