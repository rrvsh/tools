package sh.rrvsh.lifeevents;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public final class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) {
            UpdateJobService.clearPending(context);
        }
        QuickCapture.show(context);
        SyncJobService.schedule(context);
        UpdateJobService.schedule(context);
        UpdateJobService.checkNow(context);
    }
}
