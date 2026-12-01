package kr.schooltap.admin;

import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;

final class AdminApi {
    private static final String BASE = "https://vhwdxgpnubmieytjuaaw.supabase.co/functions/v1/";

    // Public project key used by the gateway. The director credential is checked independently.
    private static final String FLEET_GATEWAY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZod2R4Z3BudWJtaWV5dGp1YWF3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTUzMzk5MTQsImV4cCI6MjExMDkxNTkxNH0.5conS22L5XaFFqQA-9l51sCytNBKt9iGswNePRq2Gnw";

    static final class Result {
        final int status;
        final JSONObject data;
        final int retryAfterSeconds;

        Result(int status, JSONObject data, int retryAfterSeconds) {
            this.status = status;
            this.data = data;
            this.retryAfterSeconds = retryAfterSeconds;
        }
    }

    static Result activate(String code, String deviceSecret, boolean headquarters) throws Exception {
        JSONObject body = new JSONObject().put("action", "activate_admin").put("code", code)
                .put("deviceSecret", deviceSecret);
        return call(headquarters ? "hq-owner" : "pilot-short-code", null, body);
    }

    static Result director(String credential, String action, JSONObject fields) throws Exception {
        JSONObject body = fields == null ? new JSONObject() : fields;
        boolean fleet = "director_dashboard".equals(action) || "director_set_vehicle".equals(action)
                || "director_add_student".equals(action) || "director_vehicle_code".equals(action);
        return call(fleet ? "academy-fleet" : "hq-owner", credential, body.put("action", action));
    }

    static Result post(String credential, String action, String uid) throws Exception {
        JSONObject body = new JSONObject().put("action", action);
        if (uid != null) body.put("uid", uid);
        boolean issuing = "issue_guardian".equals(action) || "issue_vehicle".equals(action);
        if (issuing) body.put("code_format", "short4");
        return call(issuing ? "pilot-short-code" : "guardian-pilot-admin", credential, body);
    }

    private static Result call(String endpoint, String credential, JSONObject body) throws Exception {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(BASE + endpoint).openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(18000);
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            if ("academy-fleet".equals(endpoint)) {
                connection.setRequestProperty("apikey", FLEET_GATEWAY);
                connection.setRequestProperty("Authorization", "Bearer " + FLEET_GATEWAY);
                connection.setRequestProperty("X-SchoolTap-Director", credential);
            } else if (credential != null) {
                connection.setRequestProperty("Authorization", "Bearer " + credential);
            }
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setRequestProperty("Accept", "application/json");
            byte[] encoded = body.toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(encoded.length);
            try (OutputStream out = connection.getOutputStream()) { out.write(encoded); }
            int status = connection.getResponseCode();
            if (status == 429) return new Result(status, null, retryAfter(connection));
            if (status < 200 || status >= 300) return new Result(status, null, 0);
            return new Result(status, readObject(connection.getInputStream()), 0);
        } finally {
            connection.disconnect();
        }
    }

    private static int retryAfter(HttpsURLConnection connection) {
        long seconds = connection.getHeaderFieldInt("Retry-After", 0);
        if (seconds <= 0) {
            long retryDate = connection.getHeaderFieldDate("Retry-After", 0);
            long base = connection.getHeaderFieldDate("Date", System.currentTimeMillis());
            if (retryDate > base) seconds = (retryDate - base + 999) / 1000;
        }
        try {
            JSONObject error = readObject(connection.getErrorStream());
            if (error != null) seconds = Math.max(seconds, error.optLong("retry_after_seconds", 0));
        } catch (Exception ignored) {
            // Proxies can return HTML for a 429. Keep the status and any retry header.
        }
        return seconds > 0 && seconds <= Integer.MAX_VALUE ? (int) seconds : 0;
    }

    private static JSONObject readObject(InputStream stream) throws Exception {
        if (stream == null) return null;
        try (InputStream in = stream) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] chunk = new byte[1024];
            int count;
            while ((count = in.read(chunk)) != -1) {
                if (out.size() + count > 1024 * 1024) throw new IOException("Response exceeds size limit");
                out.write(chunk, 0, count);
            }
            return new JSONObject(out.toString("UTF-8"));
        }
    }
}
