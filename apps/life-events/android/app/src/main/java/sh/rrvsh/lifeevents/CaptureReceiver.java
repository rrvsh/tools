package sh.rrvsh.lifeevents;

import android.app.RemoteInput;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.widget.Toast;

public final class CaptureReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (!QuickCapture.ACTION_CAPTURE.equals(intent.getAction())) {
            return;
        }
        Bundle results = RemoteInput.getResultsFromIntent(intent);
        CharSequence value = results == null ? null : results.getCharSequence(QuickCapture.REMOTE_INPUT);
        String text = value == null ? "" : value.toString().trim();
        if (text.isEmpty()) {
            return;
        }
        try (EventStore store = new EventStore(context)) {
            store.captureNote(text);
            SyncJobService.schedule(context);
            Toast.makeText(context, R.string.captured, Toast.LENGTH_SHORT).show();
        } catch (Exception error) {
            Toast.makeText(context, R.string.capture_failed, Toast.LENGTH_LONG).show();
        }
        QuickCapture.show(context);
    }
}
