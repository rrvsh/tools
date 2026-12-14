package sh.rrvsh.lifeevents;

import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;

public final class EventReceiptTest {
    public static void main(String[] args) throws Exception {
        check("new event", 201, "{\"status\":\"created\"}", true);
        check("idempotent retry", 200, "{\"status\": \"duplicate\"}\n", true);
        check("sign-in page", 200, "<html>Sign in to Wi-Fi</html>", false);
        check("health endpoint", 200, "{\"status\":\"ok\"}", false);
        check("lost receipt", 201, "", false);
        check("truncated receipt", 201, "{\"status\":\"created\"", false);
        check("trailing data", 200, "{\"status\":\"duplicate\"}extra", false);
        check("wrong status", 200, "{\"status\":\"created\"}", false);
        check("redirect", 302, "", false);
        check("conflict", 409, "{\"error\":\"event identity conflict\"}", false);
        check("oversize reply", 200, "{\"status\":\"duplicate\"}" + " ".repeat(4096), false);
    }

    private static void check(String name, int status, String body, boolean expected) throws Exception {
        HttpURLConnection response = new HttpURLConnection(null) {
            @Override public int getResponseCode() { return status; }
            @Override public InputStream getInputStream() {
                return new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)) {
                    @Override public int read(byte[] buffer, int offset, int length) {
                        // HTTP responses can arrive in multiple reads.
                        return super.read(buffer, offset, Math.min(3, length));
                    }
                };
            }
            @Override public void connect() {}
            @Override public void disconnect() {}
            @Override public boolean usingProxy() { return false; }
        };
        if (EventReceipt.confirmed(response) != expected) {
            throw new AssertionError(name + ": expected confirmed=" + expected);
        }
    }
}
