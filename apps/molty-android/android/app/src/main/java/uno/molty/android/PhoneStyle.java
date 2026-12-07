package uno.molty.android;

import android.app.Activity;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

final class PhoneStyle {
    static final int INK = 0xff0d1110;
    static final int SURFACE = 0xff19211e;
    static final int LINE = 0xff34453d;
    static final int TEXT = 0xffedf5ef;
    static final int MUTED = 0xffadc0b5;
    static final int MINT = 0xffa4efc6;

    static int dp(Activity activity, int value) {
        return Math.round(activity.getResources().getDisplayMetrics().density * value);
    }

    static GradientDrawable surface(Activity activity, int color, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(activity, radius));
        shape.setStroke(dp(activity, 1), LINE);
        return shape;
    }

    static TextView text(Activity activity, String value, int size, int color, boolean bold) {
        TextView view = new TextView(activity);
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        if (bold) view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return view;
    }

    static Button button(Activity activity, String value, Runnable action) {
        Button view = new Button(activity);
        view.setAllCaps(false);
        view.setText(value);
        view.setTextColor(MINT);
        view.setTextSize(15);
        view.setBackgroundTintList(null);
        view.setStateListAnimator(null);
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(0x33a4efc6),
            surface(activity, SURFACE, 14), null));
        int sides = dp(activity, 14);
        view.setPadding(sides, dp(activity, 10), sides, dp(activity, 10));
        view.setMinHeight(dp(activity, 48));
        view.setOnClickListener(v -> action.run());
        return view;
    }

    static void row(Activity activity, LinearLayout parent, View child, int gap) {
        LinearLayout.LayoutParams placement = new LinearLayout.LayoutParams(-1, -2);
        placement.topMargin = dp(activity, gap);
        parent.addView(child, placement);
    }

    static LinearLayout column(Activity activity, int padding) {
        LinearLayout view = new LinearLayout(activity);
        view.setOrientation(LinearLayout.VERTICAL);
        int inset = dp(activity, padding);
        view.setPadding(inset, inset, inset, inset);
        return view;
    }

    static void window(Activity activity) {
        activity.getWindow().setStatusBarColor(INK);
        activity.getWindow().setNavigationBarColor(INK);
        activity.getWindow().getDecorView().setSystemUiVisibility(0);
    }
}
