package sh.rrvsh.lifeevents;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

final class EventStore extends SQLiteOpenHelper {
    private static final SecureRandom RANDOM = new SecureRandom();

    EventStore(Context context) {
        super(context, "human-events.sqlite3", null, 1);
    }

    @Override
    public void onCreate(SQLiteDatabase database) {
        // Human events are immutable. sent_at is local outbox state, not part of the event itself.
        database.execSQL(
            "CREATE TABLE events (" +
            "event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL, " +
            "recorded_at TEXT NOT NULL, device_id TEXT NOT NULL, device_seq INTEGER NOT NULL UNIQUE, " +
            "payload_json TEXT NOT NULL, schema_version INTEGER NOT NULL, sent_at TEXT)"
        );
        database.execSQL("CREATE TABLE metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
        database.execSQL("INSERT INTO metadata (key, value) VALUES ('device_seq', 0)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase database, int oldVersion, int newVersion) {
        // Fail rather than silently running a newer app against an unmigrated event schema.
        throw new IllegalStateException("Missing database migration from " + oldVersion + " to " + newVersion);
    }

    String captureNote(String text) throws JSONException {
        SQLiteDatabase database = getWritableDatabase();
        database.beginTransaction();
        try {
            // Allocate the per-device sequence inside the insert transaction so crashes cannot reuse it.
            database.execSQL("UPDATE metadata SET value = value + 1 WHERE key = 'device_seq'");
            long sequence;
            try (Cursor cursor = database.rawQuery(
                    "SELECT value FROM metadata WHERE key = 'device_seq'", null)) {
                cursor.moveToFirst();
                sequence = cursor.getLong(0);
            }
            String now = Instant.now().toString();
            ContentValues event = new ContentValues();
            event.put("event_id", uuidV7());
            event.put("event_type", "note.captured");
            event.put("occurred_at", now);
            event.put("recorded_at", now);
            // Slice one has one writer. Replace this with a persisted installation identity before adding writers.
            event.put("device_id", "perseus");
            event.put("device_seq", sequence);
            event.put("payload_json", new JSONObject().put("text", text).toString());
            event.put("schema_version", 1);
            database.insertOrThrow("events", null, event);
            database.setTransactionSuccessful();
            return event.getAsString("event_id");
        } finally {
            database.endTransaction();
        }
    }

    int pendingCount() {
        try (Cursor cursor = getReadableDatabase().rawQuery(
                "SELECT count(*) FROM events WHERE sent_at IS NULL", null)) {
            cursor.moveToFirst();
            return cursor.getInt(0);
        }
    }

    List<RecentNote> recentNotes(int limit) throws JSONException {
        List<RecentNote> notes = new ArrayList<>();
        try (Cursor cursor = getReadableDatabase().rawQuery(
                "SELECT recorded_at, payload_json FROM events " +
                "WHERE event_type = 'note.captured' ORDER BY recorded_at DESC LIMIT ?",
                new String[]{Integer.toString(limit)})) {
            while (cursor.moveToNext()) {
                notes.add(new RecentNote(
                    cursor.getString(0),
                    new JSONObject(cursor.getString(1)).getString("text")
                ));
            }
        }
        return notes;
    }

    static final class RecentNote {
        final String recordedAt;
        final String text;

        RecentNote(String recordedAt, String text) {
            this.recordedAt = recordedAt;
            this.text = text;
        }
    }

    // UUIDv7 keeps client-generated IDs time-sortable without requiring the server to allocate them.
    private static String uuidV7() {
        byte[] bytes = new byte[16];
        RANDOM.nextBytes(bytes);
        long timestamp = System.currentTimeMillis();
        for (int index = 5; index >= 0; index--) {
            bytes[index] = (byte) timestamp;
            timestamp >>>= 8;
        }
        bytes[6] = (byte) (0x70 | (bytes[6] & 0x0f));
        bytes[8] = (byte) (0x80 | (bytes[8] & 0x3f));
        ByteBuffer buffer = ByteBuffer.wrap(bytes);
        return new UUID(buffer.getLong(), buffer.getLong()).toString();
    }
}
