package kr.schooltap.parent;

import android.annotation.SuppressLint;
import android.content.Context;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import java.util.concurrent.TimeUnit;

/** One foreground fix, requested only when a guardian selects "Use my current location". */
final class StopLocation implements LocationListener {
    interface Callback { void result(Location location); }

    private final LocationManager manager;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable timeout = () -> finish(null);
    private Callback callback;

    StopLocation(Context context) { manager = context.getSystemService(LocationManager.class); }

    @SuppressLint("MissingPermission")
    void start(Callback target) {
        cancel();
        callback = target;
        boolean requested = false;
        for (String provider : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
            try {
                if (!manager.isProviderEnabled(provider)) continue;
                Location last = manager.getLastKnownLocation(provider);
                if (acceptable(last)) { finish(last); return; }
                manager.requestLocationUpdates(provider, 0L, 0f, this, Looper.getMainLooper());
                requested = true;
            } catch (SecurityException | IllegalArgumentException unavailable) { /* Try the other provider. */ }
        }
        if (requested) handler.postDelayed(timeout, 20000L);
        else finish(null);
    }

    private static boolean acceptable(Location location) {
        if (location == null || !location.hasAccuracy() || location.getAccuracy() > 80f) return false;
        long age = TimeUnit.NANOSECONDS.toMillis(SystemClock.elapsedRealtimeNanos() - location.getElapsedRealtimeNanos());
        return age >= 0L && age <= 30000L;
    }

    @Override public void onLocationChanged(Location location) { if (acceptable(location)) finish(location); }
    @Override public void onProviderEnabled(String provider) {}
    @Override public void onProviderDisabled(String provider) {}
    @Override public void onStatusChanged(String provider, int status, Bundle extras) {}

    private void finish(Location location) {
        Callback target = callback;
        cancel();
        if (target != null) target.result(location);
    }

    void cancel() {
        handler.removeCallbacks(timeout);
        if (callback != null) {
            callback = null;
            try { manager.removeUpdates(this); } catch (SecurityException ignored) {}
        }
    }
}
