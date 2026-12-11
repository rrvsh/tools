package sh.rrvsh.lifeevents;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;
import android.util.Log;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class UpdateJobService extends JobService {
    static final String ACTION_INSTALL_UPDATE = "sh.rrvsh.lifeevents.INSTALL_UPDATE";
    private static final String LOG_TAG = "LifeEventsUpdate";
    private static final String CHANNEL_ID = "updates";
    private static final int PERIODIC_JOB_ID = 7402;
    private static final int IMMEDIATE_JOB_ID = 7403;
    private static final int NOTIFICATION_ID = 2;
    private static final long MAX_APK_BYTES = 50L * 1024 * 1024;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    static void schedule(Context context) {
        JobInfo periodic = new JobInfo.Builder(
            PERIODIC_JOB_ID,
            new ComponentName(context, UpdateJobService.class)
        )
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPersisted(true)
            .setPeriodic(JobInfo.getMinPeriodMillis())
            .build();
        context.getSystemService(JobScheduler.class).schedule(periodic);
    }

    static void checkNow(Context context) {
        JobInfo immediate = new JobInfo.Builder(
            IMMEDIATE_JOB_ID,
            new ComponentName(context, UpdateJobService.class)
        )
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setBackoffCriteria(30_000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
            .build();
        context.getSystemService(JobScheduler.class).schedule(immediate);
    }

    @Override
    public boolean onStartJob(JobParameters parameters) {
        executor.execute(() -> {
            boolean success = checkForUpdate();
            jobFinished(parameters, !success && parameters.getJobId() == IMMEDIATE_JOB_ID);
        });
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters parameters) {
        return parameters.getJobId() == IMMEDIATE_JOB_ID;
    }

    private boolean checkForUpdate() {
        HttpURLConnection connection = null;
        try {
            String serverUrl = AppConfig.serverUrl(this);
            connection = authenticatedConnection(serverUrl + "/v1/android/latest");
            if (connection.getResponseCode() == 404) {
                return true;
            }
            if (connection.getResponseCode() != 200) {
                Log.e(LOG_TAG, "Update server returned HTTP " + connection.getResponseCode());
                return false;
            }
            JSONObject metadata;
            try (InputStream input = connection.getInputStream()) {
                metadata = new JSONObject(new java.util.Scanner(input).useDelimiter("\\A").next());
            }
            String sha256 = metadata.getString("sha256");
            long size = metadata.getLong("size");
            if (!sha256.matches("[0-9a-f]{64}") || size < 1 || size > MAX_APK_BYTES) {
                throw new IllegalArgumentException("invalid update metadata");
            }
            File installed = new File(getApplicationInfo().sourceDir);
            if (sha256.equals(fileHash(installed))) {
                clearPending();
                return true;
            }

            File updateDirectory = new File(getCacheDir(), "updates");
            if (!updateDirectory.exists() && !updateDirectory.mkdirs()) {
                throw new IllegalStateException("could not create update cache");
            }
            File downloaded = new File(updateDirectory, "life-events.apk");
            download(serverUrl + metadata.getString("download_path"), downloaded, size);
            if (!sha256.equals(fileHash(downloaded))) {
                throw new IllegalArgumentException("downloaded update hash does not match metadata");
            }
            verifyPackage(downloaded);
            getSharedPreferences("updates", MODE_PRIVATE).edit()
                .putString("sha256", sha256)
                .putString("version_name", metadata.getString("version_name"))
                .apply();
            showUpdateReady(metadata.getString("version_name"));
            return true;
        } catch (Exception error) {
            Log.e(LOG_TAG, "Could not check for an Android update", error);
            return false;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    private HttpURLConnection authenticatedConnection(String url) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setConnectTimeout(10_000);
        connection.setReadTimeout(30_000);
        connection.setRequestProperty("Authorization", "Bearer " + AppConfig.token(this));
        return connection;
    }

    private void download(String url, File destination, long expectedSize) throws Exception {
        HttpURLConnection connection = authenticatedConnection(url);
        try {
            if (connection.getResponseCode() != 200) {
                throw new IllegalStateException(
                    "update download returned HTTP " + connection.getResponseCode()
                );
            }
            long written = 0;
            try (InputStream input = connection.getInputStream();
                 FileOutputStream output = new FileOutputStream(destination)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    written += read;
                    if (written > MAX_APK_BYTES) {
                        throw new IllegalArgumentException("update exceeds maximum size");
                    }
                    output.write(buffer, 0, read);
                }
            }
            if (written != expectedSize) {
                throw new IllegalArgumentException("downloaded update size does not match metadata");
            }
        } finally {
            connection.disconnect();
        }
    }

    private void verifyPackage(File apk) throws Exception {
        PackageManager manager = getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28
            ? PackageManager.GET_SIGNING_CERTIFICATES
            : PackageManager.GET_SIGNATURES;
        PackageInfo candidate = manager.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
        PackageInfo installed = manager.getPackageInfo(getPackageName(), flags);
        if (candidate == null || !getPackageName().equals(candidate.packageName)) {
            throw new IllegalArgumentException("update has an unexpected package name");
        }
        if (versionCode(candidate) < versionCode(installed)) {
            throw new IllegalArgumentException("update would downgrade the installed application");
        }
        if (!certificateDigests(candidate).equals(certificateDigests(installed))) {
            throw new IllegalArgumentException("update has an unexpected signing certificate");
        }
    }

    private static long versionCode(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    @SuppressWarnings("deprecation")
    private static Set<String> certificateDigests(PackageInfo info) throws Exception {
        Signature[] signatures = Build.VERSION.SDK_INT >= 28
            ? info.signingInfo.getApkContentsSigners()
            : info.signatures;
        Set<String> digests = new HashSet<>();
        for (Signature signature : signatures) {
            digests.add(hex(MessageDigest.getInstance("SHA-256").digest(signature.toByteArray())));
        }
        return digests;
    }

    static String fileHash(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (FileInputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = input.read(buffer)) != -1) {
                digest.update(buffer, 0, read);
            }
        }
        return hex(digest.digest());
    }

    private static String hex(byte[] bytes) {
        StringBuilder value = new StringBuilder(bytes.length * 2);
        for (byte item : bytes) {
            value.append(String.format("%02x", item));
        }
        return value.toString();
    }

    private void showUpdateReady(String versionName) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            getString(R.string.update_channel),
            NotificationManager.IMPORTANCE_DEFAULT
        );
        manager.createNotificationChannel(channel);
        Intent intent = new Intent(this, MainActivity.class).setAction(ACTION_INSTALL_UPDATE);
        PendingIntent pendingIntent = PendingIntent.getActivity(
            this,
            2,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        Notification notification = new Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_capture)
            .setContentTitle(getString(R.string.update_ready_title))
            .setContentText(getString(R.string.update_ready_content, versionName))
            .setContentIntent(pendingIntent)
            .setAutoCancel(false)
            .build();
        manager.notify(NOTIFICATION_ID, notification);
    }

    static File pendingApk(Context context) {
        return new File(new File(context.getCacheDir(), "updates"), "life-events.apk");
    }

    static void clearPending(Context context) {
        context.getSharedPreferences("updates", MODE_PRIVATE).edit().clear().apply();
        pendingApk(context).delete();
        context.getSystemService(NotificationManager.class).cancel(NOTIFICATION_ID);
    }

    private void clearPending() {
        clearPending(this);
    }
}
