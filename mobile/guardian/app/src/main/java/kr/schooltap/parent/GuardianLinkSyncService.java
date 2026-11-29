package kr.schooltap.parent;

import android.app.job.JobParameters;
import android.app.job.JobService;

/** Runs only when a previous registration update could not reach the school. */
public final class GuardianLinkSyncService extends JobService {
    private JobParameters running;

    @Override public boolean onStartJob(JobParameters params) {
        running = params;
        GuardianLink.syncJob(this, retry -> {
            if (running == params) {
                running = null;
                jobFinished(params, retry);
            }
        });
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) {
        running = null;
        return true;
    }
}
