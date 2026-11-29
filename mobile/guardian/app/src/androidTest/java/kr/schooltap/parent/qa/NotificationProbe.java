package kr.schooltap.parent.qa;

import android.app.Activity;
import android.app.ActivityOptions;
import android.app.Instrumentation;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.os.Build;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;

/** Exercises the same contentIntent that SystemUI sends when the notification is tapped. */
public final class NotificationProbe extends Instrumentation {
    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        start();
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        try {
            Context target = getTargetContext();
            String owner = target.getPackageName();
            Activity main = startActivitySync(new Intent().setClassName(owner, owner + ".MainActivity")
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            NotificationManager manager = target.getSystemService(NotificationManager.class);
            manager.cancel("sample", 1);
            waitForIdleSync();
            runOnMainSync(() -> {
                int id = target.getResources().getIdentifier("test_notification", "id", owner);
                View button = main.findViewById(id);
                if (button == null || !button.performClick()) throw new AssertionError("Test action missing");
            });
            PendingIntent open = null;
            long deadline = SystemClock.elapsedRealtime() + 6000;
            while (open == null && SystemClock.elapsedRealtime() < deadline) {
                for (StatusBarNotification record : manager.getActiveNotifications()) {
                    if (owner.equals(record.getPackageName()) && "sample".equals(record.getTag())
                            && "schooltap_rides".equals(record.getNotification().getChannelId())) {
                        open = record.getNotification().contentIntent;
                        break;
                    }
                }
                if (open == null) SystemClock.sleep(100);
            }
            if (open == null || !owner.equals(open.getCreatorPackage())) {
                throw new AssertionError("Missing app-owned alert contentIntent");
            }
            verifyLinkedHome(target, owner, main);
            ActivityMonitor detailMonitor = addMonitor(owner + ".AlertActivity", null, false);
            ActivityOptions options = ActivityOptions.makeBasic();
            if (Build.VERSION.SDK_INT >= 34) {
                options.setPendingIntentBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOWED);
            }
            open.send(target, 0, null, null, null, null, options.toBundle());
            Activity detail = waitForMonitorWithTimeout(detailMonitor, 6000);
            if (detail == null) throw new AssertionError("Native alert detail did not launch");
            report.putString("result", "SCHOOLTAP_QA_OK");
            finish(Activity.RESULT_OK, report);
        } catch (Throwable failure) {
            report.putString("error", failure.toString());
            finish(Activity.RESULT_CANCELED, report);
        }
    }
    /** This fixture is installed only on the disposable emulator; no server enrollment or FCM call. */
    private void verifyLinkedHome(Context target, String owner, Activity main) throws Exception {
        SharedPreferences prefs = target.getSharedPreferences("schooltap_guardian_device_v1", Context.MODE_PRIVATE);
        SharedPreferences history = target.getSharedPreferences("schooltap_received_rides_v1", Context.MODE_PRIVATE);
        String binding = "emulator-link";
        long received = System.currentTimeMillis();
        try {
            runOnMainSync(() -> prefs.edit().putString("binding", binding).commit());
            waitForIdleSync();
            runOnMainSync(() -> {
                requireLabel(main, target.getString(resource(target, owner, "home_title")), false);
                requireLabel(main, target.getString(resource(target, owner, "recent_empty")), false);
            });
            String rows = new org.json.JSONArray().put(new org.json.JSONArray()
                    .put("emulator-event").put("BOARD").put(received).put("en")).toString();
            runOnMainSync(() -> history.edit().putString(binding, rows).commit());
            waitForIdleSync();
            ActivityMonitor opened = addMonitor(owner + ".AlertActivity", null, false);
            runOnMainSync(() -> {
                TextView row = requireLabel(main, "Boarding confirmed", true);
                if (!row.performClick()) throw new AssertionError("Recent ride cannot be opened");
            });
            Activity detail = waitForMonitorWithTimeout(opened, 6000);
            if (detail == null || !"BOARD".equals(detail.getIntent().getStringExtra("event"))
                    || !binding.equals(detail.getIntent().getStringExtra("binding")))
                throw new AssertionError("Recent ride did not reopen its scoped details");
            runOnMainSync(detail::finish);
        } finally {
            prefs.edit().remove("binding").commit();
            history.edit().remove(binding).commit();
        }
    }

    private static int resource(Context ctx, String owner, String name) {
        return ctx.getResources().getIdentifier(name, "string", owner);
    }

    private static TextView requireLabel(Activity activity, String label, boolean prefix) {
        TextView found = findLabel(activity.getWindow().getDecorView(), label, prefix);
        if (found == null) throw new AssertionError("Missing guardian home label: " + label);
        return found;
    }

    private static TextView findLabel(View view, String label, boolean prefix) {
        if (view instanceof TextView) {
            String text = ((TextView) view).getText().toString();
            if (prefix ? text.startsWith(label) : text.equals(label)) return (TextView) view;
        }
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int i = 0; i < group.getChildCount(); i++) {
                TextView found = findLabel(group.getChildAt(i), label, prefix);
                if (found != null) return found;
            }
        }
        return null;
    }
}
