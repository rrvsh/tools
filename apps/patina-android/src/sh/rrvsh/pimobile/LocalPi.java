package sh.rrvsh.pimobile;

import android.app.AlertDialog;
import android.content.*;
import android.net.Uri;
import android.os.*;
import android.widget.Toast;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

/** A single local RPC process. Switching idle chats resumes their own JSONL file. */
final class LocalPi {
    private final MainActivity activity;
    private final File home;
    private final SharedPreferences names;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Set<String> submitted = new HashSet<>();
    private final Map<String,Integer> pending = new HashMap<>();
    private final String[] model = {"--provider","openai-codex","--model","gpt-6.3-astra"};
    private String current="", live="";
    private volatile java.lang.Process process, login;
    private volatile boolean closed, signingIn;
    private boolean busy, loaded, stopped;
    private JSONArray messages=new JSONArray(), queue=new JSONArray();
    private int token, depth;
    private String viewing="";
    private AlertDialog challenge;

    LocalPi(MainActivity activity) {
        this.activity=activity;
        home=new File(activity.getNoBackupFilesDir(),"local-pi");
        names=activity.getSharedPreferences("local-sessions",Context.MODE_PRIVATE);
    }
    private static JSONObject json(Object... pairs) {
        JSONObject item=new JSONObject();
        try { for(int i=0;i<pairs.length;i+=2) item.put((String)pairs[i],pairs[i+1]); }
        catch(JSONException error) { throw new IllegalArgumentException(error); }
        return item;
    }
    void roster() {
        JSONArray rows=new JSONArray();
        for(String id:new TreeSet<>(names.getAll().keySet())) {
            rows.put(json("chat",id,"title",names.getString(id,""),"state",id.equals(current)&&busy ? "Working":"Waiting","background",0,"subagents",0,"compacting",false));
        }
        activity.emit("host","perseus",json("sessions",rows));
    }
    void leave() { viewing=""; }
    void create(int serial,String name) {
        if(name.isEmpty() || name.length()>80 || names.getAll().containsValue(name)) {
            activity.replyLocal(serial,409,"Choose a unique name (1–80 characters)."); return;
        }
        if(busy) { activity.replyLocal(serial,409,"Wait for the current local run to finish."); return; }
        String id=UUID.randomUUID().toString();
        if(!names.edit().putString(id,name).commit()) {activity.replyLocal(serial,502,"");return;}
        activity.replyLocal(serial,200,json("id","perseus:"+id).toString());
        roster();
    }
    private void notice(String message) {
        Toast.makeText(activity,message,Toast.LENGTH_LONG).show();
    }
    void select(String id,int token,int depth) {
        this.token=token; this.depth=depth; viewing=id;
        if(!names.contains(id)) return;
        stopped=false;
        if(current.equals(id) && process!=null && process.isAlive()) { if(loaded) render(); return; }
        if(busy) { notice("Another local session is running. Open it or wait for it to finish."); return; }
        if(process!=null) process.destroyForcibly();
        process=null; current=id; messages=new JSONArray(); queue=new JSONArray(); live=""; loaded=false;
        worker.execute(() -> {
            try {
                File dir=new File(home,"sessions/"+id); dir.mkdirs();
                File[] files=dir.listFiles((d,file)->file.endsWith(".jsonl"));
                if(files==null || files.length>1) throw new IOException();
                List<String> flags=new ArrayList<>(Arrays.asList(model));
                flags.add("--session-dir"); flags.add(dir.getAbsolutePath());
                if(files.length==1) { flags.add("--session"); flags.add(files[0].getAbsolutePath()); }
                java.lang.Process child=RuntimeFiles.start(activity,home,flags.toArray(new String[0]));
                ui.post(() -> {
                    if(closed || !current.equals(id) || process!=null) {child.destroyForcibly();return;}
                    process=child;
                    new Thread(() -> read(child)).start();
                    command(json("type","get_messages"));
                });
            } catch(Exception e) { ui.post(() -> {if(current.equals(id)) notice("Could not open the local session.");}); }
        });
    }
    private void read(java.lang.Process child) {
        new Thread(() -> {try(InputStream err=child.getErrorStream()) {byte[] buf=new byte[4096];while(err.read(buf)!=-1){} }catch(IOException ignored){} }).start();
        try(BufferedReader input=new BufferedReader(new InputStreamReader(child.getInputStream(),StandardCharsets.UTF_8))) {
            String line;
            while((line=input.readLine())!=null) {
                if(!line.startsWith("{")) continue;
                JSONObject event=new JSONObject(line);
                ui.post(() -> { if(process==child) update(event); });
            }
        } catch(Exception ignored) { child.destroyForcibly(); }
        ui.post(() -> {
            if(process!=child) return;
            process=null; busy=false; loaded=false;
            for(int serial:pending.values()) activity.replyLocal(serial,502,"");
            pending.clear(); roster();
            if(current.equals(viewing)) {
                notice("Local Pi stopped. Check chat before retrying.");
                activity.emit(stopped ? "stopped" : "offline",token,new JSONObject());
            }
        });
    }
    private void command(JSONObject request) {
        java.lang.Process child=process;
        if(child==null) return;
        worker.execute(() -> {
            try {
                OutputStream pipe=child.getOutputStream();
                pipe.write((request.toString()+"\n").getBytes(StandardCharsets.UTF_8)); pipe.flush();
            } catch(IOException e) {child.destroyForcibly();}
        });
    }
    void send(int serial,String id,String text,String mode,String key) {
        if(!current.equals(id) || !viewing.equals(id) || !loaded || process==null || !process.isAlive() || !submitted.add(key)) {
            activity.replyLocal(serial,502,""); return;
        }
        if(signingIn || !new File(home,".pi/agent/auth.json").isFile()) {
            submitted.remove(key); activity.replyLocal(serial,409,""); notice("Sign in with Settings → Local Pi first."); return;
        }
        pending.put(key,serial); busy=true; roster();
        command(json("id",key,"type","prompt","message",text,"streamingBehavior",mode));
    }
    private void update(JSONObject e) {
        String type=e.optString("type"); JSONObject data=e.optJSONObject("data");
        switch(type) {
            case "response":
                if("prompt".equals(e.optString("command"))) {
                    Integer serial=pending.remove(e.optString("id"));
                    boolean ok=e.optBoolean("success");
                    if(serial!=null) activity.replyLocal(serial,ok ? 202:409,"");
                    if(!ok) submitted.remove(e.optString("id"));
                    command(json("type","get_state"));
                } else if(data!=null && data.has("messages")) {
                    messages=data.optJSONArray("messages"); loaded=true;
                } else if(data!=null && data.has("isStreaming")) busy=data.optBoolean("isStreaming") || !pending.isEmpty();
                break;
            case "queue_update":
                queue=new JSONArray();
                for(String kind:new String[]{"steering","followUp"}) {
                    JSONArray items=e.optJSONArray(kind);
                    if(items!=null) for(int i=0;i<items.length();i++)
                        queue.put(json("mode",kind,"text",items.optString(i)));
                }
                break;
            case "agent_start": busy=true; break;
            case "message_update":
                JSONObject change=e.optJSONObject("assistantMessageEvent");
                if(change==null || !"text_delta".equals(change.optString("type"))) return;
                live+=change.optString("delta");
                if(current.equals(viewing)) activity.emit("turn",token,json("busy",true,"live",live,"queue",queue));
                return;
            case "message_end":
                live=""; if(e.has("message")) messages.put(e.optJSONObject("message"));
                break;
            case "agent_settled":
                busy=false; live=""; queue=new JSONArray(); command(json("type","get_messages"));
                if(!viewing.isEmpty() && !current.equals(viewing)) {select(viewing,token,depth);return;}
                break;
            default: return;
        }
        roster(); render();
    }
    private void render() {
        if(!current.equals(viewing) || !loaded || messages==null) return;
        JSONArray rows=new JSONArray(); int start=Math.max(0,messages.length()-depth);
        for(int i=start;i<messages.length();i++) {
            JSONObject msg=messages.optJSONObject(i); if(msg==null) continue;
            String role=msg.optString("role"); StringBuilder text=new StringBuilder();
            JSONArray blocks=msg.optJSONArray("content");
            if(blocks==null) text.append(msg.optString("content",msg.optString("output")));
            else for(int j=0;j<blocks.length();j++) {
                JSONObject block=blocks.optJSONObject(j);
                if(block!=null && "text".equals(block.optString("type"))) text.append(block.optString("text"));
            }
            if(msg.has("errorMessage")) text.append("\n").append(msg.optString("errorMessage"));
            if(text.length()==0) continue;
            String label=role.equals("user") ? "You" : role.equals("assistant") ? "Pi" : "> "+msg.optString("toolName",role);
            rows.put(json("id","local-"+i,"text",text.toString(),"label",label,"tool",role.equals("toolResult"),"failed",msg.optBoolean("isError")));
        }
        activity.emit("turn",token,json("messages",rows,"more",start>0 && depth<256,"busy",busy,"queue",queue,"live",live));
    }
    void settings() {
        boolean signed=new File(home,".pi/agent/auth.json").isFile();
        new AlertDialog.Builder(activity).setTitle("Local Pi / perseus")
            .setMessage("OpenAI Codex · GPT-6.3 Astra\n\n"+(signed ? "Credentials saved on this phone." : "Sign in on this phone to start prompting.")+"\n\nLocal sessions share an app-private workspace. Tools can read and change app data. Only run trusted tasks.")
            .setNegativeButton("Close",null).setPositiveButton(signingIn ? "Show code" : "Sign in",(d,w) -> {
                if(signingIn) { if(challenge!=null) challenge.show(); return; }
                if(busy) {notice("Wait for Pi to finish first.");return;}
                signingIn=true; notice("Requesting device code…"); new Thread(this::login).start();
            }).setNeutralButton("Stop session",(d,w) -> {
                if (process!=null) { stopped=true; process.destroyForcibly(); }
            }).show();
    }
    private void login() {
        boolean ok=false;
        try {
            java.lang.Process child=RuntimeFiles.start(activity,home,new String[]{"login"}); login=child;
            if(closed) {child.destroyForcibly();return;}
            try(BufferedReader in=new BufferedReader(new InputStreamReader(child.getInputStream(),StandardCharsets.UTF_8))) {
                String line;
                while((line=in.readLine())!=null) {
                    JSONObject result=new JSONObject(line);
                    if(result.optBoolean("ok")) {ok=true;break;}
                    String code=result.getString("code");
                    ui.post(() -> {
                        if(closed) return;
                        challenge=new AlertDialog.Builder(activity).setTitle("OpenAI device code").setMessage(code+"\n\nEnter this code at auth.openai.com/codex/device. Never share it.")
                            .setPositiveButton("Open browser",(d,w) -> activity.startActivity(new Intent(Intent.ACTION_VIEW,Uri.parse("https://auth.openai.com/codex/device"))))
                            .setNegativeButton("Cancel",(d,w) -> child.destroyForcibly()).show();
                    });
                }
            }
        } catch(Exception ignored) { /* Never log the credential response. */ }
        finally {
            if(login!=null) login.destroyForcibly(); login=null;
            final boolean success=ok;
            ui.post(() -> {
                signingIn=false; if(closed)return;
                if(challenge!=null) challenge.dismiss(); challenge=null;
                notice(success ? "Signed in on Perseus" : "Sign-in did not complete.");
                if(success && process!=null && !busy) {
                    process.destroyForcibly(); process=null;
                    if(!viewing.isEmpty()) select(viewing,token,depth);
                }
            });
        }
    }
    void close() {
        closed=true; if(process!=null) process.destroyForcibly(); process=null; if(login!=null) login.destroyForcibly(); worker.shutdownNow();
    }
}
