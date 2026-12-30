package sh.rrv.trainvoice;

import java.io.*;
import java.net.*;
import java.security.cert.Certificate;
import java.util.*;
import java.util.concurrent.*;
import javax.net.ssl.HttpsURLConnection;
import static java.nio.charset.StandardCharsets.UTF_8;

public final class VoiceCallTest {
    private static final List<Fake> requests = new ArrayList<>();
    private static int status = 200;
    private static byte[] response = "[]".getBytes(UTF_8);

    private static final class Fake extends HttpsURLConnection {
        final ByteArrayOutputStream body = new ByteArrayOutputStream();
        boolean disconnected;
        Fake(URL url) { super(url); requests.add(this); }
        public int getResponseCode() { return status; }
        public OutputStream getOutputStream() { return body; }
        public InputStream getInputStream() { return new ByteArrayInputStream(response); }
        public void connect() { throw new AssertionError(); }
        public void disconnect() { disconnected = true; }
        public boolean usingProxy() { return false; }
        public String getCipherSuite() { throw new AssertionError(); }
        public Certificate[] getServerCertificates() { throw new AssertionError(); }
        public Certificate[] getLocalCertificates() { throw new AssertionError(); }
    }

    public static void main(String[] args) throws Exception {
        URL.setURLStreamHandlerFactory(protocol -> new URLStreamHandler() {
            protected URLConnection openConnection(URL url) { return new Fake(url); }
        });
        String token = UUID.randomUUID().toString().replace("-", "");
        for (String invalid : new String[] {null, "", " " + token, token.substring(1), "A" + token.substring(1)}) {
            try { new VoiceCall(invalid, "", null); throw new AssertionError(); }
            catch (IllegalArgumentException expected) { }
        }
        VoiceCall call = new VoiceCall(token, "", null);
        call.start("\"offer\\r\\n\"");
        assert "[]".equals(call.events());
        call.stop();
        assert requests.size() == 3;
        String id = requests.get(0).getRequestProperty("X-Voice-Call");
        assert UUID.fromString(id).version() == 4;
        String[] bodies = {"{\"type\":\"start\",\"sdp\":\"offer\\r\\n\"}", "", "{\"type\":\"stop\"}"};
        for (int i = 0; i < requests.size(); i++) {
            Fake req = requests.get(i);
            assert req.getURL().toString().equals("https://nemesis.tail26e972.ts.net:8455" + (i == 1 ? "/events" : "/send"));
            assert req.getRequestMethod().equals(i == 1 ? "GET" : "POST");
            assert ("Bearer " + token).equals(req.getRequestProperty("Authorization"));
            assert id.equals(req.getRequestProperty("X-Voice-Call"));
            assert !req.getInstanceFollowRedirects() && !req.getUseCaches() && req.disconnected;
            assert bodies[i].equals(req.body.toString("UTF-8"));
        }
        status = 302;
        try { new VoiceCall(token, "", null).start("\"offer\""); throw new AssertionError(); }
        catch (IOException expected) { }
        assert requests.size() == 4 && !id.equals(requests.get(3).getRequestProperty("X-Voice-Call"));
        System.out.println("Offline HTTPS contract passed");
        voices(token);
        controls(token);
        updates();
        lease(token);
    }

    private static void voices(String token) throws Exception {
        requests.clear();
        status = 200;
        assert VoiceCall.validVoice("", "");
        assert VoiceCall.validVoice("", String.join("", Collections.nCopies(500, "a")));
        assert !VoiceCall.validVoice("", String.join("", Collections.nCopies(501, "a")));
        assert !VoiceCall.validVoice("", "  ");
        assert !VoiceCall.validVoice("unknown", "");
        assert !VoiceCall.validVoice("halo", "A soft voice");
        try { new VoiceCall(token, "halo", "\"prompt\""); throw new AssertionError(); }
        catch (IllegalArgumentException expected) { }
        assert requests.isEmpty();
        VoiceCall builtin = new VoiceCall(token, "halo", null);
        builtin.start("\"offer\"");
        builtin.stop();
        VoiceCall custom = new VoiceCall(token, "", "\"Warm, \\\"soft\\\"\\nvoice\"");
        custom.start("\"next\"");
        custom.stop();
        assert requests.size() == 4;
        assert requests.get(0).body.toString("UTF-8").equals("{\"type\":\"start\",\"sdp\":\"offer\",\"voice\":\"halo\"}");
        assert requests.get(2).body.toString("UTF-8").equals("{\"type\":\"start\",\"sdp\":\"next\",\"voicePrompt\":\"Warm, \\\"soft\\\"\\nvoice\"}");
        String previous = requests.get(0).getRequestProperty("X-Voice-Call");
        assert !previous.equals(requests.get(2).getRequestProperty("X-Voice-Call"));
        for (int i : new int[] {1, 3}) {
            assert requests.get(i).body.toString("UTF-8").equals("{\"type\":\"stop\"}");
            assert requests.get(i).getRequestProperty("X-Voice-Call").equals(requests.get(i - 1).getRequestProperty("X-Voice-Call"));
        }
        System.out.println("Offline voice selection, escaped prompt and call ownership checks passed");
    }

    private static void controls(String token) throws Exception {
        requests.clear();
        String id = UUID.randomUUID().toString();
        VoiceCall call = new VoiceCall(token, "halo", null);
        for (String invalid : new String[] {null, "not-a-uuid", id + "\"", id.substring(0, 14) + "3" + id.substring(15)}) {
            assert !VoiceCall.validControlId(invalid);
            try { new VoiceCall(token, "", null, invalid); throw new AssertionError(); }
            catch (IllegalArgumentException expected) { }
            try { call.controlResult(invalid, "accepted", false); throw new AssertionError(); }
            catch (IllegalArgumentException expected) { }
        }
        try { call.controlResult(id, "unknown", false); throw new AssertionError(); }
        catch (IllegalArgumentException expected) { }
        assert requests.isEmpty();
        call.start("\"offer\"");
        call.controlResult(id, "accepted", true);
        call.stop();
        VoiceCall next = new VoiceCall(token, "", "\"private description\"", id);
        next.start("\"next\"");
        next.controlResult(id, "complete", true);
        String other = UUID.randomUUID().toString();
        next.controlResult(other, "failed", false);
        String previous = requests.get(0).getRequestProperty("X-Voice-Call");
        String current = requests.get(3).getRequestProperty("X-Voice-Call");
        assert !previous.equals(current);
        for (int i = 0; i < requests.size(); i++) {
            Fake req = requests.get(i);
            assert req.getURL().getPath().equals("/send") && req.getRequestMethod().equals("POST");
            assert ("Bearer " + token).equals(req.getRequestProperty("Authorization"));
            assert (i < 3 ? previous : current).equals(req.getRequestProperty("X-Voice-Call"));
        }
        String result = "{\"type\":\"controlResult\",\"id\":\"";
        assert requests.get(1).body.toString("UTF-8").equals(result + id + "\",\"ok\":true,\"phase\":\"accepted\"}");
        assert requests.get(3).body.toString("UTF-8").equals("{\"type\":\"start\",\"sdp\":\"next\",\"voicePrompt\":\"private description\",\"controlId\":\"" + id + "\"}");
        assert requests.get(4).body.toString("UTF-8").equals(result + id + "\",\"ok\":true,\"phase\":\"complete\",\"muted\":true,\"voice\":\"custom\"}");
        assert requests.get(5).body.toString("UTF-8").equals(result + other + "\",\"ok\":false,\"phase\":\"failed\"}");
        VoiceCall reset = new VoiceCall(token, "", null, other);
        reset.start("\"offer\"");
        assert requests.get(6).body.toString("UTF-8").equals("{\"type\":\"start\",\"sdp\":\"offer\",\"controlId\":\"" + other + "\"}");
        reset.controlResult(other, "complete", false);
        assert requests.get(7).body.toString("UTF-8").endsWith("\"muted\":false,\"voice\":\"default\"}");
        status = 409;
        try { reset.controlResult(id, "accepted", false); throw new AssertionError(); }
        catch (IOException expected) { }
        System.out.println("Offline control results, call binding, redaction and reconnect correlation passed");
    }

    private static void lease(String token) throws Exception {
        requests.clear();
        status = 200;
        response = "[]".getBytes(UTF_8);
        ScheduledExecutorService io = Executors.newSingleThreadScheduledExecutor();
        try {
            VoiceCall call = new VoiceCall(token, "", null);
            ScheduledFuture<?> polling = call.poll(io, "\"offer\"", () -> System.nanoTime() / 1_000_000,
                batch -> { throw new AssertionError(); }, () -> { throw new AssertionError(); });
            // No activity, WebView or event callback drives the loop. Wait past one full relay lease.
            Thread.sleep(16000);
            assert polling.cancel(false);
            io.submit(() -> {}).get();
            assert requests.size() >= 30;
            assert requests.get(0).getRequestMethod().equals("POST");
            for (Fake req : requests.subList(1, requests.size())) assert req.getRequestMethod().equals("GET");
            System.out.println("Offline 16 s: " + (requests.size() - 1) + " native polls without UI callbacks");
            CountDownLatch expired = new CountDownLatch(1);
            long[] clock = {0};
            polling = call.poll(io, "\"offer\"", () -> clock[0] += 15000,
                batch -> { throw new AssertionError(); }, expired::countDown);
            assert expired.await(2, TimeUnit.SECONDS);
            polling.cancel(false);
        } finally { io.shutdownNow(); }
    }

    private static void updates() throws Exception {
        requests.clear();
        status = 200;
        response = "{}".getBytes(UTF_8);
        assert "{}".equals(UpdateDownload.metadata());
        File file = File.createTempFile("mock-update", ".apk");
        try {
            response = "abc".getBytes(UTF_8);
            String hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
            UpdateDownload.apk(file, hash);
            assert Arrays.equals(response, java.nio.file.Files.readAllBytes(file.toPath()));
            try { UpdateDownload.apk(file, hash.replace('b', 'c')); throw new AssertionError(); }
            catch (IOException expected) { }
            status = 302;
            try { UpdateDownload.apk(file, hash); throw new AssertionError(); }
            catch (IOException expected) { }
            try { UpdateDownload.metadata(); throw new AssertionError(); }
            catch (IOException expected) { }
            status = 200;
            response = new byte[4097];
            try { UpdateDownload.metadata(); throw new AssertionError(); }
            catch (IOException expected) { }
        } finally { file.delete(); }
        assert requests.size() == 6;
        for (int i = 0; i < requests.size(); i++) {
            Fake req = requests.get(i);
            String path = i >= 1 && i <= 3 ? "/voice.apk" : "/latest.json";
            assert req.getURL().toString().equals("https://nemesis.tail26e972.ts.net:8454" + path);
            assert req.getRequestProperty("Authorization") == null;
            assert req.getRequestProperty("X-Voice-Call") == null;
            assert !req.getInstanceFollowRedirects() && !req.getUseCaches() && req.disconnected;
        }
        System.out.println("Offline update endpoint, digest, redirect, size and credential checks passed");
    }
}
