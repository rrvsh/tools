package sh.rrvsh.lifeevents;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Typeface;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Space;
import android.widget.TextView;
import android.widget.Toast;

import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.List;

public final class MainActivity extends Activity {
    private static final DateTimeFormatter TIME_FORMAT = DateTimeFormatter.ofPattern("HH:mm");
    private final ZoneId timeZone = ZoneId.systemDefault();

    private LinearLayout recentEntries;
    private TextView status;
    private EditText note;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        setTitle(R.string.app_name);
        Window window = getWindow();
        window.setStatusBarColor(getColor(R.color.paper));
        window.setNavigationBarColor(getColor(R.color.paper));

        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setPadding(dp(24), dp(20), dp(24), dp(24));
        page.setBackgroundColor(getColor(R.color.paper));

        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);

        TextView title = new TextView(this);
        title.setText(R.string.app_name);
        title.setTextSize(24);
        title.setTextColor(getColor(R.color.ink));
        title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        header.addView(title);

        Space headerSpace = new Space(this);
        header.addView(headerSpace, new LinearLayout.LayoutParams(0, 1, 1));

        Button settings = new Button(this);
        settings.setText(R.string.settings);
        settings.setTextSize(13);
        settings.setTextColor(getColor(R.color.moss));
        settings.setAllCaps(false);
        settings.setBackgroundColor(getColor(android.R.color.transparent));
        settings.setMinWidth(0);
        settings.setMinHeight(0);
        settings.setPadding(dp(12), dp(8), 0, dp(8));
        settings.setOnClickListener(view -> showSettings());
        header.addView(settings);
        page.addView(header);

        TextView prompt = new TextView(this);
        prompt.setText(R.string.main_prompt);
        prompt.setTextSize(30);
        prompt.setTextColor(getColor(R.color.ink));
        prompt.setPadding(0, dp(32), 0, dp(14));
        page.addView(prompt);

        note = new EditText(this);
        note.setHint(R.string.note_hint);
        note.setTextSize(18);
        note.setTextColor(getColor(R.color.ink));
        note.setHintTextColor(getColor(R.color.muted));
        note.setMinLines(3);
        note.setGravity(Gravity.TOP);
        note.setPadding(dp(16), dp(14), dp(16), dp(14));
        note.setBackgroundResource(R.drawable.log_input);
        note.setInputType(InputType.TYPE_CLASS_TEXT
            | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        page.addView(note, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        Button add = new Button(this);
        add.setText(R.string.add_to_log);
        add.setTextSize(16);
        add.setTextColor(getColor(R.color.paper));
        add.setAllCaps(false);
        add.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        add.setBackgroundResource(R.drawable.log_button);
        add.setOnClickListener(view -> capture());
        LinearLayout.LayoutParams addParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            dp(52)
        );
        addParams.setMargins(0, dp(12), 0, 0);
        page.addView(add, addParams);

        status = new TextView(this);
        status.setTextSize(13);
        status.setTextColor(getColor(R.color.muted));
        status.setTypeface(Typeface.MONOSPACE);
        status.setPadding(dp(2), dp(10), 0, dp(30));
        page.addView(status);

        TextView recentTitle = new TextView(this);
        recentTitle.setText(R.string.recent);
        recentTitle.setTextSize(14);
        recentTitle.setTextColor(getColor(R.color.ink));
        recentTitle.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        recentTitle.setPadding(0, 0, 0, dp(6));
        page.addView(recentTitle);

        recentEntries = new LinearLayout(this);
        recentEntries.setOrientation(LinearLayout.VERTICAL);
        page.addView(recentEntries);

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(getColor(R.color.paper));
        scroll.addView(page);
        setContentView(scroll);

        if (android.os.Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
        } else {
            QuickCapture.show(this);
        }
        refreshLog();
        UpdateJobService.schedule(this);
        UpdateJobService.checkNow(this);
        handleIntent(getIntent());

        note.requestFocus();
        note.postDelayed(() -> getSystemService(InputMethodManager.class)
            .showSoftInput(note, InputMethodManager.SHOW_IMPLICIT), 250);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (recentEntries != null) {
            refreshLog();
        }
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
            refreshLog();
            Toast.makeText(this, R.string.saved, Toast.LENGTH_SHORT).show();
        } catch (Exception error) {
            Toast.makeText(this, R.string.save_failed, Toast.LENGTH_LONG).show();
        }
    }

    private void refreshLog() {
        try (EventStore store = new EventStore(this)) {
            int pending = store.pendingCount();
            status.setText(pending == 0
                ? getString(R.string.saved)
                : getResources().getQuantityString(R.plurals.waiting_count, pending, pending));
            renderRecent(store.recentNotes(20));
        } catch (Exception error) {
            status.setText(R.string.offline);
        }
    }

    private void renderRecent(List<EventStore.RecentNote> notes) {
        recentEntries.removeAllViews();
        if (notes.isEmpty()) {
            TextView empty = new TextView(this);
            empty.setText(R.string.no_entries);
            empty.setTextSize(16);
            empty.setTextColor(getColor(R.color.muted));
            empty.setPadding(0, dp(16), 0, 0);
            recentEntries.addView(empty);
            return;
        }

        LocalDate previousDate = null;
        for (EventStore.RecentNote recentNote : notes) {
            Instant instant = Instant.parse(recentNote.recordedAt);
            LocalDate date = instant.atZone(timeZone).toLocalDate();
            if (!date.equals(previousDate)) {
                TextView dateLabel = new TextView(this);
                dateLabel.setText(dateLabel(date));
                dateLabel.setTextSize(12);
                dateLabel.setTextColor(getColor(R.color.moss));
                dateLabel.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
                dateLabel.setAllCaps(true);
                dateLabel.setPadding(0, dp(18), 0, dp(7));
                recentEntries.addView(dateLabel);
                previousDate = date;
            }

            LinearLayout row = new LinearLayout(this);
            row.setGravity(Gravity.TOP);
            row.setPadding(0, dp(12), 0, dp(12));
            row.setBackgroundResource(R.drawable.log_divider);

            TextView time = new TextView(this);
            time.setText(TIME_FORMAT.format(instant.atZone(timeZone)));
            time.setTextSize(13);
            time.setTextColor(getColor(R.color.muted));
            time.setTypeface(Typeface.MONOSPACE);
            row.addView(time, new LinearLayout.LayoutParams(dp(58), ViewGroup.LayoutParams.WRAP_CONTENT));

            TextView text = new TextView(this);
            text.setText(recentNote.text);
            text.setTextSize(17);
            text.setTextColor(getColor(R.color.ink));
            text.setLineSpacing(0, 1.12f);
            row.addView(text, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
            recentEntries.addView(row);
        }
    }

    private String dateLabel(LocalDate date) {
        LocalDate today = LocalDate.now(timeZone);
        if (date.equals(today)) {
            return getString(R.string.today);
        }
        if (date.equals(today.minusDays(1))) {
            return getString(R.string.yesterday);
        }
        return date.format(DateTimeFormatter.ofPattern("EEE, d MMM"));
    }

    private void showSettings() {
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(24), dp(4), dp(24), 0);

        TextView syncLabel = new TextView(this);
        syncLabel.setText(status.getText());
        syncLabel.setTextColor(getColor(R.color.muted));
        syncLabel.setTypeface(Typeface.MONOSPACE);
        syncLabel.setPadding(0, 0, 0, dp(20));
        content.addView(syncLabel);

        EditText serverUrl = new EditText(this);
        serverUrl.setHint(R.string.server_url_hint);
        serverUrl.setSingleLine(true);
        serverUrl.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        serverUrl.setText(getSharedPreferences("settings", MODE_PRIVATE)
            .getString("server_url", BuildConfig.DEFAULT_SERVER_URL));
        content.addView(serverUrl);

        TextView version = new TextView(this);
        version.setText(getString(R.string.version, BuildConfig.VERSION_NAME));
        version.setTextColor(getColor(R.color.muted));
        version.setPadding(0, dp(20), 0, 0);
        content.addView(version);

        AlertDialog dialog = new AlertDialog.Builder(this)
            .setTitle(R.string.settings)
            .setView(content)
            .setNeutralButton(R.string.check_for_updates, null)
            .setNegativeButton(R.string.cancel, null)
            .setPositiveButton(R.string.save, null)
            .create();
        dialog.setOnShowListener(ignored -> {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
                getSharedPreferences("settings", MODE_PRIVATE).edit()
                    .putString("server_url", serverUrl.getText().toString().replaceAll("/+$", ""))
                    .apply();
                SyncJobService.schedule(this);
                UpdateJobService.checkNow(this);
                Toast.makeText(this, R.string.settings_saved, Toast.LENGTH_SHORT).show();
                dialog.dismiss();
            });
            dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener(view -> {
                UpdateJobService.checkNow(this);
                Toast.makeText(this, R.string.checking_for_updates, Toast.LENGTH_SHORT).show();
            });
        });
        dialog.show();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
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
