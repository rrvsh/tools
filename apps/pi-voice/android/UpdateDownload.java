package sh.rrv.trainvoice;

import java.io.*;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import javax.net.ssl.HttpsURLConnection;

final class UpdateDownload {
    private static final String SERVER = "https://nemesis.tail26e972.ts.net:8454";

    static String metadata() throws IOException {
        ByteArrayOutputStream data = new ByteArrayOutputStream();
        fetch("/latest.json", data, 4096);
        return data.toString("UTF-8");
    }

    static void apk(File temporary, String expected) throws IOException, NoSuchAlgorithmException {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (OutputStream out = new java.security.DigestOutputStream(new FileOutputStream(temporary), digest)) {
            fetch("/voice.apk", out, 32 * 1024 * 1024);
        }
        StringBuilder hash = new StringBuilder();
        for (byte b : digest.digest()) hash.append(String.format("%02x", b));
        if (!hash.toString().equalsIgnoreCase(expected)) throw new IOException("Update hash mismatch");
    }

    // The update host never receives pairing credentials, and metadata cannot choose the download URL.
    private static void fetch(String path, OutputStream out, int limit) throws IOException {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(SERVER + path).openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(10000);
            connection.setReadTimeout(15000);
            if (connection.getResponseCode() != 200) throw new IOException("Update unavailable");
            try (InputStream in = connection.getInputStream()) {
                byte[] buffer = new byte[16384];
                for (int n; (n = in.read(buffer)) != -1;) {
                    if (n > limit) throw new IOException("Oversize update");
                    limit -= n;
                    out.write(buffer, 0, n);
                }
            }
        } finally {
            connection.disconnect();
        }
    }
}
