package kr.schooltap.admin;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.view.accessibility.AccessibilityNodeInfo;
import org.json.JSONArray;
import org.json.JSONObject;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;

/** Exercises the director response callback with test data in the offline CI emulator. */
public final class DashboardSmoke extends Instrumentation {
    private Activity activity;

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        int result = Activity.RESULT_CANCELED;
        try {
            Intent screen = new Intent().setClassName(getTargetContext(), "kr.schooltap.admin.MainActivity")
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
            activity = startActivitySync(screen);
            JSONObject response = new JSONObject().put("label", "Test Director")
                    .put("school_name", "Test Academy").put("school_id", "11111111-1111-4111-a111-111111111111")
                    .put("vehicle_school_id", "ST-HQ-11111111-1111-4111-a111-111111111111")
                    .put("students", new JSONArray()).put("rides", new JSONArray());
            display(response);
            waitForText("Test Academy", false);
            click(R.string.director_roster);
            waitForText(activity.getString(R.string.director_empty), false);
            click(R.string.director_add);
            waitForText(activity.getString(R.string.director_name), false);
            click(R.string.bus_two);
            click(R.string.cancel);

            response.getJSONArray("students").put(new JSONObject().put("id", "test-student")
                    .put("name", "Test Student").put("vehicle_id", "BUS-02").put("stop", "Oak Street").put("tagged", true));
            response.getJSONArray("rides").put(new JSONObject().put("student_name", "Test Student")
                    .put("event_type", "BOARD").put("tagged_at_ms", 123456000L));
            display(response);
            click(R.string.director_roster);
            clickPrefix("Test Student · Oak Street");
            waitForText(activity.getString(R.string.director_scan_replacement), false);
            click(R.string.director_change_bus);
            waitForText(activity.getString(R.string.bus_one), false);
            click(R.string.cancel);
            click(R.string.director_roster);
            clickPrefix("Test Student · Oak Street");
            click(R.string.director_uid_replacement);
            waitForText(activity.getString(R.string.director_uid_hint), false);
            click(R.string.cancel);
            click(R.string.guardian);
            clickPrefix("Test Student · Oak Street");
            waitForText(activity.getString(R.string.director_guardian_for, "Test Student · Oak Street · " + activity.getString(R.string.bus_two)), false);
            click(R.string.cancel);
            click(R.string.director_history);
            waitForText("Test Student · " + activity.getString(R.string.director_board), true);
            click(R.string.close);
            click(R.string.director_vehicle_code);
            waitForText(activity.getString(R.string.bus_one), false);
            waitForText(activity.getString(R.string.bus_two), false);
            click(R.string.cancel);
            report.putString("dashboard", "passed");
            result = Activity.RESULT_OK;
        } catch (Throwable error) {
            report.putString("dashboard_failure", Log.getStackTraceString(error));
        } finally {
            if (activity != null) runOnMainSync(activity::finish);
            finish(result, report);
        }
    }

    private void display(JSONObject response) {
        runOnMainSync(() -> {
            try {
                Class<?> type = activity.getClass();
                Field credential = type.getDeclaredField("credential");
                credential.setAccessible(true);
                // In memory only. No installation secret is created and no enrollment RPC is called.
                credential.set(activity, "sth1_" + "0".repeat(64));
                Class<?> resultType = Class.forName("kr.schooltap.admin.AdminApi$Result", true, activity.getClassLoader());
                Constructor<?> result = resultType.getDeclaredConstructor(int.class, JSONObject.class, int.class);
                result.setAccessible(true);
                Method finish = type.getDeclaredMethod("finish", String.class, String.class, resultType);
                finish.setAccessible(true);
                finish.invoke(activity, credential.get(activity), "director_dashboard", result.newInstance(200, response, 0));
            } catch (Exception e) {
                throw new AssertionError("Unable to display the director server response", e);
            }
        });
    }

    private AccessibilityNodeInfo find(AccessibilityNodeInfo node, String label, boolean prefix) {
        if (node == null) return null;
        CharSequence text = node.getText();
        if (text == null || text.length() == 0) text = node.getHintText();
        if (text != null && (label.equalsIgnoreCase(text.toString()) ||
                prefix && text.toString().regionMatches(true, 0, label, 0, label.length()))) return node;
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo found = find(node.getChild(i), label, prefix);
            if (found != null) return found;
        }
        return null;
    }

    private AccessibilityNodeInfo waitForText(String label, boolean prefix) {
        long end = SystemClock.uptimeMillis() + 5000;
        do {
            AccessibilityNodeInfo result = find(getUiAutomation().getRootInActiveWindow(), label, prefix);
            if (result != null) return result;
            SystemClock.sleep(100);
        } while (SystemClock.uptimeMillis() < end);
        throw new AssertionError("Missing control: " + label);
    }

    private void click(int resource) {
        clickNode(waitForText(activity.getString(resource), false));
    }

    private void clickPrefix(String value) {
        clickNode(waitForText(value, true));
    }

    private void clickNode(AccessibilityNodeInfo node) {
        while (node != null && !node.isClickable()) node = node.getParent();
        if (node == null || !node.performAction(AccessibilityNodeInfo.ACTION_CLICK))
            throw new AssertionError("Control could not be clicked");
        waitForIdleSync();
    }
}
