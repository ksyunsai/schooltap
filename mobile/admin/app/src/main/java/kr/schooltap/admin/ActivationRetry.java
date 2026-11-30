package kr.schooltap.admin;

/** Elapsed-realtime deadlines for the two independent code endpoints. */
final class ActivationRetry {
    private final long[] serverUntil = new long[2];
    private String rejectedCode;
    private boolean rejectedInPilot;
    private long duplicateUntil;

    void restore(long[] deadlines) {
        if (deadlines != null && deadlines.length == 2)
            System.arraycopy(deadlines, 0, serverUntil, 0, 2);
    }

    long[] deadlines() {
        return serverUntil.clone();
    }

    void limit(boolean pilot, int seconds, long now) {
        if (seconds > 0) serverUntil[pilot ? 1 : 0] = now + seconds * 1000L;
    }

    long serverWait(boolean pilot, long now) {
        return Math.max(0, serverUntil[pilot ? 1 : 0] - now);
    }

    void reject(boolean pilot, String compact, long now) {
        rejectedCode = compact;
        rejectedInPilot = pilot;
        duplicateUntil = now + 10_000;
    }

    long duplicateWait(boolean pilot, String compact, long now) {
        if (now >= duplicateUntil) rejectedCode = null;
        return pilot == rejectedInPilot && compact.equals(rejectedCode)
                ? duplicateUntil - now : 0;
    }
}
