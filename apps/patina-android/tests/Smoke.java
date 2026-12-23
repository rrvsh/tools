package sh.rrvsh.pimobile.test;

import android.app.*;
import android.content.*;
import android.os.*;
import android.view.*;
import android.widget.*;

/** Run only on the disposable emulator, with a read-only fixture or the operator's own chat. */
public class Smoke extends Instrumentation {
    Activity activity;
    String chat;
    @Override public void onCreate(Bundle args) { chat=args.getString("chat","web"); start(); }
    void check(String expression) throws Exception {
        long end = SystemClock.uptimeMillis()+18000;
        do {
            java.util.concurrent.CountDownLatch called=new java.util.concurrent.CountDownLatch(1);
            String[] result={null};
            runOnMainSync(() -> {
                android.webkit.WebView web=(android.webkit.WebView)((ViewGroup)((ViewGroup)activity.findViewById(android.R.id.content)).getChildAt(0)).getChildAt(0);
                web.evaluateJavascript("(()=>{try{return !!("+expression+")}catch(e){return false}})()",value->{result[0]=value; called.countDown();});
            });
            called.await(2,java.util.concurrent.TimeUnit.SECONDS);
            if ("true".equals(result[0])) return;
            SystemClock.sleep(200);
        } while(SystemClock.uptimeMillis()<end);
        throw new AssertionError("missing "+expression);
    }
    void runtime() throws Exception {
        android.content.Context ctx=getTargetContext();
        java.io.File home=java.nio.file.Files.createTempDirectory(ctx.getCacheDir().toPath(),"runtime-test").toFile();
        java.io.File agent=new java.io.File(home,".pi/agent"); agent.mkdirs();
        String config="{\"providers\":{\"fixture\":{\"baseUrl\":\"http://10.0.2.2:18874/v1\",\"api\":\"openai-completions\",\"apiKey\":\"test-only\",\"models\":[{\"id\":\"fake\",\"name\":\"Fake\"}]}}}";
        java.nio.file.Files.write(new java.io.File(agent,"models.json").toPath(),config.getBytes());
        java.io.File phone=new java.io.File(ctx.getNoBackupFilesDir(),"local-pi/.pi/agent");phone.mkdirs();
        java.nio.file.Files.write(new java.io.File(phone,"models.json").toPath(),config.getBytes());
        java.nio.file.Files.write(new java.io.File(phone,"auth.json").toPath(),"{}".getBytes());
        ctx.getSharedPreferences("local-sessions",0).edit().clear().commit();
        String session=null;
        for(int run=0;run<2;run++) {
            String[] flags=run==0 ? new String[]{"--provider","fixture","--model","fake"} : new String[]{"--session",session};
            java.lang.Process pi=(java.lang.Process)Class.forName("sh.rrvsh.pimobile.RuntimeFiles").getMethod("start",android.content.Context.class,java.io.File.class,String[].class).invoke(null,ctx,home,flags);
            Thread deadline=new Thread(() -> {
                try {Thread.sleep(40000);pi.destroyForcibly();}catch(InterruptedException ignored){}
            }); deadline.start();
            StringBuilder errors=new StringBuilder();
            new Thread(() -> {
                try(java.io.BufferedReader err=new java.io.BufferedReader(new java.io.InputStreamReader(pi.getErrorStream()))) {
                    String s; while((s=err.readLine())!=null)if(errors.length()<1200)errors.append(s.substring(0,Math.min(250,s.length()))).append(" ");
                }catch(Exception ignored){}
            }).start();
            try {
                java.io.PrintWriter writer=new java.io.PrintWriter(pi.getOutputStream(),true);
                java.io.BufferedReader reader=new java.io.BufferedReader(new java.io.InputStreamReader(pi.getInputStream()));
                writer.println(run==0 ? "{\"type\":\"prompt\",\"message\":\"fixture task\"}" : "{\"type\":\"get_messages\"}");
                String line, last="";
                boolean ok=false;
                while((line=reader.readLine())!=null) {
                    if(!line.startsWith("{"))continue;
                    org.json.JSONObject data=new org.json.JSONObject(line);
                    String type=data.optString("type"); last=line.substring(0,Math.min(line.length(),500));
                    if(type.equals("response")&&!data.optBoolean("success"))throw new AssertionError(last);
                    if(type.equals("agent_settled"))writer.println("{\"type\":\"get_state\"}");
                    if(type.equals("message_end")&&line.contains("errorMessage"))throw new AssertionError(line.substring(Math.max(0,line.length()-500)));
                    if(type.equals("response") && data.optString("command").equals("get_state")) {
                        session=data.getJSONObject("data").getString("sessionFile");
                        String actual=new String(java.nio.file.Files.readAllBytes(new java.io.File(home,"workspace/proof.txt").toPath()));
                        if(!actual.trim().equals("edited-on-android"))throw new AssertionError("edit failed: "+actual);
                        ok=true;break;
                    }
                    if(type.equals("response") && data.optString("command").equals("get_messages")) {
                        if(!line.contains("fixture task") || !line.contains("local proof complete"))throw new AssertionError("resume failed "+last);
                        ok=true;break;
                    }
                }
                if(!ok)throw new AssertionError("Pi exited: "+errors+" "+last);
            }finally {deadline.interrupt();pi.destroyForcibly();pi.waitFor();}
        }
    }
    @Override public void onStart() {
        Bundle b=new Bundle();
        try {
            runtime();
            Class<?> peer=Class.forName("sh.rrvsh.pimobile.Bridge");
            for(String name : new String[]{"ADDRESSES","PINS","PORTS"}) {
                java.lang.reflect.Field field=peer.getDeclaredField(name); field.setAccessible(true);
                if(name.equals("ADDRESSES"))java.util.Arrays.fill((String[])field.get(null),"10.0.2.2");
                if(name.equals("PINS"))((String[])field.get(null))[1]="AAAAC3NzaC1lZDI1NTE5AAAAIO3K6XDpJsdizdODOrKhgcp0k+feuS0XKf1RUMDiWK91";
                if(name.equals("PORTS")) {
                    int[] ports=(int[])field.get(null); ports[0]=18872; ports[1]=18873; ports[2]=18873;
                }
            }
            java.lang.reflect.Method key=peer.getDeclaredMethod("publicLine"); key.setAccessible(true);
            String line=(String)key.invoke(null);
            if(!line.startsWith("restrict,command=\"zmx-pickerd peer\" ecdsa-sha2-nistp256 ") || !line.equals(key.invoke(null)))throw new AssertionError("bad enrollment line");
            Intent intent = new Intent().setClassName("sh.rrvsh.pimobile", "sh.rrvsh.pimobile.MainActivity").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity=startActivitySync(intent);
            java.lang.reflect.Field local=activity.getClass().getDeclaredField("local");local.setAccessible(true);
            Object session=local.get(activity);
            java.lang.reflect.Field model=session.getClass().getDeclaredField("model");model.setAccessible(true);
            String[] flags=(String[])model.get(session); flags[1]="fixture"; flags[3]="fake";
            check("document.body.innerText.includes('host key mismatch')");
            check("document.querySelector('nav [data-id]')?.click()===undefined && !!document.querySelector('#message')");
            check("document.querySelector('#history').innerText.includes('Hello')");
            check("document.querySelector('#chat-title').textContent==='web' && document.documentElement.scrollWidth<=innerWidth");
            check("(()=>{const m=document.querySelector('#message');m.value='fixture only';m.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#follow').click();return true})()");
            check("document.querySelector('#history').innerText.includes('Fixture accepted')");
            check("(document.querySelector('#chat [data-settings]').click(),true)");
            check("document.querySelector('#settings').open && Object.keys(window.piSettings.values).length===35");
            check("document.querySelector('#settings').scrollWidth<=document.querySelector('#settings').clientWidth+1");
            check("(document.querySelector('#settings header button').click(),true)");
            check("!document.querySelector('#settings').open");
            check("(document.querySelector('#back').click(),true)");
            check("!document.querySelector('#message')");
            check("(document.querySelector('button[data-host=perseus]').click(),true)");
            check("document.querySelector('#new-session').open");
            check("(()=>{const n=document.querySelector('#new-name');n.value='android proof';n.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#new-create').click();return true})()");
            check("document.querySelector('#chat-title').textContent==='android proof' && document.querySelector('#status').dataset.state==='idle'");
            check("(()=>{const m=document.querySelector('#message');m.value='fixture task';m.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#send').click();return true})()");
            check("document.querySelector('#history').innerText.includes('local proof complete') && !document.querySelector('#message').value");
            check("document.querySelector('#status').dataset.state==='idle'");
            check("(document.querySelector('#back').click(),true)");
            check("!document.querySelector('#message')");
            check("(document.querySelector('button[data-host=perseus]').click(),true)");
            check("document.querySelector('#new-session').open");
            check("(()=>{const n=document.querySelector('#new-name');n.value='clean chat';n.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#new-create').click();return true})()");
            check("document.querySelector('#chat-title').textContent==='clean chat' && document.querySelector('#status').dataset.state==='idle' && !document.querySelector('#history').innerText.includes('fixture task')");
            check("(document.querySelector('#back').click(),true)");
            check("!document.querySelector('#message')");
            check("([...document.querySelectorAll('.session-title')].find(el=>el.textContent==='android proof').click(),true)");
            check("document.querySelector('#chat-title').textContent==='android proof' && document.querySelector('#history').innerText.includes('local proof complete')");
            b.putString("result","PASS: two isolated chats + reopen, local chat creation + composer, local Pi shell, edit, process restart + history, shared mobile UI, 35 settings, offline Alpha, rejected pin, direct Kikir fixture, follow-up"); finish(Activity.RESULT_OK,b);
        } catch(Throwable error) { b.putString("failure",String.valueOf(error.getCause()==null ? error : error.getCause())); finish(Activity.RESULT_CANCELED,b); }
    }
}
