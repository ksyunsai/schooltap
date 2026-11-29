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
    private static final String ENDPOINT = "https://vhwdxgpnubmieytjuaaw.supabase.co/functions/v1/guardian-pilot-admin";

    static final class Result {
        final int status;
        final JSONObject data;

        Result(int status, JSONObject data) {
            this.status = status;
            this.data = data;
        }
    }

    static Result post(String credential, String action, String uid) throws Exception {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(ENDPOINT).openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(18000);
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Authorization", "Bearer " + credential);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setRequestProperty("Accept", "application/json");
            JSONObject body = new JSONObject().put("action", action);
            if (uid != null) body.put("uid", uid);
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
