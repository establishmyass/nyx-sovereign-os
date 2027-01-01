package os.nyx.android;

import java.net.URI;
import java.util.Locale;

/** Pure Java strict HTTPS origin & claim-link validator (MIT License). */
final class Address {
    static final class Problem extends Exception {
        final String code;
        Problem(String code) {
            super(code);
            this.code = code;
        }
    }

    private Address() {}

    static boolean hasControlChars(String s) {
        if (s == null) return true;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c < 0x20 || c == 0x7f || c == '\\') return true;
        }
        return false;
    }

    /** Normalizes a user-typed server address into strict https:// origin without path/query. */
    static String normalizeOrigin(String raw) throws Problem {
        if (raw == null || raw.trim().isEmpty()) throw new Problem("empty");
        String trimmed = raw.trim();
        if (hasControlChars(trimmed)) throw new Problem("https");
        if (trimmed.toLowerCase(Locale.ROOT).contains("claim=")) {
            throw new Problem("claim_in_server");
        }
        String candidate = trimmed.contains("://") ? trimmed : ("https://" + trimmed);
        URI uri;
        try {
            uri = URI.create(candidate);
        } catch (IllegalArgumentException e) {
            throw new Problem("https");
        }
        if (!"https".equalsIgnoreCase(uri.getScheme())) throw new Problem("https");
        if (uri.getRawUserInfo() != null) throw new Problem("https");
        String host = uri.getHost();
        if (host == null || host.isEmpty()) throw new Problem("https");
        int port = uri.getPort();
        if (port == 0 || port > 65535) throw new Problem("https");
        StringBuilder out = new StringBuilder("https://").append(host.toLowerCase(Locale.ROOT));
        if (port > 0 && port != 443) out.append(':').append(port);
        return out.toString();
    }

    /** Validates an optional one-time private claim link against the configured server origin. */
    static String resolveClaimUrl(String origin, String rawClaim) throws Problem {
        if (rawClaim == null || rawClaim.trim().isEmpty()) return origin + "/";
        String trimmed = rawClaim.trim();
        if (hasControlChars(trimmed)) throw new Problem("claim_mismatch");
        if (!trimmed.contains("://")) {
            if (trimmed.startsWith("?claim=")) return origin + "/" + trimmed;
            return origin + "/?claim=" + trimmed;
        }
        if (!isOnServer(trimmed, origin)) throw new Problem("claim_mismatch");
        return trimmed;
    }

    static boolean isOnServer(String url, String origin) {
        if (url == null || origin == null || origin.isEmpty() || hasControlChars(url)) return false;
        String lowUrl = url.toLowerCase(Locale.ROOT);
        String lowOrig = origin.toLowerCase(Locale.ROOT);
        if (!lowUrl.startsWith(lowOrig)) return false;
        if (lowUrl.length() == lowOrig.length()) return true;
        char next = lowUrl.charAt(lowOrig.length());
        return next == '/' || next == '?' || next == '#';
    }

    /** One-time backup links: the first request uses the link up, so it has to be the real download. */
    static boolean isBackupDownload(String url, String origin) {
        return isOnServer(url, origin)
                && url.substring(origin.length()).startsWith("/api/v1/backup/download/");
    }

    static boolean mayOpenOutside(String url) {
        if (url == null || url.isEmpty() || hasControlChars(url)) return false;
        String lower = url.toLowerCase(Locale.ROOT);
        if (lower.contains("claim=")) return false;
        return lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("mailto:");
    }
}
