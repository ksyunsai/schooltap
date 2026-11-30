package kr.schooltap.parent;

import android.Manifest;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import org.json.JSONArray;
import org.json.JSONObject;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;

public final class MainActivity extends Screen {
    private static final int TEST_PERMISSION = 10;
    private static final int ENROLL_PERMISSION = 11;
    private TextView notice;
    private EditText invitation;
    private Button connect;
    private boolean busy;
    private boolean managing;
    private boolean showingHome;
    private boolean started;
    private String displayedBinding = "";
    private String loadingBinding = "";
    private String selectedChild = "";
    private boolean homeUnavailable;
    private GuardianHome home;
    private final SharedPreferences.OnSharedPreferenceChangeListener changed = (prefs, key) -> {
        if (busy || isFinishing() || isDestroyed()) return;
        boolean linked = GuardianLink.isLinked(this);
        if (prefs == RideHistory.prefs(this)) {
            if (showingHome) { show(); fetchHome(); }
        } else if ("binding".equals(key) || "revoking".equals(key)) {
            if (!linked) managing = false;
            if (!displayedBinding.equals(GuardianLink.bindingId(this)) || showingHome != (linked && !managing)) {
                show();
                fetchHome();
            }
        }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        home = new GuardianHome(this);
        if (state != null) selectedChild = state.getString("selectedChild", "");
        RideAlerts.createChannel(this);
        show();
    }

    @Override protected void onStart() {
        super.onStart();
        started = true;
        RideHistory.prefs(this).registerOnSharedPreferenceChangeListener(changed);
        GuardianLink.prefs(this).registerOnSharedPreferenceChangeListener(changed);
        boolean linked = GuardianLink.isLinked(this);
        if (!linked) managing = false;
        if (!busy && (showingHome || (linked && !managing))) show();
        fetchHome();
        if (GuardianLink.configured()) GuardianLink.refresh(this, RideAlerts.appLanguage(this));
    }

    @Override protected void onStop() {
        started = false;
        RideHistory.prefs(this).unregisterOnSharedPreferenceChangeListener(changed);
        GuardianLink.prefs(this).unregisterOnSharedPreferenceChangeListener(changed);
        super.onStop();
    }

    private void show() {
        String binding = GuardianLink.bindingId(this);
        if (!displayedBinding.equals(binding)) {
            if (!displayedBinding.isEmpty()) selectedChild = "";
            displayedBinding = binding;
            loadingBinding = "";
            homeUnavailable = false;
        }
        showingHome = !binding.isEmpty() && !managing;
        invitation = null;
        connect = null;
        if (showingHome) {
            screen(R.string.home_title);
            notice = null;
            showHome();
            return;
        }
        screen(managing ? R.string.manage_connection : R.string.screen_title);
        if (managing && GuardianLink.isLinked(this)) {
            button(R.string.back_home, true, 12, view -> { if (!busy) { managing = false; show(); fetchHome(); } });
        }
        addText(R.string.screen_intro, 17, false, 14);
        button(R.string.test_button, true, 26, view -> permissionThen(TEST_PERMISSION)).setId(R.id.test_notification);
        notice = addText(R.string.help_test, 14, false, 10);
        notice.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        button(R.string.settings, false, 10, view -> settings());
        if (!GuardianLink.configured()) {
            addText(R.string.preview_status, 15, false, 24);
            return;
        }
        addText(R.string.link_title, 20, true, 26);
        addText(R.string.link_help, 14, false, 5);
        invitation = new EditText(this);
        invitation.setSingleLine(true);
        invitation.setHint(R.string.invite_hint);
        invitation.setTextColor(INK);
        invitation.setMinHeight(dp(48));
        invitation.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
                | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        invitation.setSaveEnabled(false);
        if (Build.VERSION.SDK_INT >= 26) invitation.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        column.setFocusableInTouchMode(true);
        column.addView(invitation, row(8));
        connect = button(R.string.link_action, false, 8, view -> {
            String code = GuardianInvitation.normalize(invitation.getText().toString());
            if (code == null) {
                invitation.setError(getString(R.string.invite_error));
                return;
            }
            invitation.setText(code);
            permissionThen(ENROLL_PERMISSION);
        });
        if (GuardianLink.isLinked(this)) {
            addText(R.string.link_ok, 15, true, 12);
            button(R.string.unlink_action, false, 8, view -> confirmUnlink());
        }
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putString("selectedChild", selectedChild);
    }

    @Override public void onBackPressed() {
        if (managing && GuardianLink.isLinked(this)) {
            if (!busy) { managing = false; show(); fetchHome(); }
            return;
        }
        super.onBackPressed();
    }

    private void fetchHome() {
        String binding = GuardianLink.bindingId(this);
        if (!started || !showingHome || binding.isEmpty() || binding.equals(loadingBinding)) return;
        loadingBinding = binding;
        GuardianLink.loadHome(this, binding, data -> {
            if (isFinishing() || isDestroyed() || !binding.equals(loadingBinding)) return;
            loadingBinding = "";
            if (!binding.equals(GuardianLink.bindingId(this))) return;
            homeUnavailable = data == null;
            if (data != null) GuardianHome.cache(this, binding, data);
            if (started && showingHome) show();
        });
    }

    private void showHome() {
        JSONObject dashboard = GuardianHome.cached(this, GuardianLink.bindingId(this));
        if (dashboard == null) {
            addText(homeUnavailable ? R.string.home_unavailable : R.string.home_loading, 16, false, 11);
            addReceivedAlerts();
        } else {
            if (homeUnavailable) {
                String stamp = home.when(GuardianHome.received(this));
                addText(R.string.home_offline, 14, false, 8).setText(getString(R.string.home_offline, stamp));
            }
            JSONArray children = dashboard.optJSONArray("children");
            if (children.length() == 0) {
                addText(R.string.home_no_children, 16, false, 12);
            } else {
                JSONObject child = children.optJSONObject(0);
                for (int i = 0; i < children.length(); i++) {
                    JSONObject option = children.optJSONObject(i);
                    if (selectedChild.equals(option.optString("id"))) child = option;
                }
                selectedChild = child.optString("id");
                if (children.length() > 1) button(R.string.home_choose, false, 8, view -> selectChild(children));
                home.profile(child);
            }
        }
        button(R.string.refresh_home, false, 12, v -> fetchHome());
        button(R.string.manage_connection, false, 8, v -> { managing = true; show(); });
    }

    private void selectChild(JSONArray children) {
        String[] names = new String[children.length()];
        int checked = 0;
        for (int i = 0; i < children.length(); i++) {
            JSONObject child = children.optJSONObject(i);
            names[i] = child.optString("name") + " · " + child.optString("school_name");
            if (selectedChild.equals(child.optString("id"))) checked = i;
        }
        new AlertDialog.Builder(this).setTitle(R.string.home_choose)
                .setSingleChoiceItems(names, checked, (dialog, which) -> {
                    selectedChild = children.optJSONObject(which).optString("id");
                    dialog.dismiss();
                    show();
                }).setNegativeButton(android.R.string.cancel, null).show();
    }

    private void addReceivedAlerts() {
        addText(R.string.recent_title, 20, true, 24);
        java.util.List<RideHistory.Entry> entries = RideHistory.recent(this);
        if (entries.isEmpty()) addText(R.string.recent_empty, 16, false, 10);
        java.text.DateFormat date = android.text.format.DateFormat.getDateFormat(this);
        java.text.DateFormat time = android.text.format.DateFormat.getTimeFormat(this);
        for (RideHistory.Entry entry : entries) {
            int[] copy = RideAlerts.copy(entry.kind);
            String binding = GuardianLink.bindingId(this);
            Button summary = button(copy[0], false, 10, view -> startActivity(new Intent(this, AlertActivity.class)
                    .putExtra("event", entry.kind).putExtra("lang", entry.language).putExtra("binding", binding)));
            java.util.Date received = new java.util.Date(entry.received);
            summary.setText(getString(R.string.history_row, RideAlerts.localized(this, entry.language).getString(copy[0]), date.format(received), time.format(received)));
        }
    }

    private void permissionThen(int action) {
        if (busy) return;
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, action);
            return;
        }
        if (!RideAlerts.enabled(this)) {
            notice.setText(R.string.permission_hint);
            settings();
            return;
        }
        if (action == TEST_PERMISSION) {
            notice.setText(RideAlerts.sample(this) ? R.string.test_sent : R.string.permission_hint);
        } else if (action == ENROLL_PERMISSION && GuardianLink.configured() && invitation != null) {
            String code = invitation.getText().toString().trim();
            busy = true;
            connect.setEnabled(false);
            notice.setText(R.string.link_busy);
            GuardianLink.enroll(this, code, RideAlerts.appLanguage(this), success -> {
                if (isFinishing() || isDestroyed()) return;
                busy = false;
                if (success) {
                    managing = false;
                    homeUnavailable = false;
                    show();
                    fetchHome();
                } else {
                    connect.setEnabled(true);
                    notice.setText(R.string.link_error);
                }
            });
        }
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != TEST_PERMISSION && code != ENROLL_PERMISSION) return;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) permissionThen(code);
        else if (notice != null) notice.setText(R.string.permission_hint);
    }

    private void confirmUnlink() {
        if (busy) return;
        new AlertDialog.Builder(this).setTitle(R.string.unlink_action).setMessage(R.string.unlink_confirm)
                .setNegativeButton(android.R.string.cancel, null).setPositiveButton(android.R.string.ok, (d, which) -> {
                    busy = true;
                    GuardianLink.unlink(this, success -> {
                        if (isFinishing() || isDestroyed()) return;
                        busy = false;
                        managing = false;
                        getSystemService(android.app.NotificationManager.class).cancelAll();
                        show();
                        if (notice != null) notice.setText(success ? R.string.unlinked : R.string.unlink_error);
                    });
                }).show();
    }

    private void settings() {
        Intent settings = Build.VERSION.SDK_INT >= 26
                ? new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())
                : new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getPackageName(), null));
        startActivity(settings);
    }
}
