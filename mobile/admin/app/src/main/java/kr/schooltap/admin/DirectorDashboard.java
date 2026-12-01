package kr.schooltap.admin;

import android.app.AlertDialog;
import android.text.InputFilter;
import android.text.InputType;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.view.View;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.text.DateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.UUID;

final class DirectorDashboard {
    private final MainActivity app;
    private String draftName = "";
    private String draftStop = "";
    private String draftVehicle = "BUS-01";
    private String requestId;

    DirectorDashboard(MainActivity app) { this.app = app; }

    void render(JSONObject dashboard) {
        JSONArray students = dashboard.optJSONArray("students");
        JSONArray rides = dashboard.optJSONArray("rides");
        app.directorHeading(R.string.director_roster_count, students.length());
        app.directorButton(R.string.director_add, true, this::addStudent);
        app.directorButton(R.string.director_roster, false, () -> chooseStudent(students, false));
        app.directorButton(R.string.guardian, false, () -> chooseStudent(students, true));
        app.directorButton(R.string.director_history, false, () -> showRides(rides));
        app.directorButton(R.string.director_vehicle_code, false, this::chooseVehicleCode);
        app.directorButton(R.string.director_reader, false, () -> app.openDirectorReader(dashboard, false));
        app.directorButton(R.string.director_share_reader, false, () -> app.openDirectorReader(dashboard, true));
    }

    void clearDraft() {
        draftName = "";
        draftStop = "";
        draftVehicle = "BUS-01";
        requestId = null;
    }

    private LinearLayout form() {
        LinearLayout fields = new LinearLayout(app);
        fields.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(20 * app.getResources().getDisplayMetrics().density);
        fields.setPadding(padding, padding / 2, padding, 0);
        return fields;
    }

    private EditText field(LinearLayout form, int hint, String value, int limit) {
        EditText input = new EditText(app);
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS);
        input.setSaveEnabled(false);
        input.setHint(hint);
        input.setText(value);
        input.setFilters(new InputFilter[]{ new InputFilter.LengthFilter(limit) });
        form.addView(input);
        return input;
    }

    private String busLabel(String vehicle) {
        if ("BUS-02".equals(vehicle)) return app.getString(R.string.bus_two);
        if ("BUS-01".equals(vehicle)) return app.getString(R.string.bus_one);
        return vehicle;
    }

    private String[] buses() {
        return new String[]{busLabel("BUS-01"), busLabel("BUS-02")};
    }

    private void chooseVehicleCode() {
        new AlertDialog.Builder(app).setTitle(R.string.director_vehicle_code)
                .setItems(buses(), (dialog, index) -> app.directorRequest("director_vehicle_code",
                        MainActivity.fields("vehicle_id", index == 0 ? "BUS-01" : "BUS-02")))
                .setNegativeButton(R.string.cancel, null).show();
    }

    private void changeVehicle(JSONObject student) {
        String previous = student.optString("vehicle_id", "BUS-01");
        new AlertDialog.Builder(app).setTitle(R.string.director_change_bus)
                .setSingleChoiceItems(buses(), "BUS-02".equals(previous) ? 1 : 0, (dialog, index) -> {
                    String selected = index == 0 ? "BUS-01" : "BUS-02";
                    dialog.dismiss();
                    if (!selected.equals(previous)) app.directorRequest("director_set_vehicle",
                            MainActivity.fields("student_id",student.optString("id"),"vehicle_id",selected,"previous_vehicle",previous));
                }).setNegativeButton(R.string.cancel, null).show();
    }

    private void addStudent() {
        LinearLayout form = form();
        EditText name = field(form, R.string.director_name, draftName, 60);
        EditText stop = field(form, R.string.director_stop, draftStop, 80);
        RadioGroup vehicles = new RadioGroup(app);
        vehicles.setOrientation(LinearLayout.HORIZONTAL);
        vehicles.setContentDescription(app.getString(R.string.director_bus));
        for (String id : new String[]{"BUS-01","BUS-02"}) {
            RadioButton bus = new RadioButton(app);
            bus.setId(View.generateViewId());
            bus.setText(busLabel(id));
            bus.setTag(id);
            vehicles.addView(bus);
            if (id.equals(draftVehicle)) vehicles.check(bus.getId());
        }
        form.addView(vehicles);
        AlertDialog dialog = new AlertDialog.Builder(app).setTitle(R.string.director_add)
                .setView(form).setNegativeButton(R.string.cancel, null)
                .setPositiveButton(R.string.assign, null).show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
            String newName = name.getText().toString().trim();
            String newStop = stop.getText().toString().trim();
            if (newName.isEmpty()) {
                name.setError(app.getString(R.string.director_name));
                return;
            }
            String vehicle = (String) vehicles.findViewById(vehicles.getCheckedRadioButtonId()).getTag();
            if (requestId == null || !newName.equals(draftName) || !newStop.equals(draftStop) || !vehicle.equals(draftVehicle))
                requestId = UUID.randomUUID().toString();
            draftName = newName;
            draftStop = newStop;
            draftVehicle = vehicle;
            dialog.dismiss();
            app.directorRequest("director_add_student",
                    MainActivity.fields("name", newName, "stop", newStop, "request_id", requestId, "vehicle_id", vehicle));
        });
    }

    private String studentLabel(JSONObject student) {
        String name = student.optString("name");
        String stop = student.optString("stop");
        String vehicle = student.optString("vehicle_id", "BUS-01");
        return (stop.isEmpty() ? name : name + " · " + stop) + " · " + busLabel(vehicle);
    }

    private void chooseStudent(JSONArray students, boolean issueCode) {
        AlertDialog.Builder dialog = new AlertDialog.Builder(app)
                .setTitle(issueCode ? R.string.director_select_guardian : R.string.director_roster);
        if (students.length() == 0) {
            dialog.setMessage(R.string.director_empty).setNegativeButton(R.string.close, null)
                    .setPositiveButton(R.string.director_add, (d,w) -> addStudent()).show();
            return;
        }
        String[] labels = new String[students.length()];
        for (int i = 0; i < labels.length; i++) {
            JSONObject student = students.optJSONObject(i);
            labels[i] = studentLabel(student);
            if (!issueCode) labels[i] += "\n" + app.getString(student.optBoolean("tagged") ? R.string.tag_yes : R.string.tag_no);
        }
        dialog.setItems(labels, (d,i) -> {
            JSONObject student = students.optJSONObject(i);
            if (issueCode) confirmGuardian(student);
            else studentOptions(student);
        }).setNegativeButton(R.string.close, null).show();
    }

    private void studentOptions(JSONObject student) {
        boolean hasTag = student.optBoolean("tagged");
        AlertDialog.Builder dialog = new AlertDialog.Builder(app).setTitle(studentLabel(student))
                .setNegativeButton(R.string.close, null);
        String[] items = {app.getString(hasTag ? R.string.director_scan_replacement : R.string.director_scan),
                app.getString(hasTag ? R.string.director_uid_replacement : R.string.director_uid),
                app.getString(R.string.guardian), app.getString(R.string.director_change_bus)};
        dialog.setItems(items, (d,i) -> {
            if (i == 0) app.startScan(student);
            if (i == 1) typeUid(student);
            if (i == 2) confirmGuardian(student);
            if (i == 3) changeVehicle(student);
        }).show();
    }

    private void confirmGuardian(JSONObject student) {
        new AlertDialog.Builder(app).setTitle(R.string.guardian)
                .setMessage(app.getString(R.string.director_guardian_for, studentLabel(student)))
                .setNegativeButton(R.string.cancel, null)
                .setPositiveButton(R.string.director_issue, (d,w) ->
                        app.directorRequest("director_guardian_code", MainActivity.fields("student_id", student.optString("id"))))
                .show();
    }

    private void typeUid(JSONObject student) {
        LinearLayout form = form();
        EditText entry = field(form, R.string.director_uid_hint, "", 32);
        entry.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS |
                InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        AlertDialog dialog = new AlertDialog.Builder(app).setTitle(studentLabel(student)).setView(form)
                .setNegativeButton(R.string.cancel, null).setPositiveButton(R.string.assign, null).show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
            String uid = entry.getText().toString().replaceAll("[-:\\s]", "").toUpperCase(Locale.ROOT);
            if (!uid.matches("(?:[0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})")) {
                entry.setError(app.getString(R.string.director_uid_invalid));
                return;
            }
            dialog.dismiss();
            confirmBind(student, uid);
        });
    }

    void confirmBind(JSONObject student, String uid) {
        boolean replace = student.optBoolean("tagged");
        new AlertDialog.Builder(app)
                .setMessage(app.getString(replace ? R.string.director_replace_confirm : R.string.tag_confirm,
                        uid, studentLabel(student)))
                .setNegativeButton(R.string.cancel, null)
                .setPositiveButton(replace ? R.string.director_replace : R.string.assign, (d,w) -> {
                    JSONObject fields = MainActivity.fields("student_id", student.optString("id"), "uid", uid);
                    try { fields.put("replace", replace); }
                    catch (JSONException e) { throw new IllegalArgumentException(e); }
                    app.directorRequest("director_bind_tag", fields);
                }).show();
    }

    private void showRides(JSONArray rides) {
        AlertDialog.Builder dialog = new AlertDialog.Builder(app).setTitle(R.string.director_history)
                .setPositiveButton(R.string.close, null);
        if (rides.length() == 0) dialog.setMessage(R.string.director_no_rides);
        else {
            String[] rows = new String[rides.length()];
            DateFormat format = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT);
            for (int i = 0; i < rows.length; i++) {
                JSONObject ride = rides.optJSONObject(i);
                String event = ride.optString("event_type");
                String label = "BOARD".equals(event) ? app.getString(R.string.director_board) :
                        "ALIGHT".equals(event) ? app.getString(R.string.director_alight) : event;
                String vehicle = ride.optString("vehicle_id");
                rows[i] = ride.optString("student_name") + " · " + label
                        + (vehicle.isEmpty() ? "" : " · " + busLabel(vehicle)) + "\n" +
                        format.format(new Date(ride.optLong("tagged_at_ms")));
            }
            dialog.setItems(rows, null);
        }
        dialog.show();
    }
}
