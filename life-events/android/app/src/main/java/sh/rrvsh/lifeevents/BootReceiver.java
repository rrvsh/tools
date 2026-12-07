package sh.rrvsh.lifeevents;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public final class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        QuickCapture.show(context);
        SyncJobService.schedule(context);
    }
}
