package kr.schooltap.parent.qa;

import android.app.Activity;
import android.app.ActivityOptions;
import android.app.Instrumentation;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.os.Build;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** Exercises the same contentIntent that SystemUI sends when the notification is tapped. */
public final class NotificationProbe extends Instrumentation {
    private String pairingPhase;
    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        pairingPhase = args == null ? null : args.getString("pairingPhase");
        start();
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        try {
            Context target = getTargetContext();
            String owner = target.getPackageName();
            if (pairingPhase != null) {
                verifyDeviceRestart(target, owner);
                report.putString("result", "SCHOOLTAP_PAIRING_OK");
                finish(Activity.RESULT_OK, report);
                return;
            }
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
            report.putString("error", android.util.Log.getStackTraceString(failure));
            finish(Activity.RESULT_CANCELED, report);
        }
    }
    /** The host force-stops the app between phases. The same Android Keystore key must work after relaunch. */
    private void verifyDeviceRestart(Context target, String owner) throws Exception {
        SharedPreferences prefs = target.getSharedPreferences("schooltap_guardian_device_v1", Context.MODE_PRIVATE);
        String binding = "40000000-0000-4000-8000-000000000008";
        Class<?> link = Class.forName(owner + ".GuardianLink", true, target.getClassLoader());
        java.lang.reflect.Method secret = link.getDeclaredMethod("deviceSecret", SharedPreferences.class, boolean.class);
        secret.setAccessible(true);
        boolean seed = "back".equals(pairingPhase);
        String proof = (String) secret.invoke(null, prefs, seed);
        if (proof == null) throw new AssertionError("Device credential missing after launch");
        String digest = android.util.Base64.encodeToString(java.security.MessageDigest.getInstance("SHA-256")
                .digest(proof.getBytes(java.nio.charset.StandardCharsets.UTF_8)), android.util.Base64.NO_WRAP);
        if (seed) {
            if (!prefs.edit().putString("binding", binding).putString("qa_digest", digest).commit())
                throw new AssertionError("Could not save fixture");
        } else if (!binding.equals(prefs.getString("binding", "")) || !digest.equals(prefs.getString("qa_digest", ""))) {
            throw new AssertionError("Pairing changed across process death");
        }
        Activity main = startActivitySync(new Intent().setClassName(owner, owner + ".MainActivity")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
        awaitWeb(main, "Boolean(document.querySelector('#home[data-phase]'))", "paired home at relaunch");
        if (seed) {
            runOnMainSync(main::onBackPressed);
            waitForIdleSync();
        } else {
            runOnMainSync(main::finish);
            prefs.edit().clear().commit();
        }
    }

    /** This fixture is installed only on the disposable emulator; no server enrollment or FCM call. */
    private void verifyLinkedHome(Context target, String owner, Activity main) throws Exception {
        SharedPreferences prefs = target.getSharedPreferences("schooltap_guardian_device_v1", Context.MODE_PRIVATE);
        SharedPreferences history = target.getSharedPreferences("schooltap_received_rides_v1", Context.MODE_PRIVATE);
        String binding = "4b27fb62-27a8-41de-b986-a00000000001";
        long received = System.currentTimeMillis();
        try {
            runOnMainSync(() -> prefs.edit().putString("binding", binding).commit());
            awaitWeb(main, "location.href === 'https://appassets.androidplatform.net/guardian-home/index.html'"
                    + " && Boolean(document.querySelector('#home[data-phase]'))", "bundled guardian home after pairing");
            runOnMainSync(() -> {
                if (main.findViewById(target.getResources().getIdentifier("test_notification", "id", owner)) != null)
                    throw new AssertionError("Connection settings still shown after pairing");
            });
            String rows = new org.json.JSONArray().put(new org.json.JSONArray()
                    .put("emulator-event").put("BOARD").put(received).put("en")).toString();
            runOnMainSync(() -> history.edit().putString(binding, rows).commit());
            waitForIdleSync();
            ActivityMonitor opened = addMonitor(owner + ".AlertActivity", null, false);
            clickWeb(main, "[data-action=alert][data-index='0']");
            Activity detail = waitForMonitorWithTimeout(opened, 6000);
            if (detail == null || !"BOARD".equals(detail.getIntent().getStringExtra("event"))
                    || !binding.equals(detail.getIntent().getStringExtra("binding")))
                throw new AssertionError("Recent ride did not reopen its scoped details");
            runOnMainSync(detail::finish);
            waitForIdleSync();
            verifyProfileAfterRelaunch(target, owner, main, binding, received);
        } finally {
            prefs.edit().remove("binding").commit();
            history.edit().remove(binding).commit();
            target.getSharedPreferences("schooltap_guardian_home_v1", Context.MODE_PRIVATE).edit().clear().commit();
            target.getSharedPreferences("schooltap_guardian_tasks_v1", Context.MODE_PRIVATE).edit().clear().commit();
        }
    }

    private void verifyProfileAfterRelaunch(Context target, String owner, Activity main,
                                            String binding, long received) throws Exception {
        JSONObject ride = new JSONObject().put("event_type", "BOARD").put("tagged_at_ms", received)
                .put("vehicle_id", "BUS-01").put("stop", "Juniper Gate");
        JSONObject child = new JSONObject().put("id", "STU-demo-fixture").put("name", "Ari Probe")
                .put("school_name", "Juniper Academy").put("stop", "Juniper Gate").put("vehicle_id", "BUS-01")
                .put("status", "ON_BOARD").put("stamps", 2).put("rides", new JSONArray().put(ride));
        child.put("gps",new JSONObject().put("state","PASSED").put("active",false)
                .put("passed_at",received).put("stop",new JSONObject().put("lat",37.5).put("lon",127.1)
                        .put("label","Juniper Gate").put("source","guardian")));
        JSONObject sibling = new JSONObject().put("id", "STU-second-fixture").put("name", "이소이")
                .put("school_name", "Juniper Academy").put("stop", "River Gate").put("vehicle_name", "Bus 2")
                .put("vehicle_id", "BUS-02").put("status", "NO_RECORD").put("stamps", 0).put("rides", new JSONArray());
        JSONObject data = new JSONObject().put("ok", true).put("children", new JSONArray().put(child).put(sibling));
        Class<?> home = Class.forName(owner + ".GuardianHome", true, target.getClassLoader());
        java.lang.reflect.Method cache = home.getDeclaredMethod("cache", Context.class, String.class, JSONObject.class);
        cache.setAccessible(true);
        cache.invoke(null, target, binding, data);
        runOnMainSync(main::finish);
        waitForIdleSync();
        Activity reopened = startActivitySync(new Intent().setClassName(owner, owner + ".MainActivity")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK));
        try {
            String firstChild = "document.querySelector('#profile-name')?.textContent.includes('Ari Probe')";
            awaitWeb(reopened, firstChild, "first child's profile at cold launch");
            awaitWeb(reopened, "document.body.innerText.includes('Juniper Academy')"
                    + " && document.body.innerText.includes('Juniper Gate')"
                    + " && /2/.test(document.querySelector('#stamp-count')?.textContent)"
                    + " && Boolean(document.querySelector('#ride-status')?.textContent.trim())"
                    + " && Boolean(document.querySelector('[data-ride-index=\"0\"]'))",
                    "first child's academy, stop, stamps, status and recorded ride");
            clickWeb(reopened, "[data-ride-index='0']");
            awaitWeb(reopened, "document.querySelector('dialog[open]')?.textContent.includes('Juniper Gate')", "ride details");
            clickWeb(reopened, "dialog[open] .button");
            clickWeb(reopened, "[data-tab=bus]");
            awaitWeb(reopened, "document.querySelector('.bus-card')?.textContent.includes('Juniper Gate')", "assigned bus and stop");
            awaitWeb(reopened, "document.querySelector('.bus-card')?.textContent.includes('37.50000, 127.10000')"
                    + " && !document.querySelector('.street-map')", "personalized stop without external map requests");
            clickWeb(reopened, "#edit-stop");
            awaitWeb(reopened,"document.querySelector('.stop-editor[open] input')?.value === 'Juniper Gate'",
                    "edit saved stop");
            evaluate(reopened, "window.SchoolTapHome.back()");
            clickWeb(reopened, "[data-tab=tasks]");
            awaitWeb(reopened, "document.querySelector('#task-text')", "child checklist");
            evaluate(reopened, "document.querySelector('#task-text').value='Bring a uniform'");
            clickWeb(reopened, ".task-add");
            awaitWeb(reopened, "document.querySelector('.task-row')?.innerText.includes('Bring a uniform')", "saved checklist item");
            clickWeb(reopened, "[data-action=child][data-index='1']");
            awaitWeb(reopened, "document.querySelector('#profile-name')?.textContent.includes('이소이')"
                    + " && document.body.innerText.includes('River Gate') && !document.body.innerText.includes('Juniper Gate')"
                    + " && /0/.test(document.querySelector('#stamp-count')?.textContent)"
                    + " && !document.querySelector('[data-ride-index]')", "sibling with no rides");
            clickWeb(reopened, "[data-tab=tasks]");
            awaitWeb(reopened, "document.querySelector('#task-text') && !document.querySelector('.task-row')",
                    "first child's checklist hidden from sibling");
            clickWeb(reopened, "[data-action=child][data-index='0']");
            awaitWeb(reopened, firstChild, "restored first child");
            clickWeb(reopened, "[data-action=settings]");
            pressNative(reopened, target.getString(resource(target, owner, "back_home")));
            awaitWeb(reopened, firstChild, "web home after returning from native settings");
            verifyNamedAlerts(target, owner, binding);
            SharedPreferences prefs = target.getSharedPreferences("schooltap_guardian_device_v1", Context.MODE_PRIVATE);
            runOnMainSync(() -> prefs.edit().putString("binding", "4b27fb62-27a8-41de-b986-a00000000002").commit());
            awaitWeb(reopened, "!!document.querySelector('#home[data-phase]')"
                    + " && !document.body.innerText.includes('Ari Probe') && !document.body.innerText.includes('이소이')"
                    + " && !document.querySelector('[data-ride-index]')", "previous family's data cleared");
        } finally {
            runOnMainSync(reopened::finish);
        }
    }

    private void verifyNamedAlerts(Context target, String owner, String binding) throws Exception {
        // The first profile is selected. The boarding tap belongs to the second child.
        String first = "268aacbc2d49ebc122e70e2ef1e1db7523af944aa83b0a616f2344edbf640360";
        String second = "07968cebd884d559c80aec5a391db10e2ed9563ac15a8e04582c1a81fe8c60ea";
        java.lang.reflect.Method receive = Class.forName(owner + ".RideAlerts", true, target.getClassLoader())
                .getDeclaredMethod("receive", Context.class, java.util.Map.class);
        receive.setAccessible(true);
        java.util.Map<String, String> data = new java.util.HashMap<>();
        data.put("v", "1");
        data.put("binding_id", binding);
        data.put("event", "BOARD");
        data.put("lang", "ko");
        data.put("child_ref", second);
        String board = java.util.UUID.randomUUID().toString().replace("-", "");
        board += board;
        data.put("event_id", board);
        receive.invoke(null, target, data);
        checkNotice(target, board, "이소이 어린이 승차하였습니다.");
        data.put("child_ref", first);
        receive.invoke(null, target, data);
        checkNotice(target, board, "이소이 어린이 승차하였습니다.");

        String alight = java.util.UUID.randomUUID().toString().replace("-", "");
        alight += alight;
        data.put("event_id", alight);
        data.put("event", "ALIGHT");
        data.put("lang", "en");
        receive.invoke(null, target, data);
        checkNotice(target, alight, "Ari Probe got off the bus.");
        NotificationManager manager = target.getSystemService(NotificationManager.class);
        manager.cancel(board, 1);
        manager.cancel(alight, 1);
        String[][] reminders = {
            {"APPROACHING_10M","ko",second,"이소이 어린이의 정류장까지 약 10분 남았어요. 교통 상황에 따라 달라질 수 있어요."},
            {"NO_ALIGHT_1H","ko",second,"이소이 어린이가 승차한 지 한 시간이 지났어요. 하차 태그 기록이 없어 도착 여부를 확인해 주세요."},
            {"APPROACHING_10M","en",first,"The bus is about 10 minutes from the stop for Ari Probe. Traffic may change the arrival time."},
            {"NO_ALIGHT_1H","en",first,"Ari Probe boarded an hour ago. There is no drop-off tap yet. Please check that they arrived."}
        };
        for (String[] example : reminders) {
            String part = java.util.UUID.randomUUID().toString().replace("-", "");
            String id = part + part;
            data.put("event_id", id);
            data.put("event", example[0]);
            data.put("lang", example[1]);
            data.put("child_ref", example[2]);
            SystemClock.sleep(300);
            receive.invoke(null, target, data);
            checkNotice(target, id, example[3]);
            manager.cancel(id, 1);
            long deadline = SystemClock.elapsedRealtime() + 4000;
            while (hasNotice(manager, id) && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(60);
            if (hasNotice(manager, id)) throw new AssertionError("Android has not dismissed the fixture");
            receive.invoke(null, target, data);
            deadline = SystemClock.elapsedRealtime() + 600;
            do {
                if (hasNotice(manager, id)) throw new AssertionError("Dismissed reminder was posted a second time");
                SystemClock.sleep(60);
            } while (SystemClock.elapsedRealtime() < deadline);
        }
    }

    private static boolean hasNotice(NotificationManager manager, String tag) {
        for (StatusBarNotification item : manager.getActiveNotifications()) {
            if (tag.equals(item.getTag())) return true;
        }
        return false;
    }

    private void checkNotice(Context target, String tag, String expected) {
        NotificationManager manager = target.getSystemService(NotificationManager.class);
        long deadline = SystemClock.elapsedRealtime() + 4000;
        do {
            for (StatusBarNotification alert : manager.getActiveNotifications()) {
                if (!tag.equals(alert.getTag())) continue;
                Notification notice = alert.getNotification();
                if (!expected.contentEquals(notice.extras.getCharSequence(Notification.EXTRA_TEXT, "")) ||
                        !expected.contentEquals(notice.extras.getCharSequence(Notification.EXTRA_BIG_TEXT, "")))
                    throw new AssertionError("Incorrect registered name or language in notification");
                if (notice.publicVersion == null || notice.visibility != Notification.VISIBILITY_PRIVATE ||
                        (notice.publicVersion.extras.getCharSequence(Notification.EXTRA_TEXT, "").toString().contains("이소이") ||
                                notice.publicVersion.extras.getCharSequence(Notification.EXTRA_TEXT, "").toString().contains("Ari Probe")))
                    throw new AssertionError("Public notification contains private ride information");
                return;
            }
            SystemClock.sleep(80);
        } while (SystemClock.elapsedRealtime() < deadline);
        throw new AssertionError("Named ride notification did not reach the notification manager");
    }

    private static WebView findWeb(View view) {
        if (view instanceof WebView) return (WebView) view;
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int i = 0; i < group.getChildCount(); i++) {
                WebView nested = findWeb(group.getChildAt(i));
                if (nested != null) return nested;
            }
        }
        return null;
    }

    private static int resource(Context ctx, String owner, String name) {
        return ctx.getResources().getIdentifier(name, "string", owner);
    }

    private String evaluate(Activity activity, String expression) throws InterruptedException {
        AtomicReference<String> value = new AtomicReference<>();
        CountDownLatch complete = new CountDownLatch(1);
        runOnMainSync(() -> {
            WebView web = findWeb(activity.getWindow().getDecorView());
            if (web == null) { complete.countDown(); return; }
            web.evaluateJavascript(expression, result -> { value.set(result); complete.countDown(); });
        });
        complete.await(2, TimeUnit.SECONDS);
        return value.get();
    }

    private void awaitWeb(Activity activity, String expression, String description) throws InterruptedException {
        long deadline = SystemClock.elapsedRealtime() + 15000;
        do {
            if ("true".equals(evaluate(activity, "Boolean(" + expression + ")"))) return;
            SystemClock.sleep(110);
        } while (SystemClock.elapsedRealtime() < deadline);
        throw new AssertionError("Missing web home state: " + description);
    }

    private void clickWeb(Activity activity, String selector) throws Exception {
        String element = "document.querySelector(" + JSONObject.quote(selector) + ")";
        awaitWeb(activity, element, selector);
        evaluate(activity, element + ".scrollIntoView({block:'center',inline:'center',behavior:'instant'})");
        String box = "(() => {const r=" + element + ".getBoundingClientRect();"
                + "return [(r.left+r.width/2)/innerWidth,(r.top+r.height/2)/innerWidth]})()";
        JSONArray point = new JSONArray(evaluate(activity, box));
        float xRatio = (float) point.getDouble(0);
        float yRatio = (float) point.getDouble(1);
        float[] coordinates = new float[2];
        runOnMainSync(() -> {
            WebView web = findWeb(activity.getWindow().getDecorView());
            int[] location = new int[2];
            web.getLocationOnScreen(location);
            coordinates[0] = location[0] + web.getWidth() * xRatio;
            coordinates[1] = location[1] + web.getWidth() * yRatio;
        });
        long now = SystemClock.uptimeMillis();
        for (int action : new int[]{MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP}) {
            MotionEvent event = MotionEvent.obtain(now, SystemClock.uptimeMillis(), action, coordinates[0], coordinates[1], 0);
            event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            sendPointerSync(event);
            event.recycle();
        }
    }

    private void pressNative(Activity activity, String label) {
        long deadline = SystemClock.elapsedRealtime() + 8000;
        do {
            boolean[] clicked = {false};
            runOnMainSync(() -> {
                TextView button = findLabel(activity.getWindow().getDecorView(), label, false);
                if (button != null) clicked[0] = button.performClick();
            });
            if (clicked[0]) return;
            SystemClock.sleep(110);
        } while (SystemClock.elapsedRealtime() < deadline);
        throw new AssertionError("Missing native settings action: " + label);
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
