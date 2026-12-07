package sh.rrvsh.lifeevents;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.net.Uri;
import android.provider.Settings;
import android.widget.Toast;

import java.io.File;
import java.io.FileInputStream;
import java.io.OutputStream;

final class UpdateInstaller {
    static void install(Activity activity) {
        if (!activity.getPackageManager().canRequestPackageInstalls()) {
            Intent settings = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + activity.getPackageName())
            );
            activity.startActivity(settings);
            Toast.makeText(activity, R.string.allow_updates, Toast.LENGTH_LONG).show();
            return;
        }
        File apk = UpdateJobService.pendingApk(activity);
        String expectedHash = activity.getSharedPreferences("updates", Activity.MODE_PRIVATE)
            .getString("sha256", "");
        try {
            if (!apk.isFile() || !expectedHash.equals(UpdateJobService.fileHash(apk))) {
                throw new IllegalStateException("downloaded update is unavailable");
            }
            PackageInstaller installer = activity.getPackageManager().getPackageInstaller();
            PackageInstaller.SessionParams parameters = new PackageInstaller.SessionParams(
                PackageInstaller.SessionParams.MODE_FULL_INSTALL
            );
            parameters.setAppPackageName(activity.getPackageName());
            int sessionId = installer.createSession(parameters);
            try (PackageInstaller.Session session = installer.openSession(sessionId);
                 FileInputStream input = new FileInputStream(apk);
                 OutputStream output = session.openWrite("base.apk", 0, apk.length())) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    output.write(buffer, 0, read);
                }
                session.fsync(output);
                Intent result = new Intent(activity, InstallResultReceiver.class)
                    .setAction(InstallResultReceiver.ACTION_INSTALL_RESULT);
                PendingIntent callback = PendingIntent.getBroadcast(
                    activity,
                    sessionId,
                    result,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE
                );
                session.commit(callback.getIntentSender());
            }
            Toast.makeText(activity, R.string.installing_update, Toast.LENGTH_SHORT).show();
        } catch (Exception error) {
            Toast.makeText(activity, R.string.update_install_failed, Toast.LENGTH_LONG).show();
        }
    }

    private UpdateInstaller() {
    }
}
