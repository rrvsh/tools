package sh.rrv.trainvoice;

import android.app.Activity;
import android.content.*;
import android.content.pm.PackageManager;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.Uri;
import android.os.*;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.*;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;

import static android.Manifest.permission.POST_NOTIFICATIONS;
import static android.Manifest.permission.BLUETOOTH_CONNECT;
import static android.Manifest.permission.RECORD_AUDIO;
import static android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE;

public final class MainActivity extends Activity {
    private static final String ORIGIN = "https://appassets.androidplatform.net";
    private static final String PAGE = ORIGIN + "/index.html";
    private SharedPreferences pairing;
    private AudioManager audio;
    private boolean routing, updating;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ScheduledExecutorService io = Executors.newSingleThreadScheduledExecutor();
    private CallWebView web;
    private Session session;
    private volatile boolean resumed;

    private final class CallWebView extends WebView {
        private boolean keepAudio;

        CallWebView() { super(MainActivity.this); }

        // Chromium can suspend media on window hide even without WebView.onPause(). Only defer
        // that renderer notification while the user has a live microphone foreground service.
        @Override protected void onWindowVisibilityChanged(int visibility) {
            if (!keepAudio || visibility == View.VISIBLE) super.onWindowVisibilityChanged(visibility);
        }

        void keepAudio(boolean enabled) {
            keepAudio = enabled;
            super.onWindowVisibilityChanged(enabled ? View.VISIBLE : getWindowVisibility());
        }
    }

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        pairing = getSharedPreferences("pairing", MODE_PRIVATE);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        audio = getSystemService(AudioManager.class);
        WebView.setWebContentsDebuggingEnabled(false);
        web = new CallWebView();
        // Keep the live renderer important even with no visible window.
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        web.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                destroyWeb();
                stopCall(true);
                finish();
                return true;
            }

            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                return true; // Only the initial native load is allowed.
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                Uri uri = req.getUrl();
                String path = uri.getPath();
                if (ORIGIN.equals(uri.getScheme() + "://" + uri.getEncodedAuthority())
                        && "GET".equals(req.getMethod()) && (!req.isForMainFrame() || PAGE.equals(uri.toString()))
                        && path != null && path.startsWith("/") && !path.contains("..") && !path.contains("\\")) {
                    try {
                        String mime = path.endsWith(".js") ? "application/javascript" :
                            MimeTypeMap.getSingleton().getMimeTypeFromExtension(MimeTypeMap.getFileExtensionFromUrl(path));
                        Map<String, String> headers = new HashMap<>();
                        headers.put("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; "
                            + "img-src 'self'; media-src 'self' blob:; frame-src 'none'; base-uri 'none'; form-action 'none'");
                        headers.put("Cache-Control", "no-store");
                        return new WebResourceResponse(mime, "UTF-8", 200, "OK", headers, getAssets().open("web" + path));
                    } catch (IOException ignored) { }
                }
                return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", null, null);
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onConsoleMessage(ConsoleMessage message) { return true; }

            @Override public void onPermissionRequest(PermissionRequest req) {
                Uri origin = req.getOrigin();
                if (!resumed || session == null || !session.ready || !allowed(RECORD_AUDIO) || !PAGE.equals(web.getUrl())
                        || !ORIGIN.equals(origin.getScheme() + "://" + origin.getEncodedAuthority())
                        || req.getResources().length != 1 || !RESOURCE_AUDIO_CAPTURE.equals(req.getResources()[0])) {
                    req.deny();
                    return;
                }
                req.grant(new String[] {RESOURCE_AUDIO_CAPTURE});
            }
        });
        web.addJavascriptInterface(new Bridge(), "Train");
        setContentView(web);
        web.loadUrl(PAGE);
    }

    private boolean allowed(String permission) {
        return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    @SuppressWarnings("deprecation") // Legacy SCO is required below Android 12.
    private void routeAudio(boolean enable) {
        if (routing == enable) return;
        routing = enable;
        try {
            if (enable) audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (Build.VERSION.SDK_INT >= 31) {
                if (!enable) audio.clearCommunicationDevice();
                else if (allowed(BLUETOOTH_CONNECT)) {
                    for (AudioDeviceInfo device : audio.getAvailableCommunicationDevices()) {
                        int type = device.getType();
                        if ((type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || type == AudioDeviceInfo.TYPE_BLE_HEADSET)
                                && audio.setCommunicationDevice(device)) break;
                    }
                }
            } else if (audio.isBluetoothScoAvailableOffCall()) {
                if (enable) audio.startBluetoothSco();
                else audio.stopBluetoothSco();
                audio.setBluetoothScoOn(enable);
            }
        } catch (SecurityException ignored) {
            // A revoked Bluetooth permission must not prevent the default audio route.
        } finally {
            if (!enable) audio.setMode(AudioManager.MODE_NORMAL);
        }
    }

    public final class Bridge {
        // Never return a saved credential to the WebView.
        @JavascriptInterface public boolean hasToken() {
            return VoiceCall.validToken(pairing.getString("token", ""));
        }

        @JavascriptInterface public boolean forgetToken() {
            return pairing.edit().remove("token").commit();
        }

        @JavascriptInterface public void checkUpdate() {
            main.post(() -> {
                if (!resumed || updating || session != null) return;
                updating = true;
                UpdateInstaller.check(MainActivity.this, () -> {
                    updating = false;
                    return resumed && web != null && session == null;
                });
            });
        }

        @JavascriptInterface public void prepare(int generation, int previous, boolean customVoice) {
            main.post(() -> {
                if (web == null) return;
                if (previous == 0) {
                    if (session != null) return;
                    session = new Session(generation, customVoice);
                    session.prepare();
                    return;
                }
                if (!owns(previous) || session.call == null) {
                    sendEvent(generation, "{type:'error',text:'Previous call ended. Call again to switch.'}", true, 0);
                    return;
                }
                VoiceCall old = session.call;
                stopCall(false);
                Session next = new Session(generation, customVoice);
                session = next;
                next.switching = true;
                // Require a successful relay Stop before another microphone or billable start.
                io.execute(() -> {
                    try {
                        old.stop();
                        main.post(() -> {
                            if (session != next) return; // Stop while waiting cancels the switch.
                            next.switching = false;
                            next.prepare();
                        });
                    } catch (IOException failure) {
                        main.post(() -> {
                            if (session == next) fail("Could not confirm the previous call ended. Not reconnected.");
                        });
                    }
                });
            });
        }

        @JavascriptInterface public boolean canActivate() {
            return resumed && allowed(RECORD_AUDIO);
        }

        @JavascriptInterface public void controlResult(int generation, String id, String phase, boolean muted) {
            if (!VoiceCall.validControlId(id) || !("accepted".equals(phase) || "complete".equals(phase)
                    || "failed".equals(phase))) return;
            main.post(() -> {
                if (!owns(generation) || session.call == null) return;
                Session owner = session;
                io.execute(() -> {
                    // A queued cancellation still belongs to the old call and must precede its Stop.
                    if (owner.stopped && !"failed".equals(phase)) return;
                    try {
                        owner.call.controlResult(id, phase, muted);
                    } catch (IOException failure) {
                        if ("accepted".equals(phase)) owner.accepted(id, false);
                        return;
                    }
                    if ("accepted".equals(phase)) owner.accepted(id, true);
                });
            });
        }

        @JavascriptInterface public void connected(int generation) {
            main.post(() -> {
                if (owns(generation)) main.removeCallbacks(session.timeout);
            });
        }

        @JavascriptInterface public void start(int generation, String sdp, String entered, String voice,
                String voicePrompt, String controlId) {
            String token = "".equals(entered) ? pairing.getString("token", "") : entered;
            if (!VoiceCall.validToken(token) || sdp == null || sdp.isEmpty()) {
                main.post(() -> { if (owns(generation)) fail("Check your pairing token and microphone."); });
                return;
            }
            if (!VoiceCall.validVoice(voice, voicePrompt) || (!"".equals(controlId) && !VoiceCall.validControlId(controlId))) {
                main.post(() -> { if (owns(generation)) fail("Check your voice selection and description."); });
                return;
            }
            if (!entered.isEmpty() && !pairing.edit().putString("token", token).commit()) {
                main.post(() -> { if (owns(generation)) fail("Could not save pairing token."); });
                return;
            }
            main.post(() -> {
                if (!owns(generation) || !session.ready || session.call != null) return;
                session.call = new VoiceCall(token, voice, voicePrompt.isEmpty() ? null : JSONObject.quote(voicePrompt), controlId);
                Session active = session;
                active.polling = active.call.poll(io, JSONObject.quote(sdp), SystemClock::elapsedRealtime,
                    active::receive, active::relayFailure);
            });
        }

        @JavascriptInterface public void stop(int generation) {
            main.post(() -> { if (owns(generation)) stopCall(true); });
        }
    }

    private boolean owns(int generation) {
        return session != null && session.generation == generation;
    }

    @Override public void onRequestPermissionsResult(int code, String[] names, int[] results) {
        super.onRequestPermissionsResult(code, names, results);
        if (code != 1 || session == null || !session.requesting) return;
        session.requesting = false;
        if (resumed) session.begin(); // Otherwise wait for onResume after the permission dialog.
    }

    private final class Session extends ResultReceiver {
        final int generation, setupMillis;
        boolean switching, requesting, service, ready;
        VoiceCall call;
        volatile boolean stopped;
        ScheduledFuture<?> polling;
        final Runnable timeout = () -> fail("Call setup timed out.");

        Session(int generation, boolean customVoice) {
            super(main);
            this.generation = generation;
            // An uncached voice is generated before the provider can answer the offer.
            setupMillis = customVoice ? 90000 : 30000;
        }

        void prepare() {
            if (!resumed) {
                fail("Return to Train voice to start a call.");
                return;
            }
            ArrayList<String> permissions = new ArrayList<>();
            if (!allowed(RECORD_AUDIO)) permissions.add(RECORD_AUDIO);
            if (Build.VERSION.SDK_INT >= 31 && !allowed(BLUETOOTH_CONNECT)) permissions.add(BLUETOOTH_CONNECT);
            if (Build.VERSION.SDK_INT >= 33 && !allowed(POST_NOTIFICATIONS)) permissions.add(POST_NOTIFICATIONS);
            if (permissions.isEmpty()) begin();
            else {
                requesting = true;
                requestPermissions(permissions.toArray(new String[0]), 1);
            }
        }

        void begin() {
            if (switching || requesting || service || ready) return;
            if (!allowed(RECORD_AUDIO)) {
                fail("Allow microphone access to call.");
                return;
            }
            main.postDelayed(timeout, setupMillis);
            if (!CallService.notificationsEnabled(MainActivity.this)) {
                capture(false);
                return;
            }
            // Android 14 checks while-in-use access at service creation. Do this only while resumed.
            service = true;
            try {
                startForegroundService(new Intent(MainActivity.this, CallService.class).putExtra("owner", this));
            } catch (RuntimeException denied) {
                fail("Cannot start the microphone service. Check permissions.");
            }
        }

        @Override protected void onReceiveResult(int result, Bundle data) {
            if (session != this) return;
            if (result == CallService.READY) capture(true);
            else if (result == CallService.STOP) fail("Call stopped.");
            else fail("Microphone service unavailable.");
        }

        void capture(boolean background) {
            if (!resumed) {
                fail("Return to Train voice to start a call.");
                return;
            }
            ready = true;
            routeAudio(true);
            IntentFilter filter = new IntentFilter(Intent.ACTION_SCREEN_OFF);
            if (background) web.keepAudio(true);
            else registerReceiver(screen, filter);
            main.post(checkAccess);
            web.evaluateJavascript("window.onTrainReady(" + generation + "," + background + "," + setupMillis + ")", null);
        }

        final Runnable checkAccess = new Runnable() {
            @Override public void run() {
                if (session != Session.this) return;
                if (!allowed(RECORD_AUDIO)) fail("Microphone permission lost.");
                else if (service && !CallService.notificationsEnabled(MainActivity.this)) {
                    fail("Call notifications disabled.");
                } else main.postDelayed(this, 1000);
            }
        };

        final BroadcastReceiver screen = new BroadcastReceiver() {
            @Override public void onReceive(Context context, Intent intent) {
                if (stopped) return;
                fail("Enable notifications for calls with the screen off.");
            }
        };

        // Only a confirmed acceptance can trigger a disconnect, and only for its original call.
        void accepted(String id, boolean ok) {
            main.post(() -> {
                if (session == this) web.evaluateJavascript("window.onTrainAccepted(" + generation
                    + "," + JSONObject.quote(id) + "," + ok + ")", null);
            });
        }

        void receive(String json) {
            long receivedAt = System.currentTimeMillis();
            try {
                JSONArray batch = new JSONArray(json);
                for (int i = 0; i < batch.length(); i++) {
                    JSONObject event = batch.getJSONObject(i);
                    main.post(() -> { if (!stopped) deliver(event, receivedAt); });
                }
            } catch (JSONException failure) {
                relayFailure();
            }
        }

        void relayFailure() {
            main.post(() -> {
                if (!stopped) fail("Voice service unavailable. Check connection and pairing token.");
            });
        }
    }

    private void deliver(JSONObject event, long receivedAt) {
        String type = event.optString("type");
        boolean terminal = "error".equals(type) || "closed".equals(type);
        int generation = session.generation;
        if (terminal) stopCall(false);
        sendEvent(generation, "JSON.parse(" + JSONObject.quote(event.toString()) + ")", terminal, receivedAt);
    }

    private void fail(String message) {
        if (session == null) return;
        int generation = session.generation;
        stopCall(true);
        sendEvent(generation, "{type:'error',text:" + JSONObject.quote(message) + "}", true, 0);
    }

    private void sendEvent(int generation, String event, boolean terminal, long receivedAt) {
        // If a suspended renderer cannot acknowledge native Stop, destroy it to release capture.
        Runnable abort = () -> {
            if (web != null && session == null) {
                destroyWeb();
                finish();
            }
        };
        if (terminal) main.postDelayed(abort, 1500);
        web.evaluateJavascript("window.onTrainEvent(" + event + "," + generation + "," + receivedAt + ")",
            terminal ? ignored -> main.removeCallbacks(abort) : null);
    }

    private void stopCall(boolean notifyRelay) {
        Session ended = session;
        if (ended == null) return;
        session = null;
        ended.stopped = true;
        if (ended.polling != null) ended.polling.cancel(false);
        main.removeCallbacks(ended.timeout);
        main.removeCallbacks(ended.checkAccess);
        if (ended.service) stopService(new Intent(this, CallService.class));
        if (ended.ready) {
            if (!ended.service) unregisterReceiver(ended.screen);
            else if (web != null) web.keepAudio(false);
            routeAudio(false);
        }
        if (notifyRelay && ended.call != null) io.execute(() -> {
            try { ended.call.stop(); }
            catch (IOException ignored) { /* Local teardown must not wait for the relay. */ }
        });
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        if (session != null) session.begin();
    }

    @Override protected void onPause() {
        resumed = false;
        super.onPause();
    }

    @Override protected void onStop() {
        if (session != null && session.ready && !session.service) fail("Enable notifications for background calls.");
        super.onStop();
    }

    private void destroyWeb() {
        if (web == null) return;
        ((ViewGroup) web.getParent()).removeView(web);
        web.destroy();
        web = null;
    }

    @Override protected void onDestroy() {
        stopCall(true);
        io.shutdown();
        destroyWeb();
        super.onDestroy();
    }
}
