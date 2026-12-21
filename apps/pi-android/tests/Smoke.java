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
    @Override public void onStart() {
        Bundle b=new Bundle();
        try {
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
            check("document.body.innerText.includes('host key mismatch')");
            check("document.querySelector('nav [data-id]')?.click()===undefined && !!document.querySelector('#message')");
            check("document.querySelector('#history').innerText.includes('Hello')");
            check("document.querySelector('#chat-title').textContent==='web' && document.documentElement.scrollWidth<=innerWidth");
            check("(()=>{const m=document.querySelector('#message');m.value='fixture only';m.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#follow').click();return true})()");
            check("document.querySelector('#history').innerText.includes('Fixture accepted')");
            check("(document.querySelector('#chat [data-settings]').click(),true)");
            check("document.querySelector('#settings').open && Object.keys(window.piSettings.values).length===35");
            check("document.querySelector('#settings').scrollWidth<=document.querySelector('#settings').clientWidth+1");
            b.putString("result","PASS: shared mobile UI, 35 settings, offline Alpha, rejected pin, direct Kikir fixture, follow-up"); finish(Activity.RESULT_OK,b);
        } catch(Throwable error) { b.putString("failure",error.toString()); finish(Activity.RESULT_CANCELED,b); }
    }
}
