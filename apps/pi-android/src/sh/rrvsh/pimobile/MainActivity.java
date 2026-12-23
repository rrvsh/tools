package sh.rrvsh.pimobile;

import android.app.*;
import android.content.*;
import android.net.Uri;
import android.os.*;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import org.json.*;

public final class MainActivity extends Activity {
    private static final String ORIGIN = "https://appassets.androidplatform.net";
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<String,Bridge> peers = new HashMap<>();
    private final Map<String,Set<String>> runtimes = new HashMap<>();
    private SharedPreferences prefs;
    private WebView web;
    private LocalPi local;
    private Bridge watch;
    private boolean ready, active;
    private int generation;
    private String selected = "", export;
    private ValueCallback<Uri[]> file;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("perseus", MODE_PRIVATE);
        local = new LocalPi(this);
        web = new WebView(this);
        web.setBackgroundColor(0xff000000);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            FrameLayout outer = new FrameLayout(this);
            outer.setOnApplyWindowInsetsListener((v,insets) -> {
                android.graphics.Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
                v.setPadding(i.left,i.top,i.right,i.bottom); return WindowInsets.CONSUMED;
            });
            outer.addView(web); setContentView(outer);
        } else setContentView(web);
        WebSettings config = web.getSettings();
        config.setAllowFileAccess(false); config.setAllowContentAccess(false);
        config.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        config.setJavaScriptEnabled(true); config.setCacheMode(WebSettings.LOAD_NO_CACHE);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view,WebResourceRequest request) {
                Uri uri=request.getUrl();
                if (request.isForMainFrame() && request.hasGesture() && "https".equals(uri.getScheme()) && !ORIGIN.equals("https://"+uri.getAuthority())) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW,uri).addCategory(Intent.CATEGORY_BROWSABLE)); }
                    catch (ActivityNotFoundException ignored) { }
                }
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view,WebResourceRequest request) {
                // Never expose the native bridge to a network document or nested frame.
                String url=request.getUrl().toString();
                if (url.startsWith(ORIGIN+"/") && request.getMethod().equals("GET")) {
                    String path=url.substring(ORIGIN.length()+1);
                    if (path.matches("index\\.html|[a-z]+\\.(js|css)|font\\.ttf") && request.isForMainFrame()==path.equals("index.html")) {
                        String type=path.endsWith(".js") ? "application/javascript" : path.endsWith(".css") ? "text/css" : path.endsWith(".ttf") ? "font/ttf" : "text/html";
                        Map<String,String> headers = new HashMap<>();
                        headers.put("Content-Security-Policy","default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
                        headers.put("X-Content-Type-Options","nosniff");
                        try { return new WebResourceResponse(type,"UTF-8",200,"OK",headers,getAssets().open(path)); }
                        catch (IOException ignored) { }
                    }
                }
                return new WebResourceResponse("text/plain","UTF-8",403,"Blocked",Collections.emptyMap(),new ByteArrayInputStream(new byte[0]));
            }
        });
        web.setWebChromeClient(new WebChromeClient(){
            @Override public boolean onShowFileChooser(WebView view,ValueCallback<Uri[]> callback,FileChooserParams params) {
                if(file!=null) file.onReceiveValue(null);
                file=callback;
                startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("application/json"),1);
                return true;
            }
        });
        web.addJavascriptInterface(new Phone(),"Peer");
        web.loadUrl(ORIGIN+"/index.html");
    }
    @Override protected void onActivityResult(int request,int result,Intent intent) {
        super.onActivityResult(request,result,intent);
        Uri uri=result==RESULT_OK && intent!=null ? intent.getData() : null;
        if (uri!=null && !"content".equals(uri.getScheme())) uri=null;
        if (request==1 && file!=null) { file.onReceiveValue(uri==null ? null : new Uri[]{uri}); file=null; }
        if (request==2 && export!=null) {
            if (uri!=null) try (OutputStream out=getContentResolver().openOutputStream(uri,"wt")) {
                out.write(export.getBytes(StandardCharsets.UTF_8));
            } catch (Exception e) { Toast.makeText(this,"Export failed",Toast.LENGTH_LONG).show(); }
            export=null;
        }
    }
    @Override public void onBackPressed() { if(web.canGoBack()) web.goBack(); else super.onBackPressed(); }
    @Override public void onStart() {
        super.onStart(); active=true; web.onResume();
        if(ready) { discover(); web.evaluateJavascript("connect()",null); }
    }
    @Override public void onStop() { active=false; disconnect(); web.onPause(); super.onStop(); }
    @Override public void onDestroy() { local.close(); web.removeJavascriptInterface("Peer"); web.destroy(); super.onDestroy(); }
    private void disconnect() {
        generation++; selected=""; local.leave();
        for (Bridge peer : peers.values()) peer.close();
        peers.clear(); runtimes.clear();
        if(watch!=null) watch.close(); watch=null;
    }
    void replyLocal(int serial,int status,String body) {
        JSONObject result=object("status",status);
        try { result.put("body",body); } catch(JSONException ignored) {return;}
        emit("reply",serial,result);
    }
    void emit(String type,Object key,JSONObject data) {
        if (isDestroyed() || (!active && !type.equals("reply"))) return;
        String args = new JSONArray().put(type).put(key).put(data).toString();
        web.evaluateJavascript("window.phoneReceive(...JSON.parse("+JSONObject.quote(args)+"))",null);
    }
    private void discover() {
        disconnect(); if(!active) return;
        local.roster();
        for(String host:Bridge.NODES) {
            if(prefs.getBoolean(host,true)) startPeer(host);
            else emit("host",host,object("error","disabled"));
        }
    }
    private static JSONObject object(String field,Object value) {
        try { return new JSONObject().put(field,value); } catch(JSONException e) { throw new IllegalArgumentException(e); }
    }
    private void startPeer(String host) {
        Bridge source = new Bridge(host); peers.put(host,source);
        emit("host",host,object("error","connecting"));
        new Thread(() -> {
            try {
                source.start();
                while (!source.stopped) {
                    JSONObject snapshot=source.local();
                    JSONArray rows=snapshot.getJSONArray("sessions"); Set<String> ids=new HashSet<>();
                    for(int i=0;i<rows.length();i++) ids.add(rows.getJSONObject(i).getString("chat"));
                    main.post(() -> {
                        if (peers.get(host)!=source) return;
                        runtimes.put(host,ids); emit("host",host,snapshot);
                    });
                    Thread.sleep(5000);
                }
            } catch(Exception e) {
                source.close();
                main.post(() -> {
                    if(peers.get(host)!=source) return;
                    runtimes.remove(host);
                    emit("host",host,object("error",source.mismatch ? "host key mismatch" : source.unpaired ? "pair in Settings" : "unavailable"));
                    if(!source.mismatch && !source.unpaired) main.postDelayed(() -> {
                        if(peers.get(host)==source) startPeer(host);
                    },10000);
                });
            }
        }).start();
    }
    private void hostsDialog() {
        LinearLayout panel=new LinearLayout(this); panel.setOrientation(LinearLayout.VERTICAL);
        int pad=(int)(16*getResources().getDisplayMetrics().density); panel.setPadding(pad,pad,pad,pad);
        Map<String,CheckBox> enabled=new LinkedHashMap<>();
        for(String host:Bridge.NODES) {
            CheckBox box=new CheckBox(this); box.setText(host); box.setChecked(prefs.getBoolean(host,true));
            enabled.put(host,box); panel.addView(box);
        }
        new AlertDialog.Builder(this).setTitle("Direct SSH / Tailscale").setView(panel).setNegativeButton("Cancel",null)
            .setNeutralButton("Copy public key",(dialog,which) -> new Thread(() -> {
                try {
                    String line=Bridge.publicLine();
                    main.post(() -> getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("Perseus Pi",line)));
                } catch(Exception e) { main.post(() -> Toast.makeText(this,"Keystore unavailable",Toast.LENGTH_LONG).show()); }
            }).start()).setPositiveButton("Save",(dialog,which) -> {
                SharedPreferences.Editor prefsEdit=prefs.edit();
                for(String host:enabled.keySet()) prefsEdit.putBoolean(host,enabled.get(host).isChecked());
                prefsEdit.apply(); discover(); web.evaluateJavascript("connect()",null);
            }).show();
    }
    public final class Phone {
        @JavascriptInterface public String hosts() {
            JSONArray hosts=new JSONArray().put("perseus");
            for(String host:Bridge.NODES) hosts.put(host);
            return hosts.toString();
        }
        @JavascriptInterface public void localSettings() {main.post(() -> {if(active) local.settings();});}
        @JavascriptInterface public void ready() { main.post(() -> {ready=true; discover();}); }
        @JavascriptInterface public void configure() { main.post(() -> {if(active) hostsDialog();}); }
        @JavascriptInterface public void exportSettings(String json) {
            if (json.length()>65536) return;
            main.post(() -> {
                if(!active) return;
                export=json;
                startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT).setType("application/json").putExtra(Intent.EXTRA_TITLE,"pi-settings.json"),2);
            });
        }
        @JavascriptInterface public synchronized String settings(String update) throws JSONException {
            JSONObject state=new JSONObject(prefs.getString("web","{\"revision\":\"0\",\"overrides\":{}}"));
            if(!update.isEmpty()) {
                if(update.length()>65536) throw new JSONException("Settings too large");
                JSONObject next=new JSONObject(update);
                if(!state.getString("revision").equals(next.getString("revision"))) throw new JSONException("Stale settings");
                state.put("revision",UUID.randomUUID().toString()).put("overrides",next.getJSONObject("overrides"));
                if(!prefs.edit().putString("web",state.toString()).commit()) throw new JSONException("Settings not saved");
            }
            return state.toString();
        }
        @JavascriptInterface public void select(int token,String route,int count) {
            main.post(() -> {
                if (!active) return;
                generation=token; selected=route;
                if(watch!=null) watch.close(); watch=null;
                local.leave();
                if(route.isEmpty()) return;
                String[] parts=route.split(":",2);
                if(parts.length==2 && parts[0].equals("perseus") && Bridge.validId(parts[1]) && count>=1 && count<=256) {
                    local.select(parts[1],token,count); return;
                }
                if(parts.length!=2 || !peers.containsKey(parts[0]) || !Bridge.validId(parts[1]) || count<1 || count>256) {
                    emit("offline",token,new JSONObject()); return;
                }
                Bridge source=new Bridge(parts[0]); watch=source;
                new Thread(() -> {
                    try {
                        source.start();
                        source.watch(parts[1],count,frame -> main.post(() -> {
                            if (watch==source && generation==token) emit("turn",token,frame);
                        }));
                    } catch(Exception e) {
                        source.close(); main.post(() -> {
                            if(watch==source) {watch=null; emit("offline",token,new JSONObject());}
                        });
                    }
                }).start();
            });
        }
        @JavascriptInterface public void submit(int serial,String path,String body) {
            main.post(() -> {
                boolean create=path.startsWith("/sessions/");
                String route=path.substring(path.lastIndexOf('/')+1);
                String[] parts=route.split(":",2); String host=parts[0];
                if(host.equals("perseus")) {
                    try {
                        if(!active || body.length()>65536) throw new JSONException("Inactive");
                        JSONObject msg=new JSONObject(body);
                        String key=msg.getString("key");
                        if(!key.matches("[a-f0-9]{32}")) throw new JSONException("Invalid key");
                        if(create && path.equals("/sessions/perseus")) local.create(serial,msg.getString("name").trim());
                        else {
                            String text=msg.getString("text"), mode=msg.getString("mode");
                            if(!path.equals("/messages/"+selected) || parts.length!=2 || !Bridge.validId(parts[1]) ||
                                text.trim().isEmpty() || text.length()>8000 || !mode.matches("steer|followUp")) throw new JSONException("Invalid message");
                            local.send(serial,parts[1],text,mode,key);
                        }
                    } catch(JSONException invalid) {reply(serial,400,"Invalid request.");}
                    return;
                }
                Bridge peer=create ? peers.get(host) : watch;
                if(!active || peer==null || peer.stopped || !peer.host.equals(host) || body.length()>65536 ||
                    (create ? !runtimes.containsKey(host) || parts.length!=1 : !selected.equals(route) || parts.length!=2 || !Bridge.validId(parts[1]))) {
                    reply(serial,503,""); return;
                }
                new Thread(() -> {
                    try {
                        JSONObject msg=new JSONObject(body);
                        String text=msg.getString(create ? "name" : "text"), key=msg.getString("key"), mode=msg.optString("mode","steer");
                        if(text.trim().isEmpty() || text.length()>8000 || !key.matches("[a-f0-9]{32}") || !mode.matches("steer|followUp")) throw new IOException();
                        String answer=peer.post(create,create ? host : parts[1],text,mode,key);
                        if(create && Bridge.validId(answer)) reply(serial,200,object("id",host+":"+answer).toString());
                        else if(!create && answer.isEmpty()) reply(serial,202,"");
                        else reply(serial,409,answer);
                    } catch(Exception failure) { reply(serial,502,""); }
                }).start();
            });
        }
        private void reply(int serial,int status,String body) {
            main.post(() -> replyLocal(serial,status,body));
        }
    }
}
