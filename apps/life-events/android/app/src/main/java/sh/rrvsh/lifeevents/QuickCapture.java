package sh.rrvsh.lifeevents;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

final class QuickCapture {
    static final String ACTION_CAPTURE = "sh.rrvsh.lifeevents.CAPTURE";
    static final String REMOTE_INPUT = "note";
    static final int NOTIFICATION_ID = 1;
    private static final String CHANNEL_ID = "quick-capture";

    static void show(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            context.getString(R.string.notification_channel),
            NotificationManager.IMPORTANCE_DEFAULT
        );
        channel.setDescription(context.getString(R.string.notification_description));
        channel.setSound(null, null);
        channel.enableVibration(false);
        manager.createNotificationChannel(channel);

        if (Build.VERSION.SDK_INT >= 33
                && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }

        Intent captureIntent = new Intent(context, CaptureReceiver.class).setAction(ACTION_CAPTURE);
        // RemoteInput writes its reply into the PendingIntent, so this one must stay mutable.
        PendingIntent capturePendingIntent = PendingIntent.getBroadcast(
            context,
            0,
            captureIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE
        );
        RemoteInput input = new RemoteInput.Builder(REMOTE_INPUT)
            .setLabel(context.getString(R.string.notification_reply))
            .build();
        Notification.Action action = new Notification.Action.Builder(
            null,
            context.getString(R.string.notification_reply),
            capturePendingIntent
        ).addRemoteInput(input).build();

        Intent appIntent = new Intent(context, MainActivity.class);
        PendingIntent appPendingIntent = PendingIntent.getActivity(
            context,
            0,
            appIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        Notification notification = new Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_capture)
            .setContentTitle(context.getString(R.string.notification_title))
            .setContentText(context.getString(R.string.notification_content))
            .setContentIntent(appPendingIntent)
            .addAction(action)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_REMINDER)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .build();
        manager.notify(NOTIFICATION_ID, notification);
    }
}
