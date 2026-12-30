package sh.rrv.trainvoice;

import android.app.*;
import android.content.Context;
import android.content.Intent;
import android.os.*;

public final class CallService extends Service {
    static final int READY = 1, STOP = 2, FAILED = 3;
    private static final String CHANNEL = "calls";
    private ResultReceiver owner;
    private PowerManager.WakeLock wake;

    static boolean notificationsEnabled(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
        if (channel == null) {
            channel = new NotificationChannel(CHANNEL, "Calls", NotificationManager.IMPORTANCE_LOW);
            manager.createNotificationChannel(channel);
        }
        return manager.areNotificationsEnabled() && channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || "stop".equals(intent.getAction())) {
            finish(STOP);
            return START_NOT_STICKY;
        }
        owner = intent.getParcelableExtra("owner");
        try {
            if (owner == null || !notificationsEnabled(this)) {
                finish(FAILED);
                return START_NOT_STICKY;
            }
            PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
            PendingIntent stop = PendingIntent.getService(this, 0, new Intent(this, CallService.class).setAction("stop"), PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder notification = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("Train voice call").setContentText("Tap to return to the call")
                .setCategory(Notification.CATEGORY_CALL).setOngoing(true).setContentIntent(open).setDeleteIntent(stop)
                .addAction(new Notification.Action.Builder(null, "Stop", stop).build());
            if (Build.VERSION.SDK_INT >= 31) notification.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
            startForeground(1, notification.build());
            // A foreground notification alone does not keep the CPU running for WebRTC or the relay lease.
            wake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "TrainVoice:call");
            wake.acquire();
            owner.send(READY, null);
        } catch (RuntimeException unavailable) {
            finish(FAILED);
        }
        return START_NOT_STICKY;
    }

    private void finish(int reason) {
        if (owner != null) owner.send(reason, null);
        owner = null;
        stopSelf();
    }

    @Override public void onDestroy() {
        if (owner != null) owner.send(FAILED, null);
        if (wake != null && wake.isHeld()) wake.release();
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }
}
