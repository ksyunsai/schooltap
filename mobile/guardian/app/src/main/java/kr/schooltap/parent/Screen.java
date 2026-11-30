package kr.schooltap.parent;

import android.app.Activity;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

class Screen extends Activity {
    static final int INK = 0xff202a36;
    static final int MUTED = 0xff475467;
    private static final int PAPER = 0xfffffcf3;
    LinearLayout column;

    final void screen(int title) {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(PAPER);
        column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        boolean home = title == R.string.home_title;
        column.setGravity(home ? Gravity.TOP : Gravity.CENTER_VERTICAL);
        // Handle Android 15+ edge-to-edge and the keyboard on small screens.
        column.setOnApplyWindowInsetsListener((v, insets) -> {
            v.setPadding(dp(24) + insets.getSystemWindowInsetLeft(), dp(28) + insets.getSystemWindowInsetTop(),
                    dp(24) + insets.getSystemWindowInsetRight(), dp(28) + insets.getSystemWindowInsetBottom());
            return insets;
        });
        scroll.addView(column);
        setContentView(scroll);
        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.schooltap_launcher);
        logo.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        LinearLayout brand = new LinearLayout(this);
        brand.setGravity(Gravity.CENTER_VERTICAL);
        column.addView(brand, row(0));
        int logoSize = dp(home ? 36 : 64);
        brand.addView(logo, new LinearLayout.LayoutParams(logoSize, logoSize));
        TextView name = new TextView(this);
        name.setText(R.string.app_name);
        name.setTextColor(INK);
        name.setTextSize(17);
        name.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        name.setPadding(dp(10), 0, 0, 0);
        brand.addView(name);
        TextView heading = addText(title, 31, true, 4);
        heading.setId(R.id.notice_title);
        if (android.os.Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
    }

    final TextView addText(int label, int size, boolean bold, int margin) {
        TextView text = new TextView(this);
        text.setText(label);
        text.setTextSize(size);
        text.setTextColor(bold ? INK : MUTED);
        if (bold) text.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        text.setLineSpacing(dp(2), 1);
        column.addView(text, row(margin));
        return text;
    }

    final Button button(int label, boolean primary, int margin, View.OnClickListener action) {
        Button button = new Button(this);
        button.setAllCaps(false);
        button.setText(label);
        button.setTextColor(INK);
        button.setTextSize(16);
        button.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        button.setPadding(dp(12), dp(10), dp(12), dp(10));
        button.setMinHeight(dp(49));
        button.setBackground(box(primary ? 0xffffbe35 : 0xfffff1cc));
        button.setOnClickListener(action);
        column.addView(button, row(margin));
        return button;
    }

    final LinearLayout.LayoutParams row(int margin) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, -2);
        p.topMargin = dp(margin);
        return p;
    }

    final GradientDrawable box(int color) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(14));
        return shape;
    }

    final int dp(int n) { return Math.round(getResources().getDisplayMetrics().density * n); }
}
