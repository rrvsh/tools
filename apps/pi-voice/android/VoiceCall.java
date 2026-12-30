package sh.rrv.trainvoice;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.util.UUID;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import javax.net.ssl.HttpsURLConnection;

import static java.nio.charset.StandardCharsets.UTF_8;

final class VoiceCall {
    private static final String RELAY = "https://nemesis.tail26e972.ts.net:8455";
    private final String id = UUID.randomUUID().toString();
    private final String token, voiceOption, voiceName;

    static boolean validControlId(String id) {
        return id != null && id.matches("(?i)[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}");
    }

    static boolean validToken(String token) {
        return token != null && token.matches("[0-9a-f]{32}");
    }

    static boolean validVoice(String voice, String voicePrompt) {
        if (voice == null || voicePrompt == null) return false;
        if (!voicePrompt.isEmpty()) return voice.isEmpty() && voicePrompt.length() <= 500
            && voicePrompt.equals(voicePrompt.trim());
        return voice.isEmpty() || voice.matches("pearl|quartz|ripple|halo|vesper|aabha|willow|stone|gleam|meridian|beacon|delta|cinder");
    }

    VoiceCall(String token, String voice, String quotedPrompt) {
        this(token, voice, quotedPrompt, "");
    }

    VoiceCall(String token, String voice, String quotedPrompt, String controlId) {
        if (!validToken(token)) throw new IllegalArgumentException("Invalid pairing token");
        if (!"".equals(controlId) && !validControlId(controlId)) throw new IllegalArgumentException("Invalid control ID");
        if (!validVoice(voice, "") || (!voice.isEmpty() && quotedPrompt != null)) {
            throw new IllegalArgumentException("Invalid voice selection");
        }
        this.token = token;
        voiceName = quotedPrompt != null ? "custom" : voice.isEmpty() ? "default" : voice;
        voiceOption = (quotedPrompt != null ? ",\"voicePrompt\":" + quotedPrompt
            : voice.isEmpty() ? "" : ",\"voice\":\"" + voice + "\"")
            + (controlId.isEmpty() ? "" : ",\"controlId\":\"" + controlId + "\"");
    }

    void start(String quotedSdp) throws IOException {
        request("{\"type\":\"start\",\"sdp\":" + quotedSdp + voiceOption + "}");
    }

    void controlResult(String controlId, String phase, boolean muted) throws IOException {
        boolean complete = "complete".equals(phase);
        if (!validControlId(controlId) || !(complete || "accepted".equals(phase) || "failed".equals(phase))) {
            throw new IllegalArgumentException("Invalid control result");
        }
        // Report the active preset or a category, never the description used to create a voice.
        request("{\"type\":\"controlResult\",\"id\":\"" + controlId + "\",\"ok\":" + !"failed".equals(phase)
            + ",\"phase\":\"" + phase + "\""
            + (complete ? ",\"muted\":" + muted + ",\"voice\":\"" + voiceName + "\"" : "") + "}");
    }

    String events() throws IOException {
        return request(null);
    }

    // The relay expires after 15 s without GET /events. Never schedule this from a view, JS timer
    // or a completion callback on the UI thread, all of which may be suspended on lock.
    ScheduledFuture<?> poll(ScheduledExecutorService io, String quotedSdp, LongSupplier elapsed,
            Consumer<String> deliver, Runnable failed) {
        return io.scheduleWithFixedDelay(new Runnable() {
            boolean started, ended;
            long lastPoll;

            @Override public void run() {
                if (ended) return;
                try {
                    if (!started) {
                        lastPoll = elapsed.getAsLong();
                        start(quotedSdp);
                        started = true;
                        return;
                    }
                    String batch = events();
                    long now = elapsed.getAsLong();
                    if (now - lastPoll >= 15000) throw new IOException("Relay lease expired");
                    lastPoll = now;
                    if (!"[]".equals(batch)) deliver.accept(batch);
                } catch (IOException failure) {
                    ended = true;
                    failed.run();
                }
            }
        }, 0, 500, TimeUnit.MILLISECONDS);
    }

    void stop() throws IOException {
        request("{\"type\":\"stop\"}");
    }

    private String request(String json) throws IOException {
        URL url = new URL(RELAY + (json == null ? "/events" : "/send"));
        HttpsURLConnection connection = (HttpsURLConnection) url.openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(5000);
            connection.setReadTimeout(15000);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("X-Voice-Call", id);
            connection.setRequestMethod(json == null ? "GET" : "POST");
            if (json != null) {
                byte[] body = json.getBytes(UTF_8);
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(body.length);
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(body);
                }
            }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) throw new IOException("Relay request failed");
            try (InputStream in = connection.getInputStream()) {
                ByteArrayOutputStream data = new ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                for (int n; (n = in.read(buffer)) != -1;) {
                    if (data.size() + n > 4 * 1024 * 1024) throw new IOException("Oversized response");
                    data.write(buffer, 0, n);
                }
                return new String(data.toByteArray(), UTF_8);
            }
        } finally {
            connection.disconnect();
        }
    }
}
