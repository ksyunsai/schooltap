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

    static final class Result {
        final int status;
        final JSONObject data;

        Result(int status, JSONObject data) {
            this.status = status;
            this.data = data;
        }
    }

    static Result activate(String code, String deviceSecret, boolean headquarters) throws Exception {
        JSONObject body = new JSONObject().put("action", "activate_admin").put("code", code)
                .put("deviceSecret", deviceSecret);
        return call(headquarters ? "hq-owner" : "pilot-short-code", null, body);
    }

    static Result directorStatus(String credential) throws Exception {
        return call("hq-owner", credential, new JSONObject().put("action", "director_status"));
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
            if (credential != null) connection.setRequestProperty("Authorization", "Bearer " + credential);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setRequestProperty("Accept", "application/json");
            byte[] encoded = body.toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(encoded.length);
            try (OutputStream out = connection.getOutputStream()) { out.write(encoded); }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) return new Result(status, null);
            try (InputStream in = connection.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] chunk = new byte[1024];
                int count;
                while ((count = in.read(chunk)) != -1) {
                    if (out.size() + count > 8192) throw new IOException("Response exceeds size limit");
                    out.write(chunk, 0, count);
                }
                return new Result(status, new JSONObject(out.toString("UTF-8")));
            }
        } finally {
            connection.disconnect();
        }
    }
}
