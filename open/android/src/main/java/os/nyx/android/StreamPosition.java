package os.nyx.android;

import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;

/** Where the alert stream stopped, so a reconnect replays what the phone missed. */
final class StreamPosition {
    private String boot;
    private long seq;

    StreamPosition(String boot, long seq) {
        this.boot = boot == null ? "" : boot;
        this.seq = Math.max(0, seq);
    }

    String boot() {
        return boot;
    }

    long seq() {
        return seq;
    }

    /** Alerts only: screen and browser frames must not travel over the phone's alert channel. */
    String path() {
        StringBuilder out = new StringBuilder("/api/v1/events?filter=alerts");
        if (seq > 0) out.append("&since=").append(seq);
        if (!boot.isEmpty()) out.append("&boot=").append(encode(boot));
        return out.toString();
    }

    void onEvent(String id) {
        if (id == null || id.isEmpty()) return;
        try {
            seq = Math.max(0, Long.parseLong(id));
        } catch (NumberFormatException ignored) {
            // not a sequence number
        }
    }

    /**
     * Applies the server's ready event. Returns true when events were lost for good, so the caller
     * has to ask the server what is still pending.
     */
    boolean onReady(String serverBoot, long serverSeq, boolean gap) {
        String next = serverBoot == null ? "" : serverBoot;
        boolean otherBoot = !boot.isEmpty() && !next.isEmpty() && !boot.equals(next);
        boolean first = seq == 0;
        boolean lost = gap || otherBoot;
        if (!next.isEmpty()) boot = next;
        // Replayed events carry their own ids. Without a replay, continue from the newest event.
        if ((lost || first) && serverSeq >= 0) seq = serverSeq;
        return lost;
    }

    private static String encode(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8");
        } catch (UnsupportedEncodingException e) {
            throw new IllegalStateException(e);
        }
    }
}
