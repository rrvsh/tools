package sh.rrvsh.lifeevents;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.database.Cursor;
import android.util.Log;

import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class SyncJobService extends JobService {
    private static final String LOG_TAG = "LifeEventsSync";
    private static final int JOB_ID = 7401;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    static void schedule(Context context) {
        // Reusing one persisted job coalesces captures while retaining retries across reboots.
        JobInfo job = new JobInfo.Builder(
            JOB_ID,
            new ComponentName(context, SyncJobService.class)
        )
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPersisted(true)
            .setBackoffCriteria(30_000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
            .build();
        context.getSystemService(JobScheduler.class).schedule(job);
    }

    @Override
    public boolean onStartJob(JobParameters parameters) {
        executor.execute(() -> jobFinished(parameters, !syncPending()));
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters parameters) {
        return true;
    }

    private boolean syncPending() {
        String serverUrl = getSharedPreferences("settings", MODE_PRIVATE)
            .getString("server_url", BuildConfig.DEFAULT_SERVER_URL);
        try (EventStore store = new EventStore(this);
             Cursor cursor = store.getReadableDatabase().rawQuery(
                "SELECT event_id, event_type, occurred_at, recorded_at, device_id, " +
                "device_seq, payload_json, schema_version FROM events " +
                "WHERE sent_at IS NULL ORDER BY device_seq",
                null
             )) {
            while (cursor.moveToNext()) {
                JSONObject event = new JSONObject();
                event.put("event_id", cursor.getString(0));
                event.put("event_type", cursor.getString(1));
                event.put("occurred_at", cursor.getString(2));
                event.put("recorded_at", cursor.getString(3));
                event.put("device_id", cursor.getString(4));
                event.put("device_seq", cursor.getLong(5));
                event.put("payload", new JSONObject(cursor.getString(6)));
                event.put("schema_version", cursor.getInt(7));
                if (!send(serverUrl, event)) {
                    return false;
                }
                store.getWritableDatabase().execSQL(
                    "UPDATE events SET sent_at = ? WHERE event_id = ?",
                    new Object[]{Instant.now().toString(), cursor.getString(0)}
                );
            }
            return true;
        } catch (Exception error) {
            // Do not log event payloads: failures may contain private human entries.
            Log.e(LOG_TAG, "Could not synchronize pending events", error);
            return false;
        }
    }

    private boolean send(String serverUrl, JSONObject event) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(serverUrl + "/v1/events").openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(10_000);
            connection.setReadTimeout(10_000);
            connection.setDoOutput(true);
            connection.setRequestProperty("Authorization", "Bearer " + BuildConfig.EVENT_TOKEN);
            connection.setRequestProperty("Content-Type", "application/json");
            byte[] body = event.toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(body.length);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(body);
            }
            int status = connection.getResponseCode();
            if (status == 200 || status == 201) {
                return true;
            }
            Log.e(LOG_TAG, "Event server returned HTTP " + status);
            return false;
        } catch (Exception error) {
            Log.e(LOG_TAG, "Could not reach event server", error);
            return false;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }
}
