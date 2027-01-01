package os.nyx.android;

/** Extracts the authenticated Nyx 6.0 session cookie (__Host-nyx_session or nyx_session). */
final class NotificationSession {
    private NotificationSession() {}

    static String cookie(String rawCookieHeader) {
        if (rawCookieHeader == null || rawCookieHeader.isEmpty()) return null;
        String fallback = null;
        for (String part : rawCookieHeader.split(";")) {
            String trimmed = part.trim();
            if (trimmed.startsWith("__Host-nyx_session=")) {
                String val = trimmed.substring("__Host-nyx_session=".length()).trim();
                if (!val.isEmpty()) return trimmed;
            } else if (trimmed.startsWith("nyx_session=")) {
                String val = trimmed.substring("nyx_session=".length()).trim();
                if (!val.isEmpty()) fallback = trimmed;
            }
        }
        return fallback;
    }
}
