package sh.rrvsh.lifeevents;

import android.content.Context;

import org.json.JSONObject;

import java.io.InputStream;
import java.util.Scanner;

final class AppConfig {
    private static String token;

    static String serverUrl(Context context) {
        return context.getSharedPreferences("settings", Context.MODE_PRIVATE)
            .getString("server_url", BuildConfig.DEFAULT_SERVER_URL);
    }

    static synchronized String token(Context context) throws Exception {
        if (token != null) {
            return token;
        }
        try (InputStream input = context.getAssets().open("private-config.json")) {
            String contents = new Scanner(input).useDelimiter("\\A").next();
            JSONObject config = new JSONObject(contents);
            token = config.getString("token");
        } catch (Exception error) {
            token = BuildConfig.EVENT_TOKEN;
        }
        if (token == null || token.isBlank()) {
            throw new IllegalStateException("Life Events authentication is not configured");
        }
        return token;
    }

    private AppConfig() {
    }
}
