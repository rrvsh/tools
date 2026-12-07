package sh.rrvsh.lifeevents;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.provider.Settings;
import android.util.Log;
import android.widget.Toast;

import java.io.File;

final class UpdateInstaller {
    private static final String LOG_TAG = "LifeEventsUpdate";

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
            Intent install = new Intent(Intent.ACTION_INSTALL_PACKAGE)
                .setDataAndType(
                    UpdateApkProvider.uri(),
                    "application/vnd.android.package-archive"
                )
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            activity.startActivity(install);
        } catch (Exception error) {
            Log.e(LOG_TAG, "Could not launch the Android package installer", error);
            Toast.makeText(activity, R.string.update_install_failed, Toast.LENGTH_LONG).show();
        }
    }

    private UpdateInstaller() {
    }
}
