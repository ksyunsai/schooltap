package kr.schooltap.parent;

import android.content.Context;
import android.content.Intent;
import android.os.Bundle;

public final class AlertActivity extends Screen {
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        String kind = getIntent().getStringExtra("event");
        String binding = getIntent().getStringExtra("binding");
        int[] copy = RideAlerts.copy(kind);
        if (copy == null || (!RideAlerts.SAMPLE.equals(kind)
                && (binding == null || binding.isEmpty() || !binding.equals(GuardianLink.bindingId(this))))) {
            home();
            return;
        }
        Context strings = RideAlerts.localized(this, getIntent().getStringExtra("lang"));
        screen(copy[0]);
        ((android.widget.TextView) findViewById(R.id.notice_title)).setText(strings.getText(copy[0]));
        addText(copy[1], 18, false, 14).setText(RideAlerts.body(strings, copy, getIntent().getStringExtra("child_name")));
        button(R.string.back_to_alerts, true, 28, view -> home());
    }

    private void home() {
        startActivity(new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP));
        finish();
    }
}
