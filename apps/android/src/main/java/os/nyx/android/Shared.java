package os.nyx.android;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.webkit.WebResourceResponse;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Text, pictures and documents that the owner shares from other apps. The page fetches them from an address that only
 * this app answers, and puts them into a new message. Nothing is sent before the owner presses send.
 */
final class Shared {
    private static final int MOST = 10;
    private static final String PLACE = "/.nyx-android/shared/";

    private final Activity activity;
    private final String server;
    private final Map<String, Uri> files = new ConcurrentHashMap<>();
    private JSONObject waiting;

    Shared(Activity activity, String server) {
        this.activity = activity;
        this.server = server;
    }

    /** @return whether something was shared */
    @SuppressWarnings("deprecation")
    boolean take(Intent intent) {
        boolean isOne = Intent.ACTION_SEND.equals(intent.getAction());
        if (!isOne && !Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) return false;
        waiting = null;
        files.clear();
        List<Uri> found = new ArrayList<>();
        try {
            if (isOne) found.add(intent.getParcelableExtra(Intent.EXTRA_STREAM));
            else if (intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM) != null) found.addAll(intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM));
            JSONArray about = new JSONArray();
            for (Uri file : found) {
                if (about.length() >= MOST) break;
                if (!Files.granted(activity, file, Intent.FLAG_GRANT_READ_URI_PERMISSION)) continue;
                String id = UUID.randomUUID().toString();
                files.put(id, file);
                String type = activity.getContentResolver().getType(file);
                about.put(new JSONObject().put("path", PLACE + id).put("name", nameOf(file)).put("type", type == null ? "application/octet-stream" : type));
            }
            List<String> words = new ArrayList<>();
            for (String part : new String[] {Intent.EXTRA_SUBJECT, Intent.EXTRA_TEXT}) {
                CharSequence text = intent.getCharSequenceExtra(part);
                if (text != null && !text.toString().isBlank()) words.add(text.toString());
            }
            String text = String.join("\n", words);
            if (about.length() == 0 && text.isEmpty()) return true;
            waiting = new JSONObject().put("about", "shared").put("text", text.substring(0, Math.min(100_000, text.length()))).put("files", about);
        } catch (JSONException | RuntimeException problem) {
            // Another app sent something broken.
            files.clear();
            waiting = null;
        }
        return true;
    }

    /** What the page hasn't got yet. */
    JSONObject next() {
        JSONObject next = waiting;
        waiting = null;
        return next;
    }

    /** Answer for the page. Each file has an address that nobody can guess, and it works once. */
    WebResourceResponse answer(String url, boolean allowRead) {
        if (!url.startsWith(server + PLACE)) return null;
        Uri file = allowRead ? files.remove(url.substring((server + PLACE).length())) : null;
        try {
            InputStream in = file == null ? null : activity.getContentResolver().openInputStream(file);
            // A provider's MIME type must never turn an attachment into an active page on the server origin.
            if (in != null) return new WebResourceResponse("application/octet-stream", null, 200, "OK",
                Map.of("Cache-Control", "no-store", "X-Content-Type-Options", "nosniff", "Content-Disposition", "attachment",
                    "Content-Security-Policy", "default-src 'none'; sandbox"), in);
        } catch (IOException | RuntimeException problem) {
            // It is gone. Say so below.
        }
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", Map.of(), new ByteArrayInputStream(new byte[0]));
    }

    private String nameOf(Uri file) {
        try (Cursor row = activity.getContentResolver().query(file, new String[] {OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (row != null && row.moveToFirst() && row.getString(0) != null) return Files.clean(row.getString(0));
        } catch (RuntimeException problem) {
            // Some apps don't say it.
        }
        return "Nyx";
    }
}
