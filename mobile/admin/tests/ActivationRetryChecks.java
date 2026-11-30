package kr.schooltap.admin;

/** Run with javac and java -ea, without a phone or a real activation request. */
public final class ActivationRetryChecks {
    public static void main(String[] args) {
        ActivationRetry state = new ActivationRetry();
        long now = 100_000;
        state.reject(true, "A6K9", now);
        assert state.duplicateWait(true, "A6K9", now + 300) > 0;
        assert state.duplicateWait(true, "A6K8", now + 300) == 0;
        assert state.duplicateWait(false, "A6K9", now + 300) == 0;
        assert state.serverWait(true, now + 300) == 0;
        assert state.duplicateWait(true, "A6K9", now + 10_000) == 0;

        state.limit(true, 12, now);
        assert state.serverWait(true, now + 1000) == 11_000;
        assert state.serverWait(false, now + 1000) == 0;
        state.limit(false, 3, now);
        ActivationRetry recreated = new ActivationRetry();
        recreated.restore(state.deadlines());
        assert recreated.serverWait(true, now + 4000) == 8000;
        assert recreated.serverWait(false, now + 4000) == 0;
        assert recreated.serverWait(true, now + 12_000) == 0;
    }
}
