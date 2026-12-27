package os.nyx.android;

import java.net.IDN;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;
import java.util.regex.Pattern;

/** Which addresses the app may open. Kept free of Android, so that it can be tested alone. */
final class Address {
    enum Problem { EMPTY, NO_ADDRESS, HAS_LOGIN, NOT_ENCRYPTED }

    static final class WrongAddress extends Exception {
        final Problem problem;

        WrongAddress(Problem problem) {
            super(problem.name());
            this.problem = problem;
        }
    }

    private static final Pattern SCHEME = Pattern.compile("^[a-zA-Z][a-zA-Z0-9+.-]*://.*", Pattern.DOTALL);
    private static final Pattern HOST = Pattern.compile("(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?|\\[[0-9a-f:.]+]");

    private Address() {}

    /**
     * Turn what the owner typed into the address of their server.
     *
     * @return the origin, such as {@code https://nyx.example.com}, without a slash at the end
     */
    static String read(String typed) throws WrongAddress {
        String words = typed.trim();
        if (words.isEmpty()) throw new WrongAddress(Problem.EMPTY);
        boolean hasScheme = SCHEME.matcher(words).matches();
        if (hasScheme && words.toLowerCase(Locale.ROOT).startsWith("http://")) throw new WrongAddress(Problem.NOT_ENCRYPTED);
        if (hasScheme && !words.toLowerCase(Locale.ROOT).startsWith("https://")) throw new WrongAddress(Problem.NO_ADDRESS);
        String rest = hasScheme ? words.substring("https://".length()) : words;
        // Only the server counts, not the page on it.
        String server = rest.split("[/?#\\\\]", 2)[0];
        if (server.indexOf('@') >= 0) throw new WrongAddress(Problem.HAS_LOGIN);
        try {
            int colon = server.lastIndexOf(':');
            boolean hasPort = colon >= 0 && !server.endsWith("]");
            String name = hasPort ? server.substring(0, colon) : server;
            if (!name.startsWith("[")) name = IDN.toASCII(name);
            URI address = new URI("https://" + name.toLowerCase(Locale.ROOT) + (hasPort ? server.substring(colon) : ""));
            String host = address.getHost();
            int port = address.getPort();
            if (host == null || !HOST.matcher(host).matches() || port == 0 || port > 65_535) throw new WrongAddress(Problem.NO_ADDRESS);
            return "https://" + host + (port == -1 || port == 443 ? "" : ":" + port);
        } catch (URISyntaxException | IllegalArgumentException problem) {
            throw new WrongAddress(Problem.NO_ADDRESS);
        }
    }

    /** Is this a page of the owner's server? The web view writes every address in the same way, so the beginning says it. */
    static boolean isOnServer(String url, String server) {
        return url != null && !server.isEmpty() && (url.equals(server) || url.startsWith(server + "/"));
    }

    /** Links that she made for other people. They are pages of their own, so they open in the browser. */
    static boolean isShareLink(String url, String server) {
        return isOnServer(url, server) && url.startsWith(server + "/share/");
    }

    /** May this open in another app? Anything else could start something that the owner doesn't expect. */
    static boolean mayOpenOutside(String url) {
        String start = url == null ? "" : url.toLowerCase(Locale.ROOT);
        if (start.contains("#claim=")) return false;
        return start.startsWith("https://") || start.startsWith("http://") || start.startsWith("mailto:") || start.startsWith("tel:") || start.startsWith("otpauth://");
    }

    /** @return a path on the server that is safe to put behind its address, or {@code /} */
    static String path(String wanted) {
        return wanted != null && wanted.matches("/(?![/\\\\])[^\\s\\\\]*") ? wanted : "/";
    }

    /** The sign-in and the first setup. The owner isn't in the app yet. */
    static boolean isBeforeSignIn(String url, String server) {
        return url.startsWith(server + "/sign-in") || url.startsWith(server + "/setup");
    }
}
