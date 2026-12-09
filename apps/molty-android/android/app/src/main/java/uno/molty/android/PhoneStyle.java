package uno.molty.android;

import android.app.Activity;
import android.app.Dialog;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.text.InputType;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

/**
 * Molty Black Glass design tokens and custom native components.
 * Zero stock Android widgets: all pills, sheets, inputs, selectors, and banners are crafted here.
 */
final class PhoneStyle {
    // Authentic Molty palette (synced with apps/website/src/styles/tokens.css)
    static final int BG = 0xff000000;
    static final int GLASS = 0xff0a0e0c;
    static final int ELEVATED = 0xff111714;
    static final int WELL = 0xff060807;
    static final int USER_BUBBLE = 0xff121916;
    static final int LINE = 0xff1a221e;
    static final int LINE_STRONG = 0xff27342e;
    static final int HAIRLINE = 0xff141b18;

    static final int TEXT = 0xffebf2ee;
    static final int TEXT_SOFT = 0xffd2ddd7;
    static final int MUTED = 0xff85948c;
    static final int FAINT = 0xff526058;

    static final int MINT = 0xff3ccf96;
    static final int MINT_SOFT = 0xff9fe8c4;
    static final int MINT_INK = 0xff001a0e;
    static final int MINT_TINT = 0xff0c2219;
    static final int MINT_BORDER = 0xff1c4433;

    static final int SKY = 0xff9fc0ff;
    static final int SKY_TINT = 0xff0e1a2c;
    static final int SKY_BORDER = 0xff213654;

    static final int LAVENDER = 0xffc4b5fd;
    static final int LAVENDER_TINT = 0xff1a142c;
    static final int LAVENDER_BORDER = 0xff352857;

    static final int CORAL = 0xffffb3c7;
    static final int WARN = 0xffffcf7a;
    static final int WARN_TINT = 0xff241c0d;
    static final int WARN_BORDER = 0xff473719;

    static final int DANGER = 0xffff8a7a;
    static final int DANGER_TINT = 0xff231210;
    static final int DANGER_BORDER = 0xff46231f;

    static final Typeface SANS_LIGHT = Typeface.create("sans-serif-light", Typeface.NORMAL);
    static final Typeface SANS = Typeface.create("sans-serif", Typeface.NORMAL);
    static final Typeface SANS_MEDIUM = Typeface.create("sans-serif-medium", Typeface.NORMAL);
    static final Typeface MONO = Typeface.MONOSPACE;

    static int dp(Context context, float value) {
        return Math.round(context.getResources().getDisplayMetrics().density * value);
    }

    static GradientDrawable box(Context context, int fill, int stroke, float radiusDp) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        shape.setCornerRadius(dp(context, radiusDp));
        if (stroke != 0) shape.setStroke(Math.max(1, dp(context, 1)), stroke);
        return shape;
    }

    static GradientDrawable roundedBox(Context context, int fill, int stroke,
                                       float tl, float tr, float br, float bl) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        float d = context.getResources().getDisplayMetrics().density;
        shape.setCornerRadii(new float[]{
            tl * d, tl * d, tr * d, tr * d, br * d, br * d, bl * d, bl * d
        });
        if (stroke != 0) shape.setStroke(Math.max(1, dp(context, 1)), stroke);
        return shape;
    }

    static GradientDrawable circle(Context context, int fill, int stroke) {
        GradientDrawable shape = new GradientDrawable();
        shape.setShape(GradientDrawable.OVAL);
        shape.setColor(fill);
        if (stroke != 0) shape.setStroke(Math.max(1, dp(context, 1)), stroke);
        return shape;
    }

    static RippleDrawable ripple(Context context, int rippleColor, GradientDrawable content) {
        return new RippleDrawable(ColorStateList.valueOf(rippleColor), content, null);
    }

    static TextView label(Context context, String value, float sp, int color, Typeface font) {
        TextView view = new TextView(context);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(color);
        view.setTypeface(font);
        return view;
    }

    static TextView mono(Context context, String value, float sp, int color) {
        TextView view = label(context, value, sp, color, MONO);
        view.setLetterSpacing(0.03f);
        return view;
    }

    static TextView sectionCaption(Context context, String title) {
        TextView view = mono(context, title.toUpperCase(), 11f, FAINT);
        view.setLetterSpacing(0.14f);
        return view;
    }

    static TextView primaryButton(Context context, String text, Runnable action) {
        return pillButton(context, text, MINT, 0, MINT_INK, 0x33000000, SANS_MEDIUM, 15f, 15, action);
    }

    static TextView secondaryButton(Context context, String text, Runnable action) {
        return pillButton(context, text, ELEVATED, LINE_STRONG, TEXT, 0x263ccf96, SANS_MEDIUM, 14.5f, 14, action);
    }

    static TextView quietButton(Context context, String text, int textColor, Runnable action) {
        return pillButton(context, text, Color.TRANSPARENT, 0, textColor, 0x20ffffff, SANS_MEDIUM, 14f, 11, action);
    }

    static TextView dangerButton(Context context, String text, Runnable action) {
        return pillButton(context, text, DANGER_TINT, DANGER_BORDER, DANGER, 0x33ff8a7a, SANS_MEDIUM, 14.5f, 14, action);
    }

    static TextView compactPill(Context context, String text, int fill, int stroke, int textColor, Runnable action) {
        TextView view = label(context, text, 13f, textColor, SANS_MEDIUM);
        view.setGravity(Gravity.CENTER);
        view.setBackground(ripple(context, 0x263ccf96, box(context, fill, stroke, 999)));
        int h = dp(context, 14), v = dp(context, 8);
        view.setPadding(h, v, h, v);
        view.setMinHeight(dp(context, 36));
        view.setClickable(true);
        view.setFocusable(true);
        if (action != null) view.setOnClickListener(x -> action.run());
        return view;
    }

    private static TextView pillButton(Context context, String text, int fill, int stroke, int textColor,
                                       int rippleColor, Typeface font, float sp, int padV, Runnable action) {
        TextView view = label(context, text, sp, textColor, font);
        view.setGravity(Gravity.CENTER);
        view.setSingleLine(true);
        view.setEllipsize(TextUtils.TruncateAt.END);
        view.setBackground(ripple(context, rippleColor, box(context, fill, stroke, 14)));
        int h = dp(context, 18), v = dp(context, padV);
        view.setPadding(h, v, h, v);
        view.setMinHeight(dp(context, 48));
        view.setClickable(true);
        view.setFocusable(true);
        view.setOnClickListener(x -> action.run());
        return view;
    }

    static FrameLayout iconButton(Context context, int drawableRes, String description, Runnable action) {
        FrameLayout frame = new FrameLayout(context);
        int size = dp(context, 42);
        frame.setLayoutParams(new LinearLayout.LayoutParams(size, size));
        frame.setBackground(ripple(context, 0x263ccf96, circle(context, GLASS, LINE)));
        frame.setContentDescription(description);
        frame.setClickable(true);
        frame.setFocusable(true);
        frame.setOnClickListener(v -> action.run());
        ImageView icon = new ImageView(context);
        icon.setImageResource(drawableRes);
        int iconSize = dp(context, 20);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(iconSize, iconSize, Gravity.CENTER);
        frame.addView(icon, lp);
        return frame;
    }

    static ImageView icon(Context context, int drawableRes, int sizeDp, int tintColor) {
        ImageView icon = new ImageView(context);
        icon.setImageResource(drawableRes);
        if (tintColor != 0) icon.setColorFilter(tintColor);
        icon.setLayoutParams(new LinearLayout.LayoutParams(dp(context, sizeDp), dp(context, sizeDp)));
        return icon;
    }

    static View hairline(Context context, int marginStartDp) {
        View line = new View(context);
        line.setBackgroundColor(HAIRLINE);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(context, 1)));
        lp.leftMargin = dp(context, marginStartDp);
        line.setLayoutParams(lp);
        return line;
    }

    static EditText inputField(Context context, String hint, String initial, boolean secret, boolean monoFont) {
        EditText field = new EditText(context);
        field.setSingleLine(true);
        field.setHint(hint);
        field.setHintTextColor(FAINT);
        field.setTextColor(TEXT);
        field.setTextSize(TypedValue.COMPLEX_UNIT_SP, monoFont ? 14f : 15f);
        field.setTypeface(monoFont ? MONO : SANS);
        if (secret) {
            field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        } else {
            field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        }
        field.setBackground(box(context, WELL, LINE, 12));
        int h = dp(context, 14), v = dp(context, 12);
        field.setPadding(h, v, h, v);
        field.setMinHeight(dp(context, 48));
        field.setText(initial);
        field.setOnFocusChangeListener((v1, focused) ->
            field.setBackground(box(context, WELL, focused ? MINT : LINE, 12)));
        return field;
    }

    static LinearLayout column(Context context, int padH, int padV) {
        LinearLayout view = new LinearLayout(context);
        view.setOrientation(LinearLayout.VERTICAL);
        view.setPadding(dp(context, padH), dp(context, padV), dp(context, padH), dp(context, padV));
        return view;
    }

    static LinearLayout cardGroup(Context context) {
        LinearLayout card = new LinearLayout(context);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(box(context, GLASS, LINE, 18));
        card.setClipToPadding(false);
        return card;
    }

    static void addRow(Context context, LinearLayout parent, View child, int topMarginDp) {
        // Keep a child's own size (a hairline is 1 dp tall); default to a full-width row.
        LinearLayout.LayoutParams lp = child.getLayoutParams() instanceof LinearLayout.LayoutParams
            ? (LinearLayout.LayoutParams) child.getLayoutParams()
            : new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(context, topMarginDp);
        parent.addView(child, lp);
    }

    /**
     * Custom horizontal segmented pill control (replaces Android stock Spinner).
     */
    static final class SegmentedControl {
        final LinearLayout view;
        private final String[] values;
        private final TextView[] buttons;
        private int selected = 0;

        SegmentedControl(Context context, String[] labels, String[] values, int initial, java.util.function.Consumer<String> onSelect) {
            this.values = values;
            this.buttons = new TextView[labels.length];
            this.selected = Math.max(0, Math.min(labels.length - 1, initial));
            view = new LinearLayout(context);
            view.setOrientation(LinearLayout.HORIZONTAL);
            view.setBackground(box(context, WELL, LINE, 12));
            int pad = dp(context, 3);
            view.setPadding(pad, pad, pad, pad);

            for (int i = 0; i < labels.length; i++) {
                final int index = i;
                TextView btn = label(context, labels[i], 13f, MUTED, SANS_MEDIUM);
                btn.setGravity(Gravity.CENTER);
                btn.setPadding(dp(context, 8), dp(context, 9), dp(context, 8), dp(context, 9));
                btn.setMinHeight(dp(context, 38));
                btn.setClickable(true);
                btn.setFocusable(true);
                btn.setOnClickListener(v -> {
                    select(context, index);
                    if (onSelect != null) onSelect.accept(values[index]);
                });
                buttons[i] = btn;
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
                view.addView(btn, lp);
            }
            apply(context);
        }

        void select(Context context, int index) {
            if (index < 0 || index >= values.length) return;
            selected = index;
            apply(context);
        }

        void selectValue(Context context, String value) {
            for (int i = 0; i < values.length; i++) {
                if (values[i].equalsIgnoreCase(value)) {
                    select(context, i);
                    return;
                }
            }
        }

        String value() { return values[selected]; }

        private void apply(Context context) {
            for (int i = 0; i < buttons.length; i++) {
                boolean on = i == selected;
                buttons[i].setTextColor(on ? MINT_SOFT : MUTED);
                buttons[i].setBackground(on ? box(context, MINT_TINT, MINT_BORDER, 9) : null);
            }
        }
    }

    /**
     * Custom dark-glass bottom sheet dialog (replaces stock Android AlertDialog).
     */
    static Dialog sheet(Activity activity, String title, String subtitle, View body) {
        Dialog dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

        LinearLayout container = column(activity, 20, 16);
        container.setBackground(roundedBox(activity, ELEVATED, LINE_STRONG, 24, 24, 0, 0));

        // Grab handle
        View handle = new View(activity);
        handle.setBackground(box(activity, LINE_STRONG, 0, 999));
        LinearLayout.LayoutParams handleLp = new LinearLayout.LayoutParams(dp(activity, 36), dp(activity, 4));
        handleLp.gravity = Gravity.CENTER_HORIZONTAL;
        handleLp.bottomMargin = dp(activity, 16);
        container.addView(handle, handleLp);

        if (title != null && !title.isEmpty()) {
            container.addView(label(activity, title, 18f, TEXT, SANS_MEDIUM));
        }
        if (subtitle != null && !subtitle.isEmpty()) {
            addRow(activity, container, label(activity, subtitle, 13.5f, MUTED, SANS), 4);
        }
        if (body != null) {
            addRow(activity, container, body, 16);
        }

        View spacer = new View(activity);
        LinearLayout.LayoutParams bottomLp = new LinearLayout.LayoutParams(1, dp(activity, 18));
        container.addView(spacer, bottomLp);

        dialog.setContentView(container);
        Window w = dialog.getWindow();
        if (w != null) {
            w.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            w.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            w.setGravity(Gravity.BOTTOM);
            w.setDimAmount(0.72f);
            w.setNavigationBarColor(ELEVATED);
        }
        return dialog;
    }

    /**
     * Floating glass status banner anchored inside a root FrameLayout (replaces stock Toast).
     */
    static final class Banner {
        final TextView view;
        private final Runnable hide;

        Banner(Context context, FrameLayout root) {
            view = label(context, "", 13.5f, TEXT, SANS_MEDIUM);
            view.setBackground(box(context, ELEVATED, LINE_STRONG, 999));
            int h = dp(context, 18), v = dp(context, 10);
            view.setPadding(h, v, h, v);
            view.setElevation(dp(context, 8));
            view.setAlpha(0f);
            view.setVisibility(View.GONE);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
            lp.bottomMargin = dp(context, 36);
            root.addView(view, lp);
            hide = () -> view.animate().alpha(0f).translationY(dp(context, 10)).setDuration(220)
                .withEndAction(() -> view.setVisibility(View.GONE)).start();
        }

        void show(String message, boolean isError) {
            if (message == null || message.isEmpty()) return;
            view.removeCallbacks(hide);
            view.setText(message);
            view.setTextColor(isError ? DANGER : MINT_SOFT);
            view.setBackground(box(view.getContext(), isError ? DANGER_TINT : ELEVATED,
                isError ? DANGER_BORDER : MINT_BORDER, 999));
            view.setVisibility(View.VISIBLE);
            view.setTranslationY(dp(view.getContext(), 10));
            view.animate().alpha(1f).translationY(0f).setDuration(200).start();
            view.postDelayed(hide, 2800);
        }
    }

    /**
     * True edge-to-edge black glass window framing.
     * Transparent status & nav bars with zero contrast scrims so the phone becomes one piece.
     */
    static void window(Activity activity) {
        Window w = activity.getWindow();
        WindowCompat.setDecorFitsSystemWindows(w, false);
        w.setStatusBarColor(Color.TRANSPARENT);
        w.setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 29) {
            w.setNavigationBarContrastEnforced(false);
            w.setStatusBarContrastEnforced(false);
        }
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(w, w.getDecorView());
        if (controller != null) {
            controller.setAppearanceLightStatusBars(false);
            controller.setAppearanceLightNavigationBars(false);
        }
    }

    /** A black fade under the status bar so scrolled content never collides with its icons. */
    static void statusScrim(FrameLayout root) {
        Context ctx = root.getContext();
        View scrim = new View(ctx);
        scrim.setBackground(new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
            new int[]{BG, BG, 0x00000000}));
        int res = ctx.getResources().getIdentifier("status_bar_height", "dimen", "android");
        int bar = res > 0 ? ctx.getResources().getDimensionPixelSize(res) : dp(ctx, 28);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, bar + dp(ctx, 14), Gravity.TOP);
        root.addView(scrim, lp);
        ViewCompat.setOnApplyWindowInsetsListener(scrim, (v, insets) -> {
            int top = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()).top;
            lp.height = top + dp(ctx, 14);
            v.setLayoutParams(lp);
            return insets;
        });
        ViewCompat.requestApplyInsets(scrim);
    }

    static void applySystemInsets(View target, int baseLeftDp, int baseTopDp, int baseRightDp, int baseBottomDp) {
        Context ctx = target.getContext();
        int l = dp(ctx, baseLeftDp), t = dp(ctx, baseTopDp), r = dp(ctx, baseRightDp), b = dp(ctx, baseBottomDp);
        ViewCompat.setOnApplyWindowInsetsListener(target, (v, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            int bottom = Math.max(bars.bottom, ime.bottom);
            v.setPadding(l + bars.left, t + bars.top, r + bars.right, b + bottom);
            return insets;
        });
        ViewCompat.requestApplyInsets(target);
    }
}
