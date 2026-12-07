package sh.rrvsh.lifeevents;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.util.Log;
import android.widget.Toast;

public final class InstallResultReceiver extends BroadcastReceiver {
    static final String ACTION_INSTALL_RESULT = "sh.rrvsh.lifeevents.INSTALL_RESULT";
    private static final String LOG_TAG = "LifeEventsUpdate";

    @Override
    @SuppressWarnings("deprecation")
    public void onReceive(Context context, Intent intent) {
        if (!ACTION_INSTALL_RESULT.equals(intent.getAction())) {
            return;
        }
        int status = intent.getIntExtra(
            PackageInstaller.EXTRA_STATUS,
            PackageInstaller.STATUS_FAILURE
        );
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirmation = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (confirmation != null) {
                confirmation.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(confirmation);
            }
            return;
        }
        if (status == PackageInstaller.STATUS_SUCCESS) {
            UpdateJobService.clearPending(context);
            return;
        }
        Log.e(
            LOG_TAG,
            "Android update failed: " + intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        );
        Toast.makeText(context, R.string.update_install_failed, Toast.LENGTH_LONG).show();
    }
}
