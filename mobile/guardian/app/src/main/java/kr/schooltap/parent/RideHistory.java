package kr.schooltap.parent;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONException;

import java.util.ArrayList;
import java.util.List;

/** The latest 20 real, authenticated alerts received by this installation in the last 24 hours. */
final class RideHistory {
    static final class Entry {
        final String eventId;
        final String kind;
        final long received;
        final String language;
        final String childName;

        Entry(String eventId, String kind, long received, String language, String childName) {
            this.eventId = eventId;
            this.kind = kind;
            this.received = received;
            this.language = language;
            this.childName = childName;
        }

        String title(Context context) {
            String label = RideAlerts.localized(context, language).getString(RideAlerts.copy(kind)[0]);
            return childName.isEmpty() ? label : childName + " · " + label;
        }
    }

    private RideHistory() {}

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("schooltap_received_rides_v1", Context.MODE_PRIVATE);
    }

    static List<Entry> recent(Context context) {
        String binding = GuardianLink.bindingId(context);
        List<Entry> result = new ArrayList<>();
        if (binding.isEmpty()) return result;
        long cutoff = System.currentTimeMillis() - 24L * 60 * 60 * 1000;
        try {
            JSONArray rows = new JSONArray(prefs(context).getString(binding, "[]"));
            for (int i = 0; i < rows.length() && result.size() < 20; i++) {
                JSONArray row = rows.optJSONArray(i);
                if (row == null || row.length() < 3) continue;
                String kind = row.optString(1);
                long received = row.optLong(2);
                if (received >= cutoff && RideAlerts.copy(kind) != null && !RideAlerts.SAMPLE.equals(kind))
                    result.add(new Entry(row.getString(0), kind, received, row.optString(3, RideAlerts.appLanguage(context)),
                            row.optString(4, "")));
            }
        } catch (JSONException invalid) {
            // Ignore incomplete entries left by an interrupted or older local build.
        }
        return result;
    }

    static synchronized void record(Context context, String binding, String eventId, String kind, long now, String language, String childName) {
        if (!binding.equals(GuardianLink.bindingId(context))) return;
        List<Entry> existing = recent(context);
        for (Entry entry : existing) if (entry.eventId.equals(eventId)) return;
        JSONArray rows = new JSONArray().put(new JSONArray().put(eventId).put(kind).put(now).put(language).put(childName));
        for (Entry entry : existing) {
            if (rows.length() >= 20) break;
            rows.put(new JSONArray().put(entry.eventId).put(entry.kind).put(entry.received).put(entry.language).put(entry.childName));
        }
        prefs(context).edit().clear().putString(binding, rows.toString()).apply();
    }

    static synchronized void clear(Context context) {
        prefs(context).edit().clear().apply();
        context.getSystemService(android.app.NotificationManager.class).cancelAll();
    }
}
