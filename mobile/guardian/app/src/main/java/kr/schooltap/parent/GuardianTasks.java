package kr.schooltap.parent;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.util.UUID;

/** The paper checklist's phone-local counterpart, private to one binding and child. */
final class GuardianTasks {
    private GuardianTasks() {}
    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("schooltap_guardian_tasks_v1", Context.MODE_PRIVATE);
    }
    static void clear(Context context) { prefs(context).edit().clear().apply(); }

    static JSONArray list(Context context, String binding, String child) {
        SharedPreferences saved = prefs(context);
        if (binding.isEmpty() || child.isEmpty() || !binding.equals(saved.getString("binding","")) ||
                !binding.equals(GuardianLink.bindingId(context))) return new JSONArray();
        try { return new JSONArray(saved.getString("child/" + child, "[]")); }
        catch (JSONException unreadable) { return new JSONArray(); }
    }

    static boolean change(Context context, String binding, String child, Uri action) {
        if (child.isEmpty() || !child.equals(action.getQueryParameter("child")) ||
                binding.isEmpty() || !binding.equals(GuardianLink.bindingId(context))) return false;
        JSONArray rows = list(context,binding,child);
        try {
            if ("task-add".equals(action.getHost())) {
                String lines = action.getQueryParameter("text");
                if (lines == null || lines.length()>15000) return false;
                int previous = rows.length();
                for (String line : lines.split("\\r\\n|\\r|\\n")) {
                    String text = line.trim();
                    if (text.isEmpty()) continue;
                    if (text.codePointCount(0,text.length())>120 || rows.length()>=60) return false;
                    rows.put(new JSONObject().put("id",UUID.randomUUID().toString()).put("text",text).put("done",false));
                }
                if (previous == rows.length()) return false;
            } else {
                int index = -1;
                for (int i=0; i<rows.length(); i++)
                    if (rows.getJSONObject(i).getString("id").equals(action.getQueryParameter("id"))) { index=i; break; }
                if (index<0) return false;
                if ("task-remove".equals(action.getHost())) rows.remove(index);
                else if ("task-set".equals(action.getHost())) {
                    String done = action.getQueryParameter("done");
                    if (!"1".equals(done) && !"0".equals(done)) return false;
                    rows.getJSONObject(index).put("done","1".equals(done));
                } else return false;
            }
        } catch (JSONException invalid) { return false; }
        SharedPreferences saved = prefs(context);
        SharedPreferences.Editor editor = saved.edit();
        if (!binding.equals(saved.getString("binding",""))) editor.clear();
        editor.putString("binding",binding).putString("child/" + child,rows.toString()).apply();
        return true;
    }
}
