package sh.rrvsh.lifeevents;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Bundle;
import android.text.InputType;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

public final class MainActivity extends Activity {
    private TextView status;
    private EditText note;
    private EditText serverUrl;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        setTitle(R.string.app_name);

        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setPadding(48, 64, 48, 48);
        layout.setBackgroundColor(Color.rgb(245, 241, 232));

        TextView title = new TextView(this);
        title.setText(R.string.app_name);
        title.setTextSize(30);
        title.setTextColor(Color.rgb(25, 34, 29));
        layout.addView(title);

        TextView description = new TextView(this);
        description.setText(R.string.main_description);
        description.setTextSize(16);
        description.setPadding(0, 8, 0, 40);
        layout.addView(description);

        note = new EditText(this);
        note.setHint(R.string.note_hint);
        note.setMinLines(3);
        note.setGravity(android.view.Gravity.TOP);
        note.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        layout.addView(note, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        Button capture = new Button(this);
        capture.setText(R.string.capture);
        capture.setOnClickListener(view -> capture());
        layout.addView(capture);

        status = new TextView(this);
        status.setPadding(0, 24, 0, 32);
        layout.addView(status);

        serverUrl = new EditText(this);
        serverUrl.setHint(R.string.server_url_hint);
        serverUrl.setSingleLine(true);
        serverUrl.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        serverUrl.setText(getSharedPreferences("settings", MODE_PRIVATE)
            .getString("server_url", BuildConfig.DEFAULT_SERVER_URL));
        layout.addView(serverUrl);

        Button saveConnection = new Button(this);
        saveConnection.setText(R.string.save_connection);
        saveConnection.setOnClickListener(view -> {
            getSharedPreferences("settings", MODE_PRIVATE).edit()
                .putString("server_url", serverUrl.getText().toString().replaceAll("/+$", ""))
                .apply();
            SyncJobService.schedule(this);
            UpdateJobService.checkNow(this);
            Toast.makeText(this, R.string.connection_saved, Toast.LENGTH_SHORT).show();
        });
        layout.addView(saveConnection);

        Button checkForUpdates = new Button(this);
        checkForUpdates.setText(R.string.check_for_updates);
        checkForUpdates.setOnClickListener(view -> {
            UpdateJobService.checkNow(this);
            Toast.makeText(this, R.string.checking_for_updates, Toast.LENGTH_SHORT).show();
        });
        layout.addView(checkForUpdates);

        setContentView(layout);
        if (android.os.Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
        } else {
            QuickCapture.show(this);
        }
        refreshStatus();
        UpdateJobService.schedule(this);
        UpdateJobService.checkNow(this);
        handleIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    private void handleIntent(Intent intent) {
        if (UpdateJobService.ACTION_INSTALL_UPDATE.equals(intent.getAction())) {
            UpdateInstaller.install(this);
        }
    }

    private void capture() {
        String text = note.getText().toString().trim();
        if (text.isEmpty()) {
            return;
        }
        try (EventStore store = new EventStore(this)) {
            store.captureNote(text);
            note.setText("");
            SyncJobService.schedule(this);
            refreshStatus();
            Toast.makeText(this, R.string.captured, Toast.LENGTH_SHORT).show();
        } catch (Exception error) {
            Toast.makeText(this, R.string.capture_failed, Toast.LENGTH_LONG).show();
        }
    }

    private void refreshStatus() {
        try (EventStore store = new EventStore(this)) {
            status.setText(getString(R.string.pending_count, store.pendingCount()));
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == 1 && results.length > 0
                && results[0] == PackageManager.PERMISSION_GRANTED) {
            QuickCapture.show(this);
        }
    }
}
