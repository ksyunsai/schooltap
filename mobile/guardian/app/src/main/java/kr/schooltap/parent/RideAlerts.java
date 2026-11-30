package kr.schooltap.parent;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;

import java.util.Locale;
import java.util.Map;

final class RideAlerts {
    static final String CHANNEL = "schooltap_rides";
    static final String SAMPLE = "TEST";

    private RideAlerts() {}

    static void createChannel(Context context) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL,
                context.getString(R.string.channel_ride), NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription(context.getString(R.string.channel_description));
        channel.enableVibration(true);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        manager(context).createNotificationChannel(channel);
    }

    static boolean enabled(Context context) {
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) return false;
        NotificationManager manager = manager(context);
        if (!manager.areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT < 26) return true;
        NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
        return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    static String appLanguage(Context context) {
        return "ko".equals(context.getResources().getConfiguration().getLocales().get(0).getLanguage()) ? "ko" : "en";
    }

    static Context localized(Context context, String language) {
        Configuration copy = new Configuration(context.getResources().getConfiguration());
        copy.setLocale("ko".equals(language) ? Locale.KOREAN : Locale.ENGLISH);
        return context.createConfigurationContext(copy);
    }

    static int[] copy(String kind) {
        if (kind == null) return null;
        switch (kind) {
            case "BOARD": return new int[]{R.string.event_board_title, R.string.event_board_body};
            case "ALIGHT": return new int[]{R.string.event_alight_title, R.string.event_alight_body};
            case "APPROACHING_10M": return new int[]{R.string.event_approach_title, R.string.event_approach_body};
            case "NO_ALIGHT_1H": return new int[]{R.string.event_check_title, R.string.event_check_body};
            case SAMPLE: return new int[]{R.string.test_title, R.string.test_body};
            default: return null;
        }
    }

    static boolean sample(Context context) {
        return post(context, SAMPLE, "sample", appLanguage(context), "", null);
    }

    static synchronized void receive(Context context, Map<String, String> data) {
        String binding = data.get("binding_id");
        String kind = data.get("event");
        String eventId = data.get("event_id");
        String language = data.get("lang");
        if (!GuardianLink.configured() || !"1".equals(data.get("v"))
                || binding == null || binding.isEmpty() || !binding.equals(GuardianLink.bindingId(context))
                || eventId == null || !eventId.matches("[0-9a-f]{64}") || SAMPLE.equals(kind) || copy(kind) == null
                || !("ko".equals(language) || "en".equals(language))) return;
        // An FCM retry can arrive after the previous notification was dismissed or the process restarted.
        // Store only opaque identifiers, and prune them at the end of the 24-hour replay window.
        SharedPreferences receipts = context.getSharedPreferences("ride_receipts", Context.MODE_PRIVATE);
        String receipt = binding + ":" + eventId;
        long now = System.currentTimeMillis();
        long cutoff = now - 24L * 60 * 60 * 1000;
        if (receipts.getLong(receipt, 0) >= cutoff) return;
        RideHistory.record(context, binding, eventId, kind, now, language);
        if (post(context, kind, eventId, language, binding, data.get("child_ref"))) {
            SharedPreferences.Editor update = receipts.edit();
            for (Map.Entry<String, ?> saved : receipts.getAll().entrySet()) {
                if (saved.getValue() instanceof Long && (Long) saved.getValue() < cutoff) update.remove(saved.getKey());
            }
            update.putLong(receipt, now).commit();
        }
    }

    private static boolean post(Context context, String kind, String eventId, String language, String binding, String childRef) {
        createChannel(context);
        if (!enabled(context)) return false;
        Context strings = localized(context, language);
        int[] content = copy(kind);
        Intent detail = new Intent(context, AlertActivity.class)
                .setData(new Uri.Builder().scheme("schooltap-internal").authority("alert")
                        .appendPath(binding).appendPath(eventId).build())
                .putExtra("event", kind).putExtra("lang", language).putExtra("binding", binding);
        if ("APPROACHING_10M".equals(kind)) {
            detail.setClass(context,MainActivity.class).setAction("kr.schooltap.parent.OPEN_BUS")
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            if (childRef != null && childRef.matches("[0-9a-f]{64}")) detail.putExtra("child_ref", childRef);
        }
        PendingIntent open = PendingIntent.getActivity(context, 0, detail,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification publicView = builder(context).setContentTitle(context.getString(R.string.app_name))
                .setContentText(strings.getString(R.string.public_notification)).build();
        Notification notice = builder(context)
                .setContentTitle(strings.getString(content[0]))
                .setContentText(strings.getString(content[1]))
                .setStyle(new Notification.BigTextStyle().bigText(strings.getString(content[1])))
                .setContentIntent(open).setOnlyAlertOnce(!SAMPLE.equals(kind)).setAutoCancel(true)
                .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(publicView).build();
        try {
            manager(context).notify(eventId, 1, notice);
            return true;
        } catch (SecurityException denied) {
            return false;
        }
    }

    @SuppressWarnings("deprecation")
    private static Notification.Builder builder(Context context) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(context, CHANNEL) : new Notification.Builder(context);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH).setDefaults(Notification.DEFAULT_ALL);
        return b.setSmallIcon(R.drawable.ic_ride).setColor(0xffb16900).setCategory(Notification.CATEGORY_STATUS);
    }

    private static NotificationManager manager(Context context) { return context.getSystemService(NotificationManager.class); }
}
