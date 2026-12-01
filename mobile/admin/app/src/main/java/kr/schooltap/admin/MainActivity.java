package kr.schooltap.admin;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.nfc.NfcAdapter;
import android.nfc.Tag;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PersistableBundle;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.InputType;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONException;
import org.json.JSONObject;
import java.text.DateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final String SHORT_CODE = "(?:[A-HJKMNP-Z2-9]{4}|[A-HJKMNP-Z2-9]{8})";
    private static final String DIRECTOR_KEY = "sth1_[0-9a-f]{64}";
    private static final String DIRECTOR_CODE = "(?=.*[A-Z])(?=.*[2-9])[A-HJKMNP-Z2-9]{4}";
    private static final String ADMIN_KEY = "sta1_[0-9a-f]{64}";
    private static final int INK = Color.rgb(27, 44, 41);
    private static final int SUBTLE = Color.rgb(57, 80, 73);
    private static final int GREEN = Color.rgb(22, 77, 69);
    private static final int PAPER = Color.rgb(247, 249, 245);
    // The web client uses this public publishable key. The admin bearer is used only by AdminApi.
    private static final String PILOT_SCHOOL = "ST-PILOT-D9BA56A6E736";
    private static final String PUBLIC_KEY = "sb_publishable_a1wskWpsTK2RVbpfAQe5JQ_poImJpDw";
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private DeviceAccess access;
    private String credential;
    private JSONObject status;
    private boolean pilotSignIn;
    private boolean busy;
    private boolean scanning;
    private NfcAdapter adapter;
    private AlertDialog scanner;
    private LinearLayout panel;
    private TextView feedback;
    private EditText input;
    private Button connect;
    private final ActivationRetry retries = new ActivationRetry();
    private final Handler retryHandler = new Handler(Looper.getMainLooper());
    private final Runnable retryTick = this::updateConnect;
    private boolean resumed;
    private boolean showingServerWait;
    private DirectorDashboard director;
    private String dashboardNotice;

    private static String compactCode(String input) {
        return input.trim().replaceAll("[-\\s]", "").toUpperCase(Locale.ROOT);
    }

    private static String groupedCode(String compact) {
        if (compact.length() == 4) return compact;
        return compact.substring(0, 4) + "-" + compact.substring(4);
    }

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        getWindow().setStatusBarColor(GREEN);
        getWindow().setNavigationBarColor(GREEN);
        access = new DeviceAccess(this);
        director = new DirectorDashboard(this);
        credential = access.read();
        pilotSignIn = saved != null && saved.getBoolean("pilotSignIn");
        if (saved != null) retries.restore(saved.getLongArray("retryUntil"));
        adapter = NfcAdapter.getDefaultAdapter(this);
        render(null);
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putBoolean("pilotSignIn", pilotSignIn);
        out.putLongArray("retryUntil", retries.deadlines());
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        updateConnect();
        if (credential != null && !busy) refreshStatus();
    }

    private void refreshStatus() {
        if (credential.matches(DIRECTOR_KEY)) {
            status = null;
            render(null);
            request(credential, "director_dashboard", null);
        } else {
            request(credential, "status", null);
        }
    }

    @Override protected void onPause() {
        resumed = false;
        retryHandler.removeCallbacks(retryTick);
        stopScan();
        super.onPause();
    }

    @Override protected void onDestroy() {
        retryHandler.removeCallbacks(retryTick);
        worker.shutdownNow();
        super.onDestroy();
    }

    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }

    private GradientDrawable background(int color, int radius) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp(radius));
        return drawable;
    }

    private TextView text(LinearLayout container, String value, int size, boolean bold, int top) {
        TextView label = new TextView(this);
        label.setText(value);
        label.setTextSize(size);
        label.setTextColor(bold ? INK : SUBTLE);
        if (bold) label.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = dp(top);
        container.addView(label, params);
        return label;
    }

    private Button button(int label, boolean primary, Runnable click) {
        Button btn = new Button(this);
        btn.setText(label);
        btn.setTextSize(16);
        btn.setAllCaps(false);
        btn.setMinHeight(dp(50));
        btn.setTextColor(primary ? Color.WHITE : GREEN);
        btn.setBackgroundTintList(android.content.res.ColorStateList.valueOf(primary ? GREEN : Color.rgb(228, 238, 231)));
        btn.setEnabled(!busy);
        btn.setOnClickListener(v -> click.run());
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, -2);
        p.topMargin = dp(5);
        panel.addView(btn, p);
        return btn;
    }

    private void render(String message) {
        FrameLayout frame = new FrameLayout(this);
        frame.setBackgroundColor(PAPER);
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        int width = Math.min(getResources().getDisplayMetrics().widthPixels, dp(580));
        frame.addView(scroll, new FrameLayout.LayoutParams(width, -1, Gravity.CENTER_HORIZONTAL));
        if (Build.VERSION.SDK_INT >= 35) {
            frame.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return insets;
            });
        }
        panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(22), dp(24), dp(22), dp(28));
        panel.setFocusableInTouchMode(true);
        scroll.addView(panel);
        setContentView(frame);
        text(panel, getString(R.string.app_name), 28, true, 0);
        feedback = null;
        input = null;
        connect = null;
        showingServerWait = false;
        retryHandler.removeCallbacks(retryTick);
        if (credential == null) {
            text(panel, getString(pilotSignIn ? R.string.pilot_start : R.string.start), 20, true, 26);
            text(panel, getString(pilotSignIn ? R.string.enter_help : R.string.hq_help), 16, false, 7);
            input = new EditText(this);
            input.setSingleLine(true);
            input.setHint(R.string.hint);
            input.setSaveEnabled(false);
            input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS |
                    InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
            if (Build.VERSION.SDK_INT >= 26) input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
            input.setMinHeight(dp(52));
            panel.addView(input);
            connect = button(R.string.activate, true, () -> {
                String candidate = input.getText().toString().trim();
                String compact = compactCode(candidate);
                long now = SystemClock.elapsedRealtime();
                if (busy || retries.serverWait(pilotSignIn, now) > 0 ||
                        retries.duplicateWait(pilotSignIn, compact, now) > 0) return;
                if (!pilotSignIn && compact.matches(DIRECTOR_CODE)) {
                    request(compact, "activate_hq", null);
                } else if (pilotSignIn && candidate.matches(ADMIN_KEY)) {
                    request(candidate, "status", null);
                } else if (pilotSignIn && compact.matches(SHORT_CODE)) {
                    request(groupedCode(compact), "activate_admin", null);
                } else {
                    input.requestFocus();
                    input.setError(getString(pilotSignIn ? R.string.invalid : R.string.hq_invalid));
                }
            });
            input.addTextChangedListener(new TextWatcher() {
                public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
                public void onTextChanged(CharSequence s, int start, int before, int count) {
                    if (feedback != null && !busy && !showingServerWait) feedback.setText("");
                    updateConnect();
                }
                public void afterTextChanged(Editable s) { }
            });
            if (pilotSignIn) button(R.string.reader, false, () -> openWeb("READER"));
            button(pilotSignIn ? R.string.to_hq : R.string.to_pilot, false, () -> {
                pilotSignIn = !pilotSignIn;
                render(null);
            });
        } else if (status != null && credential.matches(DIRECTOR_KEY)) {
            text(panel, status.optString("school_name"), 23, true, 20);
            text(panel, getString(R.string.hq_director, status.optString("label")), 17, false, 8);
            director.render(status);
        } else if (status != null) {
            LinearLayout card = new LinearLayout(this);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setPadding(dp(18), dp(15), dp(18), dp(17));
            card.setBackground(background(Color.WHITE, 16));
            LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, -2);
            p.topMargin = dp(19);
            panel.addView(card, p);
            text(card, getString(R.string.pilot), 14, false, 0);
            text(card, status.optString("student_name"), 23, true, 3);
            text(card, getString(R.string.phone, status.optInt("linked_devices")), 16, false, 6);
            text(card, getString(status.optBoolean("has_tag") ? R.string.tag_yes : R.string.tag_no), 16, false, 3);
            text(card, getString(R.string.route, status.optString("route_id")), 16, false, 3);
            text(card, getString(status.optBoolean("sender_configured") ? R.string.sender_yes : R.string.sender_no), 16, false, 3);
            text(panel, getString(R.string.section), 19, true, 20);
            button(R.string.guardian, true, () -> request(credential, "issue_guardian", null));
            button(R.string.vehicle, false, () -> request(credential, "issue_vehicle", null));
            if (!status.optBoolean("has_tag")) button(R.string.tag, false, () -> startScan(null));
            button(R.string.web, false, () -> openWeb("ADMIN"));
            button(R.string.reader, false, () -> openWeb("READER"));
        }
        if (credential != null) {
            button(R.string.retry, false, this::refreshStatus);
            button(R.string.unlink, false, () -> new AlertDialog.Builder(this)
                    .setMessage(R.string.unlink_text).setNegativeButton(R.string.cancel, null)
                    .setPositiveButton(R.string.disconnect, (d, w) -> forget(null)).show());
        }
        feedback = text(panel, message == null ? "" : message, 15, false, 8);
        feedback.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        updateConnect();
    }

    private void updateConnect() {
        retryHandler.removeCallbacks(retryTick);
        if (connect == null || input == null) return;
        long now = SystemClock.elapsedRealtime();
        long serverWait = retries.serverWait(pilotSignIn, now);
        long duplicateWait = retries.duplicateWait(pilotSignIn, compactCode(input.getText().toString()), now);
        connect.setEnabled(!busy && serverWait == 0 && duplicateWait == 0);
        if (serverWait > 0) {
            connect.setText(getString(R.string.retry_seconds, (serverWait + 999) / 1000));
            if (!showingServerWait && feedback != null) feedback.setText(R.string.server_wait);
            showingServerWait = true;
        } else {
            connect.setText(R.string.activate);
            if (showingServerWait && feedback != null) feedback.setText(R.string.retry_now);
            showingServerWait = false;
        }
        long delay = serverWait > 0 ? (serverWait - 1) % 1000 + 1 : duplicateWait;
        if (resumed && delay > 0) retryHandler.postDelayed(retryTick, delay);
    }

    private void lockControls(boolean locked, android.view.ViewGroup group) {
        for (int i = 0; i < group.getChildCount(); i++) {
            View v = group.getChildAt(i);
            if (v instanceof Button || v instanceof EditText) v.setEnabled(!locked);
            if (v instanceof android.view.ViewGroup) lockControls(locked, (android.view.ViewGroup)v);
        }
    }

    private void forget(String message) {
        access.clear();
        credential = null;
        status = null;
        dashboardNotice = null;
        director = new DirectorDashboard(this);
        render(message);
    }

    void directorHeading(int resource, int count) {
        text(panel, getString(resource, count), 19, true, 20);
    }

    void directorButton(int resource, boolean primary, Runnable handler) {
        button(resource, primary, handler);
    }

    void directorRequest(String action, JSONObject fields) {
        if (credential != null && credential.matches(DIRECTOR_KEY) && status != null) {
            request(credential, action, fields);
        }
    }

    static JSONObject fields(String... pairs) {
        JSONObject obj = new JSONObject();
        try {
            for (int i = 0; i < pairs.length; i += 2) obj.put(pairs[i], pairs[i + 1]);
        } catch (JSONException e) { throw new IllegalArgumentException(e); }
        return obj;
    }

    private void request(String key, String action, JSONObject fields) {
        if (busy || key == null) return;
        busy = true;
        lockControls(true, panel);
        feedback.setText(("status".equals(action) || "director_dashboard".equals(action))
                ? R.string.checking : R.string.waiting);
        worker.execute(() -> {
            try {
                AdminApi.Result result;
                switch (action) {
                    case "activate_admin":
                    case "activate_hq":
                        result = AdminApi.activate(key, access.installationSecret(), "activate_hq".equals(action));
                        break;
                    default:
                        if (key.matches(DIRECTOR_KEY) && action.startsWith("director_")) {
                            result = AdminApi.director(key, action, fields);
                        } else {
                            result = AdminApi.post(key, action, fields == null ? null : fields.getString("uid"));
                        }
                }
                runOnUiThread(() -> finish(key, action, result));
            } catch (Exception e) {
                runOnUiThread(() -> finish(key, action, null));
            }
        });
    }

    private void finish(String key, String action, AdminApi.Result result) {
        if (isFinishing() || isDestroyed()) return;
        busy = false;
        lockControls(false, panel);
        if (result == null) {
            feedback.setText(R.string.network);
            return;
        }
        boolean activating = "activate_admin".equals(action) || "activate_hq".equals(action);
        if (activating && result.status == 429) {
            long now = SystemClock.elapsedRealtime();
            if (result.retryAfterSeconds > 0) retries.limit(pilotSignIn, result.retryAfterSeconds, now);
            else retries.reject(pilotSignIn, compactCode(key), now);
            feedback.setText(R.string.limited);
            updateConnect();
            return;
        }
        if (activating && (result.status == 400 || result.status == 401 || result.status == 403)) {
            retries.reject(pilotSignIn, compactCode(key), SystemClock.elapsedRealtime());
            feedback.setText(pilotSignIn ? R.string.pilot_code_denied : R.string.hq_denied);
            updateConnect();
            return;
        }
        if (result.status == 401 || result.status == 403) {
            if (key.matches(DIRECTOR_KEY)) {
                pilotSignIn = false;
                forget(getString(R.string.hq_inactive));
            } else if (credential != null) {
                forget(getString(R.string.permission_error));
            } else {
                feedback.setText(R.string.permission_error);
            }
            return;
        }
        if (result.data == null) {
            int message = R.string.failed;
            if (result.status == 429) message = R.string.limited;
            if (result.status == 409 && ("bind_tag".equals(action) || "director_bind_tag".equals(action)))
                message = R.string.director_tag_conflict;
            if (result.status == 422 && "director_set_vehicle".equals(action)) message = R.string.director_bus_on_board;
            if (result.status == 409 && "director_set_vehicle".equals(action)) {
                dashboardNotice = getString(R.string.director_bus_conflict);
                refreshStatus();
                return;
            }
            if (result.status == 400 && "director_add_student".equals(action)) message = R.string.director_fields_invalid;
            feedback.setText(message);
            return;
        }
        try {
            if ("activate_admin".equals(action) || "activate_hq".equals(action)) {
                String exchanged = result.data.getString("credential");
                boolean headquarters = "activate_hq".equals(action);
                if (!exchanged.matches(headquarters ? DIRECTOR_KEY : ADMIN_KEY))
                    throw new JSONException("Invalid admin credential");
                try { access.save(exchanged); } catch (Exception e) {
                    feedback.setText(R.string.storage);
                    return;
                }
                credential = exchanged;
                render(null);
                refreshStatus();
            } else if ("director_dashboard".equals(action)) {
                result.data.getString("school_id");
                result.data.getString("school_name");
                result.data.getString("label");
                result.data.getJSONArray("students");
                result.data.getJSONArray("rides");
                status = result.data;
                render(dashboardNotice);
                dashboardNotice = null;
            } else if ("director_set_vehicle".equals(action)) {
                if (result.data.getString("id").isEmpty()) throw new JSONException("Missing student");
                dashboardNotice = getString(R.string.director_bus_saved);
                refreshStatus();
            } else if ("director_add_student".equals(action) || "director_bind_tag".equals(action)) {
                if (result.data.getString("id").isEmpty()) throw new JSONException("Missing student");
                boolean added = "director_add_student".equals(action);
                if (added) director.clearDraft();
                dashboardNotice = getString(added ? R.string.director_added : R.string.tag_done);
                refreshStatus();
            } else if ("status".equals(action)) {
                JSONObject data = result.data;
                data.getString("student_name");
                data.getInt("linked_devices");
                data.getBoolean("has_tag");
                data.getString("route_id");
                data.getBoolean("sender_configured");
                if (credential == null) {
                    try { access.save(key); } catch (Exception e) {
                        forget(getString(R.string.storage));
                        return;
                    }
                }
                credential = key;
                status = data;
                render(getString(R.string.connected));
            } else if ("bind_tag".equals(action)) {
                if (!result.data.getBoolean("ok")) throw new JSONException("Tag registration not confirmed");
                if (status != null) status.put("has_tag", true);
                render(getString(R.string.tag_done));
            } else {
                boolean guardian = "issue_guardian".equals(action) || "director_guardian_code".equals(action);
                String compact = compactCode(result.data.getString("code"));
                if (!compact.matches(SHORT_CODE)) throw new JSONException("Invalid code");
                String expires = result.data.getString("expires_at");
                feedback.setText("");
                showCode(guardian, groupedCode(compact), expires, action.startsWith("director_"), result.data.optString("vehicle_id"));
            }
        } catch (JSONException e) {
            feedback.setText(R.string.failed);
        }
    }

    private String dateLabel(String value) {
        if (Build.VERSION.SDK_INT >= 26) {
            try {
                Date date = Date.from(java.time.OffsetDateTime.parse(value).toInstant());
                return DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(date);
            } catch (RuntimeException ignored) { }
        }
        return value;
    }

    private void showCode(boolean guardian, String code, String expires, boolean headquarters, String vehicle) {
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(24), 0, dp(24), dp(8));
        text(content, getString(guardian ? R.string.guardian_help :
                headquarters ? R.string.director_vehicle_help : R.string.vehicle_help), 16, false, 12);
        if (!guardian && headquarters) text(content, getString("BUS-02".equals(vehicle) ? R.string.bus_two : R.string.bus_one), 18, true, 8);
        TextView value = text(content, code, 26, true, 10);
        value.setTypeface(Typeface.MONOSPACE);
        value.setTextIsSelectable(true);
        text(content, getString(R.string.until, dateLabel(expires)), 14, false, 8);
        new AlertDialog.Builder(this).setTitle(guardian ? R.string.guardian_result : R.string.vehicle_result)
                .setView(content).setNegativeButton(R.string.close, null)
                .setPositiveButton(R.string.copy, (d, w) -> {
                    ClipboardManager clipboard = getSystemService(ClipboardManager.class);
                    if (clipboard == null) { Toast.makeText(this, R.string.copy_unavailable, Toast.LENGTH_LONG).show(); return; }
                    ClipData clip = ClipData.newPlainText(getString(guardian ? R.string.guardian_result : R.string.vehicle_result), code);
                    if (Build.VERSION.SDK_INT >= 33) {
                        PersistableBundle extras = new PersistableBundle();
                        extras.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true);
                        clip.getDescription().setExtras(extras);
                    }
                    clipboard.setPrimaryClip(clip);
                    if (Build.VERSION.SDK_INT < 33) Toast.makeText(this, R.string.copied, Toast.LENGTH_SHORT).show();
                }).show();
    }

    void openDirectorReader(JSONObject dashboard, boolean share) {
        String school = dashboard.optString("vehicle_school_id");
        if (!school.matches("ST-HQ-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")) {
            feedback.setText(R.string.failed);
            return;
        }
        Uri reader = Uri.parse("https://ksyunsai.github.io/schooltap/").buildUpon()
                .appendQueryParameter("role", "READER").appendQueryParameter("schoolId", school)
                .appendQueryParameter("lang", "ko".equals(Locale.getDefault().getLanguage()) ? "ko" : "en")
                .appendQueryParameter("sbUrl", "https://vhwdxgpnubmieytjuaaw.supabase.co")
                .appendQueryParameter("sbKey", PUBLIC_KEY).build();
        Intent action = share ? Intent.createChooser(new Intent(Intent.ACTION_SEND)
                .setType("text/plain").putExtra(Intent.EXTRA_TEXT, reader.toString()), getString(R.string.director_share_reader)) :
                new Intent(Intent.ACTION_VIEW, reader);
        try { startActivity(action); }
        catch (ActivityNotFoundException e) { feedback.setText(R.string.unavailable); }
    }

    private void openWeb(String role) {
        Uri.Builder link = Uri.parse("https://ksyunsai.github.io/schooltap/").buildUpon()
                .appendQueryParameter("role", role)
                .appendQueryParameter("guardianPilot", "1").appendQueryParameter("schoolId", PILOT_SCHOOL)
                .appendQueryParameter("lang", "ko".equals(Locale.getDefault().getLanguage()) ? "ko" : "en")
                .appendQueryParameter("sbUrl", "https://vhwdxgpnubmieytjuaaw.supabase.co")
                .appendQueryParameter("sbKey", PUBLIC_KEY);
        if ("ADMIN".equals(role)) link.appendQueryParameter("tab", "OFFICE");
        try { startActivity(new Intent(Intent.ACTION_VIEW, link.build())); }
        catch (ActivityNotFoundException e) { Toast.makeText(this, R.string.unavailable, Toast.LENGTH_LONG).show(); }
    }

    void startScan(JSONObject student) {
        if (adapter == null) { feedback.setText(R.string.nfc_need); return; }
        if (!adapter.isEnabled()) {
            new AlertDialog.Builder(this).setMessage(R.string.nfc_off).setNegativeButton(R.string.cancel, null)
                    .setPositiveButton(R.string.nfc_settings, (d, w) -> {
                        try { startActivity(new Intent(Settings.ACTION_NFC_SETTINGS)); }
                        catch (ActivityNotFoundException e) { feedback.setText(R.string.nfc_off); }
                    }).show();
            return;
        }
        scanning = true;
        scanner = new AlertDialog.Builder(this).setMessage(R.string.scan)
                .setNegativeButton(R.string.cancel, null).create();
        scanner.setOnDismissListener(d -> stopScan());
        scanner.show();
        try {
            adapter.enableReaderMode(this, tag -> runOnUiThread(() -> scanned(tag, student)),
                    NfcAdapter.FLAG_READER_NFC_A | NfcAdapter.FLAG_READER_NFC_B |
                    NfcAdapter.FLAG_READER_NFC_F | NfcAdapter.FLAG_READER_NFC_V |
                    NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK, null);
        } catch (RuntimeException e) {
            stopScan();
            feedback.setText(R.string.nfc_off);
        }
    }

    private void stopScan() {
        if (!scanning) return;
        scanning = false;
        try { adapter.disableReaderMode(this); } catch (RuntimeException ignored) { }
        if (scanner != null && scanner.isShowing()) scanner.dismiss();
        scanner = null;
    }

    private void scanned(Tag tag, JSONObject student) {
        if (!scanning || isFinishing() || isDestroyed()) return;
        stopScan();
        byte[] bytes = tag.getId();
        if (bytes == null || (bytes.length != 4 && bytes.length != 7 && bytes.length != 10)) {
            feedback.setText(R.string.unsupported);
            return;
        }
        StringBuilder id = new StringBuilder();
        for (byte b : bytes) id.append(String.format(Locale.ROOT, "%02X", b & 0xff));
        String uid = id.toString();
        if (status == null) return;
        if (student != null) {
            director.confirmBind(student, uid);
            return;
        }
        new AlertDialog.Builder(this).setMessage(getString(R.string.tag_confirm, uid, status.optString("student_name")))
                .setNegativeButton(R.string.cancel, null)
                .setPositiveButton(R.string.assign, (d, w) -> request(credential, "bind_tag", fields("uid", uid))).show();
    }
}
