package sh.rrvsh.lifeevents;

import android.Manifest;
import android.app.Activity;
import android.app.Dialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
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
    private Typeface terminalTypeface;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        setTitle(R.string.app_name);
        terminalTypeface = getResources().getFont(R.font.cozette_vector);

        Window window = getWindow();
        window.setStatusBarColor(getColor(R.color.terminal_black));
        window.setNavigationBarColor(getColor(R.color.terminal_black));
        window.getDecorView().setSystemUiVisibility(0);

        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setPadding(dp(16), dp(12), dp(16), dp(24));
        page.setBackgroundColor(getColor(R.color.terminal_black));
        // Target SDK 36 draws under system bars, so inset the terminal chrome and controls.
        page.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(
                dp(16),
                dp(12) + insets.getSystemWindowInsetTop(),
                dp(16),
                dp(24) + insets.getSystemWindowInsetBottom()
            );
            return insets;
        });

        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);

        TextView title = terminalText(R.string.shell_prompt, 20, R.color.terminal_text);
        header.addView(title);

        Space headerSpace = new Space(this);
        header.addView(headerSpace, new LinearLayout.LayoutParams(0, 1, 1));

        Button settings = terminalButton(R.string.settings);
        settings.setOnClickListener(view -> showSettings());
        header.addView(settings, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            dp(48)
        ));
        page.addView(header);

        TextView prompt = terminalText(R.string.main_prompt, 18, R.color.terminal_text);
        prompt.setPadding(0, dp(28), 0, dp(8));
        page.addView(prompt);

        note = new EditText(this);
        note.setId(View.generateViewId());
        note.setHint(R.string.note_hint);
        note.setTextSize(17);
        note.setTextColor(getColor(R.color.terminal_text));
        note.setHintTextColor(getColor(R.color.terminal_muted));
        note.setTypeface(terminalTypeface);
        note.setMinLines(4);
        note.setGravity(Gravity.TOP | Gravity.START);
        note.setPadding(dp(14), dp(12), dp(14), dp(12));
        note.setBackgroundResource(R.drawable.log_input);
        note.setInputType(InputType.TYPE_CLASS_TEXT
            | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        prompt.setLabelFor(note.getId());
        page.addView(note, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        Button add = terminalButton(R.string.add_to_log);
        add.setGravity(Gravity.CENTER_VERTICAL | Gravity.END);
        add.setOnClickListener(view -> capture());
        LinearLayout.LayoutParams addParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            dp(48)
        );
        addParams.setMargins(0, dp(4), 0, 0);
        page.addView(add, addParams);

        status = terminalText(R.string.saved, 15, R.color.terminal_muted);
        status.setGravity(Gravity.END);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setPadding(0, 0, 0, dp(28));
        page.addView(status);

        TextView recentTitle = terminalText(R.string.recent, 16, R.color.terminal_gold);
        recentTitle.setPadding(0, 0, 0, dp(4));
        page.addView(recentTitle);

        recentEntries = new LinearLayout(this);
        recentEntries.setOrientation(LinearLayout.VERTICAL);
        page.addView(recentEntries);

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(getColor(R.color.terminal_black));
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
            TextView empty = terminalText(R.string.no_entries, 16, R.color.terminal_muted);
            empty.setPadding(0, dp(10), 0, 0);
            recentEntries.addView(empty);
            return;
        }

        LocalDate previousDate = null;
        for (EventStore.RecentNote recentNote : notes) {
            Instant instant = Instant.parse(recentNote.recordedAt);
            LocalDate date = instant.atZone(timeZone).toLocalDate();
            if (!date.equals(previousDate)) {
                TextView dateLabel = terminalText(dateLabel(date), 15, R.color.terminal_gold);
                dateLabel.setPadding(0, dp(16), 0, dp(4));
                recentEntries.addView(dateLabel);
                previousDate = date;
            }

            LinearLayout row = new LinearLayout(this);
            row.setGravity(Gravity.TOP);
            row.setPadding(0, dp(7), 0, dp(7));

            TextView time = terminalText(
                TIME_FORMAT.format(instant.atZone(timeZone)),
                15,
                R.color.terminal_muted
            );
            row.addView(time, new LinearLayout.LayoutParams(dp(52), ViewGroup.LayoutParams.WRAP_CONTENT));

            TextView text = terminalText(recentNote.text, 17, R.color.terminal_text);
            text.setLineSpacing(0, 1.08f);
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
        Dialog dialog = new Dialog(this);
        dialog.setTitle(R.string.settings);
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(20), dp(18), dp(20), dp(12));
        panel.setBackgroundColor(getColor(R.color.terminal_raised));

        TextView title = terminalText(R.string.settings, 20, R.color.terminal_gold);
        title.setPadding(0, 0, 0, dp(18));
        panel.addView(title);

        TextView syncLabel = terminalText(
            getString(R.string.sync_status, status.getText()),
            15,
            R.color.terminal_muted
        );
        syncLabel.setPadding(0, 0, 0, dp(18));
        panel.addView(syncLabel);

        TextView serverLabel = terminalText(R.string.server, 16, R.color.terminal_text);
        panel.addView(serverLabel);

        EditText serverUrl = new EditText(this);
        serverUrl.setId(View.generateViewId());
        serverUrl.setHint(R.string.server_url_hint);
        serverUrl.setSingleLine(true);
        serverUrl.setTextSize(16);
        serverUrl.setTextColor(getColor(R.color.terminal_text));
        serverUrl.setHintTextColor(getColor(R.color.terminal_muted));
        serverUrl.setTypeface(terminalTypeface);
        serverUrl.setPadding(dp(12), dp(10), dp(12), dp(10));
        serverUrl.setBackgroundResource(R.drawable.log_input);
        serverUrl.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        serverUrl.setText(getSharedPreferences("settings", MODE_PRIVATE)
            .getString("server_url", BuildConfig.DEFAULT_SERVER_URL));
        serverLabel.setLabelFor(serverUrl.getId());
        LinearLayout.LayoutParams serverParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        );
        serverParams.setMargins(0, dp(6), 0, 0);
        panel.addView(serverUrl, serverParams);

        TextView version = terminalText(
            getString(R.string.version, BuildConfig.VERSION_NAME),
            15,
            R.color.terminal_muted
        );
        version.setPadding(0, dp(16), 0, dp(8));
        panel.addView(version);

        Button updates = terminalButton(R.string.check_for_updates);
        updates.setGravity(Gravity.CENTER_VERTICAL | Gravity.START);
        updates.setOnClickListener(view -> {
            UpdateJobService.checkNow(this);
            Toast.makeText(this, R.string.checking_for_updates, Toast.LENGTH_SHORT).show();
        });
        panel.addView(updates, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            dp(48)
        ));

        LinearLayout actions = new LinearLayout(this);
        actions.setGravity(Gravity.END);

        Button cancel = terminalButton(R.string.cancel);
        cancel.setOnClickListener(view -> dialog.dismiss());
        actions.addView(cancel, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            dp(48)
        ));

        Button save = terminalButton(R.string.save);
        save.setOnClickListener(view -> {
            getSharedPreferences("settings", MODE_PRIVATE).edit()
                .putString("server_url", serverUrl.getText().toString().replaceAll("/+$", ""))
                .apply();
            SyncJobService.schedule(this);
            UpdateJobService.checkNow(this);
            Toast.makeText(this, R.string.settings_saved, Toast.LENGTH_SHORT).show();
            dialog.dismiss();
        });
        actions.addView(save, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            dp(48)
        ));
        panel.addView(actions);

        dialog.setContentView(panel);
        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            WindowManager.LayoutParams attributes = window.getAttributes();
            attributes.dimAmount = 0.72f;
            window.setAttributes(attributes);
        }
        dialog.setOnShowListener(ignored -> {
            Window shownWindow = dialog.getWindow();
            if (shownWindow != null) {
                shownWindow.setLayout(
                    getResources().getDisplayMetrics().widthPixels - dp(32),
                    ViewGroup.LayoutParams.WRAP_CONTENT
                );
            }
        });
        dialog.show();
    }

    private TextView terminalText(int text, float size, int color) {
        return terminalText(getString(text), size, color);
    }

    private TextView terminalText(CharSequence text, float size, int color) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(getColor(color));
        view.setTypeface(terminalTypeface);
        view.setIncludeFontPadding(false);
        return view;
    }

    private Button terminalButton(int text) {
        Button button = new Button(this);
        button.setText(text);
        button.setTextSize(16);
        button.setTextColor(getColorStateList(R.color.terminal_action));
        button.setTypeface(terminalTypeface);
        button.setAllCaps(false);
        button.setBackgroundColor(Color.TRANSPARENT);
        button.setMinWidth(dp(48));
        button.setMinHeight(dp(48));
        button.setPadding(dp(12), 0, dp(12), 0);
        button.setIncludeFontPadding(false);
        return button;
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
