package os.nyx.android;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Process;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.MimeTypeMap;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FilterInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URLDecoder;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Files for her and from her. The owner picks and places each one in Android's own windows, so the app needs no
 * permission for the files of the phone.
 */
final class Files {
    /** Where the bytes of a file come from, once the owner said where it goes. */
    private interface Source {
        InputStream open() throws IOException;
    }

    private static final Pattern NAME = Pattern.compile("filename\\*\\s*=\\s*UTF-8''([^;]+)", Pattern.CASE_INSENSITIVE);

    private final Activity activity;
    private final String server;
    private ValueCallback<Uri[]> onFiles;
    /** Where the camera puts a new photo. */
    private Uri photo;
    private Source source;
    /** A file that the page sends in pieces. */
    private int partsId = -1;
    private File parts;
    private File pending;
    private static final int MAX_CHUNK = 512 * 1024;
    private static final long MAX_INLINE = 256L * 1024 * 1024;

    Files(Activity activity, String server) {
        this.activity = activity;
        this.server = server;
    }

    // ── For her ──────────────────────────────────────────────────────────────

    boolean pick(ValueCallback<Uri[]> done, WebChromeClient.FileChooserParams wanted) {
        if (onFiles != null) {
            // A second request cannot receive the first picker's result.
            done.onReceiveValue(null);
            return true;
        }
        onFiles = done;
        Set<String> types = new LinkedHashSet<>();
        for (String each : wanted.getAcceptTypes()) {
            for (String type : each.split(",")) {
                String name = type.trim().toLowerCase(java.util.Locale.ROOT);
                if (name.startsWith(".")) name = typeOf(name.substring(1));
                if (name != null && name.contains("/")) types.add(name);
            }
        }
        // DocumentsUI gives access to the chosen files only. Keep the camera on a separate, explicit path.
        boolean pictures = !types.isEmpty() && types.stream().allMatch(type -> type.startsWith("image/"));
        Intent pick = new Intent(pictures ? Intent.ACTION_GET_CONTENT : Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(types.size() == 1 ? types.iterator().next() : "*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, wanted.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE);
        if (types.size() > 1) pick.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
        Intent choose = pictures ? Intent.createChooser(pick, activity.getString(R.string.choose_file)) : pick;
        Intent camera = pictures ? camera() : null;
        if (camera != null) choose.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[] {camera});
        try {
            activity.startActivityForResult(choose, MainActivity.PICK_FILES);
        } catch (ActivityNotFoundException problem) {
            if (!pictures) {
                try {
                    activity.startActivityForResult(pick.setAction(Intent.ACTION_GET_CONTENT), MainActivity.PICK_FILES);
                    return true;
                } catch (ActivityNotFoundException ignored) {
                    // No document provider on this device.
                }
            }
            onPicked(Activity.RESULT_CANCELED, null);
            say(R.string.no_app);
        }
        return true;
    }

    private static String typeOf(String extension) {
        return switch (extension) {
            case "md" -> "text/markdown";
            case "csv" -> "text/*";
            default -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
        };
    }

    /** The phone's camera app takes the photo and keeps it in the gallery. Nyx herself can't use the camera. */
    private Intent camera() {
        Intent camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
        if (camera.resolveActivity(activity.getPackageManager()) == null) return null;
        try {
            ContentValues about = new ContentValues();
            about.put(MediaStore.Images.Media.DISPLAY_NAME, "Nyx " + System.currentTimeMillis() + ".jpg");
            about.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
            photo = activity.getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, about);
        } catch (RuntimeException problem) {
            photo = null;
        }
        return photo == null ? null : camera.putExtra(MediaStore.EXTRA_OUTPUT, photo).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
    }

    void onPicked(int result, Intent data) {
        List<Uri> picked = new ArrayList<>();
        if (result == Activity.RESULT_OK && data != null && data.getClipData() != null) {
            for (int i = 0; i < data.getClipData().getItemCount(); i += 1) picked.add(data.getClipData().getItemAt(i).getUri());
        } else if (result == Activity.RESULT_OK && data != null && data.getData() != null) {
            picked.add(data.getData());
        }
        // Another app could name a file inside this one. Only files that come through Android's own door count.
        picked.removeIf(file -> !granted(activity, file, Intent.FLAG_GRANT_READ_URI_PERMISSION));
        if (photo != null) {
            Uri taken = photo;
            photo = null;
            // Some camera apps also name the photo in their answer.
            if (picked.contains(taken)) picked.remove(taken);
            boolean isTaken = result == Activity.RESULT_OK && picked.isEmpty() && hasContent(taken);
            if (isTaken) picked.add(taken);
            else {
                try {
                    activity.getContentResolver().delete(taken, null, null);
                } catch (RuntimeException ignored) {
                    // Some OEM gallery providers disallow deleting empty placeholder rows.
                }
            }
        }
        ValueCallback<Uri[]> done = onFiles;
        onFiles = null;
        if (done != null) done.onReceiveValue(picked.isEmpty() ? null : picked.toArray(new Uri[0]));
    }

    static boolean granted(Activity activity, Uri file, int mode) {
        if (file == null || !"content".equals(file.getScheme())) return false;
        String authority = file.getAuthority();
        if (authority == null || authority.isBlank() || authority.contains(BuildConfig.APPLICATION_ID)) return false;
        try {
            return activity.checkUriPermission(file, Process.myPid(), Process.myUid(), mode) == PackageManager.PERMISSION_GRANTED;
        } catch (RuntimeException problem) {
            return false;
        }
    }

    private boolean hasContent(Uri file) {
        try (InputStream in = activity.getContentResolver().openInputStream(file)) {
            return in != null && in.read() != -1;
        } catch (IOException | RuntimeException problem) {
            return false;
        }
    }

    // ── From her ─────────────────────────────────────────────────────────────

    void saveFromServer(String url, String disposition, String type) {
        if (source != null || !Address.isOnServer(url, server)) { say(R.string.not_saved); return; }
        String path = url.substring(server.length());
        String cookie = Server.signIn(server);
        source = () -> {
            // The document picker may stay open across a sign-out or server change.
            if (!server.equals(new Prefs(activity).server()) || !java.util.Objects.equals(cookie, Server.signIn(server))) {
                throw new IOException("Session changed");
            }
            HttpURLConnection connection = Server.open(server, path, cookie);
            try {
                int status = connection.getResponseCode();
                if (status != 200) throw new IOException("HTTP " + status);
                return new FilterInputStream(connection.getInputStream()) {
                    @Override public void close() throws IOException {
                        try { super.close(); } finally { connection.disconnect(); }
                    }
                };
            } catch (IOException | RuntimeException problem) {
                connection.disconnect();
                throw problem;
            }
        };
        choosePlace(nameOf(url, disposition, type), type);
    }

    static String nameOf(String url, String disposition, String type) {
        Matcher full = NAME.matcher(disposition == null ? "" : disposition);
        if (full.find()) {
            try {
                return clean(URLDecoder.decode(full.group(1).trim().replace("+", "%2B"), "UTF-8"));
            } catch (IOException | IllegalArgumentException problem) {
                // Take the short name below.
            }
        }
        return clean(URLUtil.guessFileName(url, disposition, type));
    }

    /** A name, and never a place. */
    static String clean(String name) {
        String safe = name.replaceAll("[\\p{Cc}\\p{Cf}/\\\\:*?\"<>|]+", " ").trim();
        if (safe.isEmpty() || safe.startsWith(".")) safe = "Nyx" + safe;
        return safe.substring(0, safe.offsetByCodePoints(0, Math.min(120, safe.codePointCount(0, safe.length()))));
    }

    private void discardParts() {
        if (parts != null) parts.delete();
        parts = null;
        partsId = -1;
    }

    void close() {
        discardParts();
        if (pending != null) pending.delete();
        pending = null;
        source = null;
    }

    /** Only in-page blobs use this small bridge. Server downloads stream directly to the chosen destination. */
    static boolean fits(long offset, int length) {
        return offset >= 0 && length >= 0 && length <= MAX_CHUNK && offset <= MAX_INLINE - length;
    }

    void saveFromPage(JSONObject piece) {
        int id = piece.optInt("id", -1);
        long offset = piece.optLong("offset", -1);
        String data = piece.optString("data");
        if (source != null || id < 1 || offset < 0 || (offset != 0 && id != partsId)) return;
        try {
            if (offset == 0) {
                discardParts();
                partsId = id;
                parts = File.createTempFile("save", null, activity.getCacheDir());
            }
            if (parts == null || offset != parts.length() || data.length() > MAX_CHUNK) throw new IOException("Invalid part");
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            if (!fits(offset, bytes.length)) throw new IOException("File too large");
            try (OutputStream out = new FileOutputStream(parts, true)) {
                out.write(bytes);
            }
        } catch (IOException | IllegalArgumentException problem) {
            discardParts();
            say(R.string.not_saved);
            return;
        }
        if (!piece.optBoolean("last")) return;
        File whole = parts;
        pending = whole;
        parts = null;
        partsId = -1;
        source = () -> new FileInputStream(whole);
        choosePlace(clean(piece.optString("name", "Nyx")), piece.optString("type"));
    }

    private void choosePlace(String name, String type) {
        String known = type == null || type.isEmpty() ? "application/octet-stream" : type.split(";", 2)[0].trim();
        try {
            activity.startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(known).putExtra(Intent.EXTRA_TITLE, name), MainActivity.SAVE_FILE);
        } catch (ActivityNotFoundException problem) {
            close();
            say(R.string.no_app);
        }
    }

    void onPlaceChosen(int result, Intent data) {
        Source from = source;
        File temp = pending;
        pending = null;
        source = null;
        if (result != Activity.RESULT_OK || data == null || data.getData() == null) {
            if (temp != null) temp.delete();
            return;
        }
        Uri place = data.getData();
        // A document provider may return an existing document. Never delete it on failed or stale results.
        if (from == null || (data.getFlags() & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) == 0
                || !granted(activity, place, Intent.FLAG_GRANT_WRITE_URI_PERMISSION)) {
            if (temp != null) temp.delete();
            say(R.string.not_saved);
            return;
        }
        new Thread(() -> {
            boolean isSaved = false;
            try (InputStream in = from.open(); OutputStream out = activity.getContentResolver().openOutputStream(place, "wt")) {
                byte[] part = new byte[65_536];
                for (int size = in.read(part); size != -1; size = in.read(part)) out.write(part, 0, size);
                isSaved = true;
            } catch (IOException | RuntimeException problem) {
                isSaved = false;
            } finally {
                if (temp != null) temp.delete();
            }
            int text = isSaved ? R.string.saved : R.string.not_saved;
            activity.runOnUiThread(() -> say(text));
        }).start();
    }

    private void say(int text) {
        if (!activity.isFinishing() && !activity.isDestroyed()) {
            Toast.makeText(activity, text, Toast.LENGTH_LONG).show();
        }
    }
}
