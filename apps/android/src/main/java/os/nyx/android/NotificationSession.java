package os.nyx.android;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;

/** Keep sign-in cookies, task identifiers and navigation targets inside their trust boundaries. */
final class NotificationSession {
    private static final String COOKIE = "nyx_session=";

    private NotificationSession() {}

    static String cookie(String header) {
        if (header == null) return null;
        String session = null;
        for (String part : header.split(";")) {
            String pair = part.trim();
            if (!pair.startsWith(COOKIE)) continue;
            if (session != null || !pair.substring(COOKIE.length()).matches("[A-Za-z0-9_.~%+-]+")) return null;
            session = pair;
        }
        return session;
    }

    static String path(String tag, String url) {
        if (tag.startsWith("approval-")) return "/settings?page=browser".equals(url) ? url : "/activity";
        if (tag.startsWith("pulse-") || tag.startsWith("draft-")) return "/activity";
        return "/";
    }

    /** Older servers put approval codes or chat IDs in notification tags. */
    static String id(String tag) {
        try {
            byte[] input = tag.getBytes(StandardCharsets.UTF_8);
            return Base64.getUrlEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256").digest(input));
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }
}
