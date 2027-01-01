package os.nyx.android;

import android.webkit.CookieManager;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;

import javax.net.ssl.SSLException;

/** Direct HTTPS requests to Nyx Sovereign OS 6.0 /api/v1/* endpoints. Never follows redirects. */
final class Server {
    private static final int TIMEOUT_MS = 15_000;

    private Server() {}

    static String userAgent() {
        return "Mozilla/5.0 (Linux; Android) NyxAndroid/" + BuildConfig.VERSION_NAME;
    }

    static String sessionCookie(String server) {
        if (server == null || server.isEmpty()) return null;
        try {
            return NotificationSession.cookie(CookieManager.getInstance().getCookie(server + "/"));
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    static HttpURLConnection open(String server, String path, String cookie) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(server + path).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(TIMEOUT_MS);
        conn.setReadTimeout(TIMEOUT_MS);
        conn.setUseCaches(false);
        conn.setRequestProperty("User-Agent", userAgent());
        conn.setRequestProperty("X-Nyx-CSRF", "1");
        if (cookie != null) conn.setRequestProperty("Cookie", cookie);
        return conn;
    }

    /** Verifies a Nyx Sovereign OS 6.0 core at /api/v1/health. Returns 0 on success or string res ID on error. */
    static int checkHealth(String server) {
        HttpURLConnection conn = null;
        try {
            conn = open(server, "/api/v1/health", null);
            int code = conn.getResponseCode();
            if (code == 502 || code == 503) return R.string.err_unreachable;
            if (code != 200) return R.string.err_not_nyx;
            JSONObject obj = new JSONObject(readBody(conn.getInputStream()));
            if (obj.optBoolean("ok", false) && obj.optJSONObject("pqSuite") != null) return 0;
            return R.string.err_not_nyx;
        } catch (JSONException e) {
            return R.string.err_not_nyx;
        } catch (SSLException e) {
            return R.string.err_cert;
        } catch (UnknownHostException e) {
            return R.string.err_unreachable;
        } catch (IOException e) {
            return R.string.err_unreachable;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** Reads a JSON object from the server with the owner's session. */
    static JSONObject getJson(String server, String path, String cookie) throws IOException, JSONException {
        HttpURLConnection conn = open(server, path, cookie);
        try {
            int code = conn.getResponseCode();
            if (code != 200) throw new IOException("HTTP " + code);
            return new JSONObject(readBody(conn.getInputStream()));
        } finally {
            conn.disconnect();
        }
    }

    static void signOut(String server, String cookie) {
        if (server == null || server.isEmpty() || cookie == null) return;
        HttpURLConnection conn = null;
        try {
            conn = open(server, "/api/v1/auth/signout", cookie);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Origin", server);
            conn.setRequestProperty("Content-Type", "application/json");
            try (OutputStream out = conn.getOutputStream()) {
                out.write("{}".getBytes(StandardCharsets.UTF_8));
            }
            conn.getResponseCode();
        } catch (IOException ignored) {
            // best effort server-side revocation
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String readBody(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] chunk = new byte[4096];
        for (int n = in.read(chunk); n != -1; n = in.read(chunk)) {
            buf.write(chunk, 0, n);
            if (buf.size() > 262_144) throw new IOException("Response too large");
        }
        return buf.toString(StandardCharsets.UTF_8.name());
    }
}
