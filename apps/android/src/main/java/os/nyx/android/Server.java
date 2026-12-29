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

/** Requests to her server from outside the web view. They use the web view's sign-in and go to no other place. */
final class Server {
    private static final int SHORT_WAIT = 15_000;

    private Server() {}

    static String userAgent() {
        return "Mozilla/5.0 (Linux; Android) NyxAndroid/" + BuildConfig.VERSION_NAME;
    }

    /** @return the sign-in of this phone, or {@code null} when it has none */
    static String signIn(String server) {
        if (server.isEmpty()) return null;
        try {
            return NotificationSession.cookie(CookieManager.getInstance().getCookie(server + "/"));
        } catch (RuntimeException problem) {
            return null;
        }
    }

    /** A request that never follows the server to another address. */
    static HttpURLConnection open(String server, String path, String cookie) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(server + path).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(SHORT_WAIT);
        connection.setReadTimeout(SHORT_WAIT);
        connection.setUseCaches(false);
        connection.setRequestProperty("User-Agent", userAgent());
        if (cookie != null) connection.setRequestProperty("Cookie", cookie);
        return connection;
    }

    /** @return what the server says, or an exception when it refuses */
    static JSONObject post(String server, String path, JSONObject body) throws IOException, JSONException {
        String cookie = signIn(server);
        if (cookie == null) throw new IOException("Signed out");
        HttpURLConnection connection = open(server, path, cookie);
        try {
            send(connection, server, body);
            return new JSONObject(readText(connection.getInputStream()));
        } finally {
            connection.disconnect();
        }
    }

    /** Remove this phone from her devices. Its cookies are deleted already, so they come along. */
    static void signOut(String server, String cookies) throws IOException {
        HttpURLConnection connection = open(server, "/api/auth/sign-out", cookies);
        try {
            send(connection, server, new JSONObject());
        } finally {
            connection.disconnect();
        }
    }

    private static void send(HttpURLConnection connection, String server, JSONObject body) throws IOException {
        connection.setRequestMethod("POST");
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/json");
        connection.setRequestProperty("Origin", server);
        try (OutputStream out = connection.getOutputStream()) {
            out.write(body.toString().getBytes(StandardCharsets.UTF_8));
        }
        if (connection.getResponseCode() != 200) throw new IOException("HTTP " + connection.getResponseCode());
    }

    /** Does Nyx live at this address? @return the text that says what is wrong, or 0 */
    static int check(String server) {
        HttpURLConnection connection = null;
        try {
            connection = open(server, "/api/health", null);
            if (connection.getResponseCode() == 502 || connection.getResponseCode() == 503) return R.string.wrong_nobody;
            if (connection.getResponseCode() != 200) return R.string.wrong_not_nyx;
            return "Nyx OS".equals(new JSONObject(readText(connection.getInputStream())).optString("name")) ? 0 : R.string.wrong_not_nyx;
        } catch (JSONException problem) {
            return R.string.wrong_not_nyx;
        } catch (SSLException problem) {
            return R.string.wrong_certificate;
        } catch (UnknownHostException problem) {
            return R.string.wrong_unknown;
        } catch (IOException problem) {
            return R.string.wrong_nobody;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String readText(InputStream in) throws IOException {
        ByteArrayOutputStream text = new ByteArrayOutputStream();
        byte[] part = new byte[8192];
        for (int size = in.read(part); size != -1; size = in.read(part)) {
            text.write(part, 0, size);
            if (text.size() > 262_144) throw new IOException("Too long");
        }
        return text.toString(StandardCharsets.UTF_8.name());
    }
}
