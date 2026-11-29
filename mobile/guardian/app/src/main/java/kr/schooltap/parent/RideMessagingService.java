package kr.schooltap.parent;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

public final class RideMessagingService extends FirebaseMessagingService {
    @Override public void onMessageReceived(RemoteMessage message) {
        RideAlerts.receive(this, message.getData());
    }

    @Override public void onNewToken(String token) {
        GuardianLink.onNewToken(getApplicationContext(), token);
    }
}
