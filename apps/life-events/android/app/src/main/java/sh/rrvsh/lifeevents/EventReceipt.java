package sh.rrvsh.lifeevents;

import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class EventReceipt {
    private static final Pattern RECEIPT = Pattern.compile(
        "\\s*\\{\\s*\"status\"\\s*:\\s*\"(created|duplicate)\"\\s*\\}\\s*"
    );

    static boolean confirmed(HttpURLConnection connection) throws IOException {
        int status = connection.getResponseCode();
        if (status != 200 && status != 201) {
            return false;
        }
        // A captive portal can return 200. Only the two small, complete API receipts
        // may clear the outbox; a lost receipt is safe to retry with the same event ID.
        byte[] buffer = new byte[256];
        try (InputStream input = connection.getInputStream()) {
            int size = 0;
            while (size < buffer.length) {
                int count = input.read(buffer, size, buffer.length - size);
                if (count == -1) {
                    Matcher receipt = RECEIPT.matcher(new String(buffer, 0, size, StandardCharsets.UTF_8));
                    return receipt.matches() && receipt.group(1).equals(status == 201 ? "created" : "duplicate");
                }
                size += count;
            }
            return false;
        }
    }
}
