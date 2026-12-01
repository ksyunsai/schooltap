package kr.schooltap.parent;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.google.android.gms.tasks.Tasks;
import com.google.firebase.messaging.FirebaseMessaging;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;

/** Receives authority only from a staff-issued, single-use native enrollment code. */
final class GuardianLink {
    interface Callback { void complete(boolean success); }
    interface HomeCallback { void complete(JSONObject dashboard); }
    interface SyncCallback { void complete(boolean retry); }
    private static final String FUNCTIONS = "https://vhwdxgpnubmieytjuaaw.supabase.co/functions/v1/";
    private static final String DEVICE_ENDPOINT = FUNCTIONS + "guardian-device";
    private static final String SHORT_CODE_ENDPOINT = FUNCTIONS + "pilot-short-code";
    private static final String KEY_ALIAS = "schooltap.guardian.device.v1";
    private static final int JOB_ID = 1398030416;
    private static final int URL64 = Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING;
    private static final ExecutorService WORK = Executors.newSingleThreadExecutor();
    private static final ExecutorService HOME = Executors.newSingleThreadExecutor();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private GuardianLink() {}

    static boolean configured() { return BuildConfig.FCM_CONFIGURED; }
    static boolean isLinked(Context ctx) { return !bindingId(ctx).isEmpty(); }
    static String bindingId(Context ctx) {
        SharedPreferences prefs = prefs(ctx);
        return prefs.getBoolean("revoking", false) ? "" : prefs.getString("binding", "");
    }

    static boolean needsRestore(Context ctx) {
        SharedPreferences prefs = prefs(ctx);
        return configured() && !isLinked(ctx) && !prefs.getBoolean("revoking", false)
                && prefs.contains("secret");
    }

    static void enroll(Context context, String code, String lang, Callback done) {
        Context ctx = context.getApplicationContext();
        String invitation = GuardianInvitation.normalize(code);
        if (!configured() || invitation == null) {
            complete(done, false);
            return;
        }
        WORK.execute(() -> {
            SharedPreferences prefs = prefs(ctx);
            boolean accepted = false;
            try {
                if (prefs.getBoolean("revoking", false)) {
                    if (synchronize(ctx) || prefs.getBoolean("revoking", false)) {
                        complete(done, false);
                        return;
                    }
                }
                // Save the capability *before* the request. A lost response can then be recovered.
                String secret = deviceSecret(prefs, true);
                String language = normalizeLang(lang);
                if (!prefs.edit().putString("lang", language).putBoolean("recover", true).commit()) {
                    throw new IOException("Could not save enrollment state");
                }
                boolean shortCode = invitation.length() == 4 || invitation.length() == 9;
                JSONObject payload = new JSONObject().put("deviceSecret", secret)
                        .put("token", currentToken()).put("lang", language);
                if (shortCode) payload.put("action", "pair_guardian").put("code", invitation);
                else payload.put("action", "pair").put("pairCode", invitation);
                JSONObject response = post(shortCode ? SHORT_CODE_ENDPOINT : DEVICE_ENDPOINT, payload);
                storeBinding(prefs, response);
                FirebaseMessaging.getInstance().setAutoInitEnabled(true);
                accepted = true;
            } catch (HttpFailure rejected) {
                if (rejected.transientError()) schedule(ctx);
                else prefs.edit().remove("recover").apply();
            } catch (Exception transientFailure) {
                schedule(ctx);
            }
            complete(done, accepted);
        });
    }

    static void refresh(Context context, String lang) {
        if (!configured()) return;
        Context ctx = context.getApplicationContext();
        prefs(ctx).edit().putString("lang", normalizeLang(lang)).apply();
        WORK.execute(() -> { if (synchronize(ctx)) schedule(ctx); });
    }

    static void loadHome(Context context, String binding, HomeCallback done) {
        Context ctx = context.getApplicationContext();
        HOME.execute(() -> {
            JSONObject dashboard = null;
            boolean denied = false;
            try {
                if (configured() && !binding.isEmpty() && binding.equals(bindingId(ctx))) {
                    String secret = deviceSecret(prefs(ctx), false);
                    if (secret != null) {
                        JSONObject data = dashboard(secret, false);
                        if (GuardianHome.valid(data)) dashboard = data;
                    }
                }
            } catch (HttpFailure failure) {
                denied = failure.unlinked;
            } catch (Exception unavailable) {
                // Connectivity failures leave the last successful snapshot available offline.
            }
            JSONObject result = dashboard;
            boolean revoked = denied;
            MAIN.post(() -> {
                if (revoked && binding.equals(bindingId(ctx))) {
                    clearUnlinked(ctx, binding);
                }
                done.complete(result);
            });
        });
    }

    /** Called on the FCM worker thread. A just-paired phone may not have opened its home yet. */
    static String alertChildName(Context ctx, String binding, String reference) {
        if (reference == null || !reference.matches("[0-9a-f]{64}") || !binding.equals(bindingId(ctx))) return "";
        JSONObject cached = GuardianHome.cached(ctx, binding);
        String name = nameInDashboard(cached, binding, reference);
        long age = System.currentTimeMillis() - GuardianHome.received(ctx);
        if (!configured() || (!name.isEmpty() && age >= 0 && age < TimeUnit.DAYS.toMillis(1))) return name;
        try {
            String secret = deviceSecret(prefs(ctx), false);
            if (secret != null) return nameInDashboard(dashboard(secret, true), binding, reference);
        } catch (HttpFailure failure) {
            if (failure.unlinked) return "";
        } catch (Exception unavailable) { /* Offline: use only a previously matched profile. */ }
        return name;
    }

    private static String nameInDashboard(JSONObject data, String binding, String reference) {
        JSONObject child = data == null ? null : GuardianHome.childForReference(data.optJSONArray("children"), binding, reference);
        return child == null ? "" : child.optString("name", "").trim();
    }

    static void setStop(Context context, String binding, String childId, Double lat, Double lon, String label, Callback done) {
        Context ctx = context.getApplicationContext();
        HOME.execute(() -> {
            boolean saved = false;
            try {
                if (configured() && !binding.isEmpty() && binding.equals(bindingId(ctx))) {
                    String secret = deviceSecret(prefs(ctx), false);
                    if (secret != null) {
                        JSONObject body = new JSONObject().put("action", "stop").put("deviceSecret", secret)
                                .put("childId", childId).put("label", label)
                                .put("lat", lat == null ? JSONObject.NULL : lat)
                                .put("lon", lon == null ? JSONObject.NULL : lon);
                        saved = post(DEVICE_ENDPOINT, body).optBoolean("ok");
                    }
                }
            } catch (Exception unavailable) { /* Keep the draft until the guardian can retry. */ }
            complete(done, saved);
        });
    }

    static void onNewToken(Context context, String ignoredToken) {
        if (!configured()) return;
        Context ctx = context.getApplicationContext();
        SharedPreferences prefs = prefs(ctx);
        // The FCM service can stop as soon as its callback returns. Hand this work to the OS first.
        // The job reads the latest SDK token so an older callback cannot restore a stale token.
        if (isLinked(ctx) || prefs.getBoolean("recover", false) || prefs.getBoolean("revoking", false)) {
            schedule(ctx);
        }
    }

    static void unlink(Context context, Callback done) {
        Context ctx = context.getApplicationContext();
        if (!configured()) { complete(done, false); return; }
        SharedPreferences prefs = prefs(ctx);
        synchronized (prefs) {
            if (!prefs.edit().putBoolean("revoking", true).remove("binding").commit()) {
                complete(done, false);
                return;
            }
        }
        RideHistory.clear(ctx);
        GuardianHome.clear(ctx);
        WORK.execute(() -> {
            boolean retry = synchronize(ctx);
            if (retry) schedule(ctx);
            complete(done, !retry && !prefs(ctx).getBoolean("revoking", false));
        });
    }

    static void syncJob(Context context, SyncCallback done) {
        Context ctx = context.getApplicationContext();
        WORK.execute(() -> {
            boolean retry = configured() && synchronize(ctx);
            MAIN.post(() -> done.complete(retry));
        });
    }

    /** True when the OS should retry after a temporary failure. */
    private static boolean synchronize(Context ctx) {
        SharedPreferences prefs = prefs(ctx);
        boolean revoking = prefs.getBoolean("revoking", false);
        String binding = bindingId(ctx);
        if (!revoking && binding.isEmpty() && !needsRestore(ctx)) return false;
        try {
            String secret = deviceSecret(prefs, false);
            if (secret == null) {
                RideHistory.clear(ctx);
                GuardianHome.clear(ctx);
                prefs.edit().remove("revoking").remove("recover").remove("binding").apply();
                return false;
            }
            JSONObject body = new JSONObject().put("deviceSecret", secret);
            if (revoking) {
                post(DEVICE_ENDPOINT, body.put("action", "revoke"));
                FirebaseMessaging.getInstance().setAutoInitEnabled(false);
                // Remove the SDK token before allowing a different school account to reuse this installation.
                Tasks.await(FirebaseMessaging.getInstance().deleteToken(), 20, TimeUnit.SECONDS);
                prefs.edit().remove("secret").remove("revoking").remove("binding").remove("recover").apply();
            } else {
                if (binding.isEmpty()) {
                    // Recover the original installation even if Firebase is offline or has rotated its token.
                    storeBinding(prefs, post(DEVICE_ENDPOINT, new JSONObject().put("action", "resume")
                            .put("deviceSecret", secret)));
                    binding = bindingId(ctx);
                }
                String lang = prefs.getString("lang", normalizeLang(Locale.getDefault().getLanguage()));
                storeBinding(prefs, post(DEVICE_ENDPOINT, body.put("action", "refresh").put("token", currentToken()).put("lang", lang)));
                FirebaseMessaging.getInstance().setAutoInitEnabled(true);
            }
            return false;
        } catch (HttpFailure failure) {
            if (failure.unlinked && !revoking) {
                clearUnlinked(ctx, binding);
                return false;
            }
            return !failure.unlinked;
        } catch (Exception transientFailure) {
            return true;
        }
    }

    private static void clearUnlinked(Context ctx, String expectedBinding) {
        SharedPreferences prefs = prefs(ctx);
        synchronized (prefs) {
            if (prefs.getBoolean("revoking", false) || !expectedBinding.equals(bindingId(ctx))) return;
            RideHistory.clear(ctx);
            GuardianHome.clear(ctx);
            prefs.edit().remove("binding").remove("secret").remove("recover").commit();
        }
    }

    static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences("schooltap_guardian_device_v1", Context.MODE_PRIVATE);
    }
    private static String normalizeLang(String lang) { return "ko".equals(lang) ? "ko" : "en"; }
    private static String currentToken() throws Exception {
        return Tasks.await(FirebaseMessaging.getInstance().getToken(), 20, TimeUnit.SECONDS);
    }
    private static void complete(Callback done, boolean success) {
        if (done != null) MAIN.post(() -> done.complete(success));
    }
    private static void storeBinding(SharedPreferences prefs, JSONObject result) throws Exception {
        String id = result.getString("binding_id");
        if (!id.matches("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")) {
            throw new IOException("Invalid device registration");
        }
        synchronized (prefs) {
            if (prefs.getBoolean("revoking", false) ||
                    !prefs.edit().putString("binding", id).remove("recover").commit()) {
                throw new IOException("Could not save device registration");
            }
        }
    }

    private static void schedule(Context ctx) {
        JobScheduler scheduler = ctx.getSystemService(JobScheduler.class);
        if (scheduler == null || scheduler.getPendingJob(JOB_ID) != null) return;
        scheduler.schedule(new JobInfo.Builder(JOB_ID, new ComponentName(ctx, GuardianLinkSyncService.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setMinimumLatency(10000L)
                .setBackoffCriteria(30000L, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
                .build());
    }

    private static final class HttpFailure extends IOException {
        final int status;
        final boolean unlinked;
        HttpFailure(int status, String code) {
            super("Device registration rejected");
            this.status = status;
            this.unlinked = status == 403 && "device_unlinked".equals(code);
        }
        boolean transientError() { return status == 408 || status == 429 || status >= 500; }
    }
    private static JSONObject post(String endpoint, JSONObject payload) throws Exception {
        return post(endpoint, payload, 2048, false);
    }

    private static JSONObject dashboard(String secret, boolean notificationLookup) throws Exception {
        JSONObject body = new JSONObject().put("action", "dashboard").put("deviceSecret", secret);
        return post(DEVICE_ENDPOINT, body, 1024 * 1024, notificationLookup);
    }

    private static JSONObject post(String endpoint, JSONObject payload, int limit, boolean notificationLookup) throws Exception {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(endpoint).openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(notificationLookup ? 1500 : 10000);
            connection.setReadTimeout(notificationLookup ? 2000 : 15000);
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setUseCaches(false);
            connection.setRequestProperty("Content-Type", "application/json");
            if (!notificationLookup && "dashboard".equals(payload.optString("action"))) {
                connection.setRequestProperty("X-SchoolTap-GPS", "1");
            }
            byte[] data = payload.toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(data.length);
            try (OutputStream out = connection.getOutputStream()) { out.write(data); }
            int status = connection.getResponseCode();
            if (status != 200) {
                String code = "";
                if (status == 403) {
                    try (InputStream in = connection.getErrorStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                        byte[] chunk = new byte[256];
                        int n;
                        while (in != null && out.size() <= 2048 && (n = in.read(chunk)) != -1) out.write(chunk, 0, n);
                        if (out.size() <= 2048) code = new JSONObject(out.toString("UTF-8")).optString("code");
                    } catch (Exception ignored) { /* Unrecognized responses cannot revoke an installation. */ }
                }
                throw new HttpFailure(status, code);
            }
            try (InputStream in = connection.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] chunk = new byte[256];
                int size;
                while ((size = in.read(chunk)) != -1) {
                    if (out.size() + size > limit) throw new IOException("Unexpected device response");
                    out.write(chunk, 0, size);
                }
                JSONObject result = new JSONObject(out.toString("UTF-8"));
                if (!result.optBoolean("ok")) throw new IOException("Device request not accepted");
                return result;
            }
        } finally {
            connection.disconnect();
        }
    }

    /** The server sees the random capability over TLS; disk stores only its Keystore-encrypted form. */
    private static String deviceSecret(SharedPreferences prefs, boolean create) throws Exception {
        String sealed = prefs.getString("secret", "");
        if (sealed.isEmpty() && !create) return null;
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        SecretKey key = (SecretKey) keyStore.getKey(KEY_ALIAS, null);
        if (key == null) {
            if (!sealed.isEmpty()) throw new GeneralSecurityException("Device storage key unavailable");
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            key = generator.generateKey();
        }
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        if (!sealed.isEmpty()) {
            String[] fields = sealed.split(":", 2);
            if (fields.length != 2) throw new GeneralSecurityException("Device storage unavailable");
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, Base64.decode(fields[0], URL64)));
            return Base64.encodeToString(cipher.doFinal(Base64.decode(fields[1], URL64)), URL64);
        }
        byte[] capability = new byte[32];
        new SecureRandom().nextBytes(capability);
        try {
            cipher.init(Cipher.ENCRYPT_MODE, key);
            String value = Base64.encodeToString(cipher.getIV(), URL64) + ":"
                    + Base64.encodeToString(cipher.doFinal(capability), URL64);
            if (!prefs.edit().putString("secret", value).commit()) throw new IOException("Device storage unavailable");
            return Base64.encodeToString(capability, URL64);
        } finally {
            Arrays.fill(capability, (byte) 0);
        }
    }
}
