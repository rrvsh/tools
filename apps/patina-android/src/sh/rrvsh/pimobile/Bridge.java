package sh.rrvsh.pimobile;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import com.trilead.ssh2.Connection;
import com.trilead.ssh2.Session;
import com.trilead.ssh2.signature.ECDSASHA2Verify;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.security.spec.ECGenParameterSpec;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

/** One direct, pinned SSH peer. No fleet requests and no shell interpolation. */
final class Bridge {
    static final String[] NODES = {"alpha", "kikir", "nemesis"};
    static final String[] PINS = {
        "AAAAC3NzaC1lZDI1NTE5AAAAIM8wLSVTv2/4n5vgZxWXnGT/mHpCqBCareAg7t6yoE9W",
        "AAAAC3NzaC1lZDI1NTE5AAAAIIRU3eMWQyYQD6duRSJFcU3mWOniVaL7xuSoM4NKorlV",
        "AAAAC3NzaC1lZDI1NTE5AAAAIOM5K6SV4mAjtRB/OJOpyirgpHxJrOqaS7ZbbedNLYFV"
    };
    static final int[] PORTS = {22, 22, 22};
    static final String[] ADDRESSES = {"alpha.tail26e972.ts.net", "kikir.tail26e972.ts.net", "nemesis.tail26e972.ts.net"};
    private static final String ALIAS = "pi-perseus-peer-v1";
    private static final ScheduledExecutorService deadlines = Executors.newScheduledThreadPool(3);
    static synchronized KeyPair identity() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore"); store.load(null);
        if (store.containsAlias(ALIAS)) return new KeyPair(store.getCertificate(ALIAS).getPublicKey(), (PrivateKey)store.getKey(ALIAS,null));
        KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC,"AndroidKeyStore");
        generator.initialize(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1")).setDigests(KeyProperties.DIGEST_SHA256).build());
        return generator.generateKeyPair();
    }
    static String publicLine() throws Exception {
        PublicKey publicKey = identity().getPublic();
        byte[] blob = ECDSASHA2Verify.getVerifierForKey((java.security.interfaces.ECKey)publicKey).encodePublicKey(publicKey);
        return "restrict,command=\"zmx-pickerd peer\" ecdsa-sha2-nistp256 " + Base64.getEncoder().encodeToString(blob) + " perseus-pi";
    }
    static boolean validId(String id) {
        return id.matches("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}");
    }
    final String host;
    final int index;
    private final Connection connection;
    volatile boolean stopped, unpaired, mismatch;
    Bridge(String host) {
        index = Arrays.asList(NODES).indexOf(host);
        if (index < 0) throw new IllegalArgumentException();
        this.host = host; connection = new Connection(ADDRESSES[index], PORTS[index]);
    }
    void start() throws Exception {
        KeyPair pair = identity();
        connection.setServerHostKeyAlgorithms(new String[]{"ssh-ed25519"});
        connection.connect((h,p,algorithm,key) -> {
            mismatch = !"ssh-ed25519".equals(algorithm) || !MessageDigest.isEqual(key,Base64.getDecoder().decode(PINS[index]));
            return !mismatch;
        },6000,9000);
        if (stopped) throw new IOException();
        if (!connection.authenticateWithPublicKey("rafiq",pair)) { unpaired = true; throw new IOException(); }
    }
    interface Sink { void frame(JSONObject frame); }
    private JSONObject exchange(JSONObject request,Sink sink) throws Exception {
        if (stopped) throw new IOException();
        ScheduledFuture<?> timeout = deadlines.schedule(connection::close, "create-named".equals(request.optString("op")) ? 50 : 20,TimeUnit.SECONDS);
        Session channel = null;
        try {
            channel = connection.openSession(); channel.execCommand("zmx-pickerd peer");
            OutputStream out = channel.getStdin();
            out.write((request.toString()+"\n").getBytes(StandardCharsets.UTF_8)); out.flush();
            // Keep stdin open: EOF cancels a peer watch.
            Reader in = new BufferedReader(new InputStreamReader(channel.getStdout(),StandardCharsets.UTF_8));
            while (!stopped) {
                StringBuilder line = new StringBuilder();
                int c;
                while ((c=in.read())!=-1 && c!='\n') {
                    if (line.length()>=6000000) throw new IOException();
                    line.append((char)c);
                }
                if (c<0) break;
                JSONObject data = new JSONObject(line.toString());
                if (sink==null) return data;
                timeout.cancel(false); sink.frame(data);
            }
            throw new IOException();
        } finally { timeout.cancel(false); if (channel!=null) channel.close(); }
    }
    JSONObject local() throws Exception {
        JSONObject snapshot = exchange(new JSONObject().put("op","local"),null);
        if (!snapshot.getBoolean("local") || !host.equals(snapshot.getString("name")) || !"Reachable".equals(snapshot.getString("state"))) throw new IOException();
        JSONArray sessions = snapshot.getJSONArray("sessions"), rows = new JSONArray();
        for (int i=0;i<sessions.length();i++) {
            JSONObject row = sessions.getJSONObject(i);
            if (!validId(row.optString("chat"))) continue;
            JSONObject summary = new JSONObject();
            for (String field : new String[]{"chat","title","state","background","subagents","compacting"})
                summary.put(field,row.opt(field));
            rows.put(summary);
        }
        return new JSONObject().put("sessions",rows);
    }
    void watch(String id,int count,Sink sink) throws Exception {
        if (!validId(id)) throw new IllegalArgumentException();
        exchange(new JSONObject().put("op","watch").put("runtime",id).put("count",count),sink);
    }
    void close() { stopped=true; new Thread(connection::close).start(); }
    String post(boolean create,String target,String text,String mode,String key) throws Exception {
        JSONObject request = new JSONObject();
        if (create) {
            if (!host.equals(target)) throw new IllegalArgumentException();
            request.put("op","create-named").put("host",host).put("request",new JSONObject().put("key",key).put("name",text));
        } else {
            if (!validId(target)) throw new IllegalArgumentException();
            request.put("op","send").put("runtime",target).put("mode",mode).put("key",key).put("text",text);
        }
        JSONObject result = exchange(request,null);
        if (!create && result.optBoolean("accepted")) return "";
        if (!create && Boolean.FALSE.equals(result.opt("accepted"))) return "rejected";
        if (create && validId(result.optString("id"))) return result.getString("id");
        if ("conflict".equals(result.optString("error"))) return "Name taken or move pending.";
        if ("invalid".equals(result.optString("error"))) return "Invalid session name.";
        throw new IOException();
    }
}
