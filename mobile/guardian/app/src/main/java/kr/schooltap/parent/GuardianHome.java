package kr.schooltap.parent;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.Date;

final class GuardianHome {
    private static final int GREEN = 0xff185348;
    private final Screen app;

    GuardianHome(Screen app) { this.app = app; }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences("schooltap_guardian_home_v1", Context.MODE_PRIVATE);
    }

    static boolean valid(JSONObject data) {
        if (data == null || !data.optBoolean("ok")) return false;
        JSONArray children = data.optJSONArray("children");
        if (children == null) return false;
        for (int i = 0; i < children.length(); i++) {
            JSONObject child = children.optJSONObject(i);
            if (child == null || child.optString("id", "").isEmpty() || child.optString("name", "").isEmpty()
                    || child.optJSONArray("rides") == null) return false;
        }
        return true;
    }

    static void cache(Context ctx, String binding, JSONObject data) {
        if (!binding.isEmpty() && binding.equals(GuardianLink.bindingId(ctx)) && valid(data)) {
            try {
                JSONObject offline = new JSONObject(data.toString());
                JSONArray children = offline.getJSONArray("children");
                for (int i = 0; i < children.length(); i++) {
                    JSONObject gps = children.getJSONObject(i).optJSONObject("gps");
                    if (gps != null) {
                        gps.remove("bus");
                        gps.remove("distance_m");
                    }
                }
                prefs(ctx).edit().clear().putString("binding", binding).putString("profile", offline.toString())
                        .putLong("received", System.currentTimeMillis()).apply();
            } catch (JSONException invalid) { /* Retain the last usable snapshot. */ }
        }
    }

    static JSONObject cached(Context ctx, String binding) {
        SharedPreferences saved = prefs(ctx);
        if (binding.isEmpty() || !binding.equals(saved.getString("binding", ""))) return null;
        try {
            JSONObject value = new JSONObject(saved.getString("profile", ""));
            return valid(value) ? value : null;
        } catch (JSONException unreadable) { return null; }
    }

    /** The push reference is scoped to this installation, even for guardians of the same child. */
    static JSONObject childForReference(JSONArray children, String binding, String reference) {
        if (children == null || binding.isEmpty() || reference == null || !reference.matches("[0-9a-f]{64}")) return null;
        try {
            java.security.MessageDigest digest = java.security.MessageDigest.getInstance("SHA-256");
            String prefix = binding.toLowerCase(java.util.Locale.ROOT) + ":";
            for (int i = 0; i < children.length(); i++) {
                JSONObject child = children.optJSONObject(i);
                if (child == null || child.optString("id").isEmpty()) continue;
                byte[] bytes = digest.digest((prefix + child.optString("id")).getBytes(java.nio.charset.StandardCharsets.UTF_8));
                StringBuilder hex = new StringBuilder(64);
                for (byte b : bytes) {
                    hex.append(Character.forDigit((b & 255) >>> 4, 16)).append(Character.forDigit(b & 15, 16));
                }
                if (reference.contentEquals(hex)) return child;
            }
        } catch (java.security.NoSuchAlgorithmException unavailable) { throw new IllegalStateException(unavailable); }
        return null;
    }

    static long received(Context ctx) { return prefs(ctx).getLong("received", 0); }
    static void clear(Context ctx) {
        prefs(ctx).edit().clear().apply();
        GuardianTasks.clear(ctx);
    }

    private TextView text(LinearLayout container, String value, int size, int color, boolean bold, int margin) {
        TextView label = new TextView(app);
        label.setText(value);
        label.setTextSize(size);
        label.setTextColor(color);
        if (bold) label.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        container.addView(label, app.row(margin));
        return label;
    }

    private LinearLayout card(int color) {
        LinearLayout card = new LinearLayout(app);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(app.box(color));
        int pad = app.dp(15);
        card.setPadding(pad, pad, pad, pad);
        app.column.addView(card, app.row(10));
        return card;
    }

    private String value(JSONObject row, String key) {
        return row.isNull(key) ? "" : row.optString(key, "");
    }

    String when(long ms) {
        Date instant = new Date(ms);
        return android.text.format.DateFormat.getDateFormat(app).format(instant) + " " +
                android.text.format.DateFormat.getTimeFormat(app).format(instant);
    }

    void profile(JSONObject child) {
        String name = child.optString("name");
        LinearLayout profile = card(0xffffedbe);
        text(profile, value(child, "school_name"), 15, Screen.MUTED, false, 0);
        text(profile, name, 28, Screen.INK, true, 2);
        String vehicle = value(child, "vehicle_name");
        if (vehicle.isEmpty()) vehicle = value(child, "vehicle_id");
        String stop = value(child, "stop");
        if (!vehicle.isEmpty()) text(profile, app.getString(R.string.home_vehicle, vehicle), 15, Screen.INK, false, 8);
        if (!stop.isEmpty()) text(profile, app.getString(R.string.home_stop, stop), 15, Screen.INK, false, 4);
        String status = child.optString("status");
        int label = "ON_BOARD".equals(status) ? R.string.home_on_board :
                "ALIGHTED".equals(status) ? R.string.home_alighted : R.string.home_no_rides;
        text(profile, app.getString(label), 17, GREEN, true, 10);

        int count = Math.max(0, child.optInt("stamps", 0));
        LinearLayout stamps = card(0xffecf6ef);
        text(stamps, app.getString(R.string.home_stamps_count, count), 19, GREEN, true, 0);
        int sheet = count == 0 ? 1 : 1 + (count - 1) / 20;
        int filled = count == 0 ? 0 : 1 + (count - 1) % 20;
        text(stamps, app.getString(R.string.home_stamp_sheet, sheet, filled), 14, Screen.MUTED, false, 3);
        stampRow(stamps, filled, 0);
        stampRow(stamps, filled, 10);

        app.addText(R.string.home_ride_history, 21, true, 22);
        JSONArray rides = child.optJSONArray("rides");
        if (rides == null || rides.length() == 0) {
            app.addText(R.string.home_empty_history, 16, false, 7);
            return;
        }
        LinearLayout list = card(Color.WHITE);
        for (int i = 0; i < rides.length(); i++) {
            JSONObject ride = rides.optJSONObject(i);
            if (ride == null || ride.optLong("tagged_at_ms") <= 0) continue;
            String event = ride.optString("event_type");
            if (!"BOARD".equals(event) && !"ALIGHT".equals(event)) continue;
            int eventLabel = "BOARD".equals(event) ? R.string.home_board : R.string.home_alight;
            text(list, app.getString(eventLabel) + "  ·  " + when(ride.optLong("tagged_at_ms")), 16, Screen.INK, true, i == 0 ? 0 : 13);
            String bus = value(ride,"vehicle_name");
            if (bus.isEmpty()) bus = value(ride,"vehicle_id");
            String place = value(ride,"stop");
            String detail = bus.isEmpty() || place.isEmpty() ? bus + place : bus + " · " + place;
            if (!detail.isEmpty()) text(list, detail, 14, Screen.MUTED, false, 2);
        }
    }

    private void stampRow(LinearLayout card, int filled, int first) {
        LinearLayout row = new LinearLayout(app);
        row.setGravity(Gravity.START);
        row.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        card.addView(row, app.row(first == 0 ? 8 : 4));
        for (int i = 0; i < 10; i++) {
            boolean earned = first + i < filled;
            TextView slot = new TextView(app);
            slot.setGravity(Gravity.CENTER);
            slot.setTextSize(14);
            slot.setTextColor(Color.WHITE);
            if (earned) slot.setText("★");
            GradientDrawable circle = new GradientDrawable();
            circle.setShape(GradientDrawable.OVAL);
            circle.setColor(earned ? GREEN : Color.WHITE);
            circle.setStroke(app.dp(1), earned ? GREEN : 0xffacc9bb);
            slot.setBackground(circle);
            LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(0, app.dp(22), 1);
            size.setMarginEnd(app.dp(3));
            row.addView(slot, size);
        }
    }
}
