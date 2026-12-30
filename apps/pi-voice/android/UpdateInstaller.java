package sh.rrv.trainvoice;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.provider.Settings;
import android.widget.Toast;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.function.BooleanSupplier;

final class UpdateInstaller {
    static void check(Activity activity, BooleanSupplier idle) {
        Toast.makeText(activity, "Checking for an update…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            try {
                boolean available = download(activity);
                activity.runOnUiThread(() -> {
                    if (!idle.getAsBoolean()) return;
                    if (!available) {
                        Toast.makeText(activity, "Train voice is up to date.", Toast.LENGTH_LONG).show();
                        return;
                    }
                    new AlertDialog.Builder(activity).setTitle("Train voice update ready")
                        .setMessage("Open the Android installer for this verified update?")
                        .setNegativeButton("Cancel", null)
                        .setPositiveButton("Install", (dialog, button) -> {
                            if (idle.getAsBoolean()) install(activity);
                        }).show();
                });
            } catch (Exception failure) {
                activity.runOnUiThread(() -> {
                    if (idle.getAsBoolean()) Toast.makeText(activity, "Could not download or verify the update.", Toast.LENGTH_LONG).show();
                });
            }
        }, "voice-update").start();
    }

    private static boolean download(Context context) throws Exception {
        JSONObject metadata = new JSONObject(UpdateDownload.metadata());
        Object code = metadata.get("versionCode");
        String hash = metadata.getString("sha256");
        if (!(code instanceof Integer || code instanceof Long) || !hash.matches("[a-fA-F0-9]{64}")) throw new IOException();
        long version = ((Number) code).longValue();
        PackageManager pm = context.getPackageManager();
        int flags = PackageManager.GET_SIGNING_CERTIFICATES;
        PackageInfo installed = pm.getPackageInfo(context.getPackageName(), flags);
        if (version <= installed.getLongVersionCode()) return false;
        File temporary = File.createTempFile("voice-", ".apk", context.getCacheDir());
        try {
            UpdateDownload.apk(temporary, hash);
            PackageInfo candidate = pm.getPackageArchiveInfo(temporary.getAbsolutePath(), flags);
            if (candidate == null || !context.getPackageName().equals(candidate.packageName)
                    || candidate.getLongVersionCode() != version || !signers(installed).equals(signers(candidate))) {
                throw new IOException();
            }
            // Never expose an incomplete or unverified download via the content provider.
            if (!temporary.renameTo(UpdateApkProvider.apk(context))) throw new IOException();
            return true;
        } finally {
            temporary.delete();
        }
    }

    private static Set<Signature> signers(PackageInfo info) throws IOException {
        if (info.signingInfo == null) throw new IOException();
        Signature[] current = info.signingInfo.getApkContentsSigners();
        if (current == null || current.length == 0) throw new IOException();
        return new HashSet<>(Arrays.asList(current));
    }

    @SuppressWarnings("deprecation") // Hand off directly to Android's interactive installer, as in Life Events.
    private static void install(Activity activity) {
        try {
            if (!activity.getPackageManager().canRequestPackageInstalls()) {
                activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + activity.getPackageName())));
                Toast.makeText(activity, "Allow installs from Train voice, then check for update again.", Toast.LENGTH_LONG).show();
                return;
            }
            activity.startActivity(new Intent(Intent.ACTION_INSTALL_PACKAGE)
                .setDataAndType(UpdateApkProvider.URI, UpdateApkProvider.MIME)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
        } catch (RuntimeException unavailable) {
            Toast.makeText(activity, "Could not open the Android installer.", Toast.LENGTH_LONG).show();
        }
    }
}
