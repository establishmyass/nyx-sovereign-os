package os.nyx.android;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/** Zero-dependency SSE frame reader for /api/v1/events. */
final class EventReader {
    static final class Event {
        final String name;
        final String data;
        final String id;

        Event(String name, String data, String id) {
            this.name = name;
            this.data = data;
            this.id = id;
        }
    }

    /** A bigger event is read to its end and skipped. Dropping the connection would lose the next ones. */
    private static final int MAX_BYTES = 262_144;
    private final InputStream in;
    private boolean lineTooLong;

    EventReader(InputStream in) {
        this.in = new BufferedInputStream(in);
    }

    /** Returns the next event, or null at the end of the stream. An oversized event has empty data. */
    Event next() throws IOException {
        String name = "";
        String id = "";
        StringBuilder data = new StringBuilder();
        boolean hasData = false;
        boolean oversized = false;
        for (String line = readLine(); line != null; line = readLine()) {
            if (lineTooLong) {
                hasData = true;
                oversized = true;
                continue;
            }
            if (line.isEmpty()) {
                if (hasData) return new Event(name, oversized ? "" : data.toString(), id);
                name = "";
                id = "";
                continue;
            }
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String key = line.substring(0, colon);
            String val = line.substring(line.startsWith(": ", colon) ? colon + 2 : colon + 1);
            if ("event".equals(key)) {
                name = val;
            } else if ("id".equals(key)) {
                id = val;
            } else if ("data".equals(key)) {
                if (hasData) data.append('\n');
                hasData = true;
                if (data.length() + val.length() > MAX_BYTES) oversized = true;
                else data.append(val);
            }
        }
        return null;
    }

    private String readLine() throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        lineTooLong = false;
        for (int b = in.read(); b != -1; b = in.read()) {
            if (b == '\n') return buf.toString(StandardCharsets.UTF_8.name());
            if (b == '\r' || lineTooLong) continue;
            if (buf.size() >= MAX_BYTES) {
                lineTooLong = true;
                buf.reset();
            } else {
                buf.write(b);
            }
        }
        return null;
    }
}
