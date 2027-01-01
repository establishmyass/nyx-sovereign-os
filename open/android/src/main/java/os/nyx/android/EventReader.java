package os.nyx.android;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/** Zero-dependency SSE frame reader for Nyx 6.0 /api/v1/events. */
final class EventReader {
    static final class Event {
        final String name;
        final String data;

        Event(String name, String data) {
            this.name = name;
            this.data = data;
        }
    }

    private static final int MAX_BYTES = 65_536;
    private final InputStream in;

    EventReader(InputStream in) {
        this.in = in;
    }

    Event next() throws IOException {
        String name = "";
        StringBuilder data = new StringBuilder();
        for (String line = readLine(); line != null; line = readLine()) {
            if (line.isEmpty()) {
                if (data.length() > 0) return new Event(name, data.toString());
                name = "";
                continue;
            }
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String key = line.substring(0, colon);
            String val = line.substring(line.startsWith(": ", colon) ? colon + 2 : colon + 1);
            if ("event".equals(key)) {
                name = val;
            } else if ("data".equals(key)) {
                if (data.length() > 0) data.append('\n');
                data.append(val);
                if (data.length() > MAX_BYTES) throw new IOException("SSE event too large");
            }
        }
        return null;
    }

    private String readLine() throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        for (int b = in.read(); b != -1; b = in.read()) {
            if (b == '\n') return buf.toString(StandardCharsets.UTF_8.name());
            if (b != '\r') buf.write(b);
            if (buf.size() > MAX_BYTES) throw new IOException("SSE line too large");
        }
        return null;
    }
}
