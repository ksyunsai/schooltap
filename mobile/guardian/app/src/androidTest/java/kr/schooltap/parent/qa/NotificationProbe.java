package kr.schooltap.parent.qa;

import android.app.Activity;
import android.app.ActivityOptions;
import android.app.Instrumentation;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Build;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import android.view.View;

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
}
