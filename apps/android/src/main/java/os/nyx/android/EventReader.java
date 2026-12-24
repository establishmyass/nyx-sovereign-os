package os.nyx.android;

import java.io.IOException;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;

/** Reads the line from her server: events with a number, a name and their data. Kept free of Android, for its test. */
final class EventReader {
    static final class Event {
        final long id;
        final String name;
        final String data;

        Event(long id, String name, String data) {
            this.id = id;
            this.name = name;
            this.data = data;
        }
    }

    /** Nobody needs to send more than this in one alert. */
    private static final int LONGEST = 65_536;

    private final InputStream in;
    /** Called for every sign of life, also for those without news. */
    private final Runnable onLife;

    EventReader(InputStream in, Runnable onLife) {
        this.in = in;
        this.onLife = onLife;
    }

    /** @return the next event, or {@code null} at the end of the line */
    Event next() throws IOException {
        long id = -1;
        String name = "";
        StringBuilder data = new StringBuilder();
        for (String line = readLine(); line != null; line = readLine()) {
            onLife.run();
            if (line.isEmpty()) {
                if (data.length() > 0) return new Event(id, name, data.toString());
                id = -1;
                name = "";
                continue;
            }
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String value = line.substring(line.startsWith(": ", colon) ? colon + 2 : colon + 1);
            switch (line.substring(0, colon)) {
                case "id" -> id = value.matches("\\d{1,16}") ? Long.parseLong(value) : -1;
                case "event" -> name = value;
                case "data" -> {
                    if (data.length() > 0) data.append('\n');
                    data.append(value);
                    if (data.length() > LONGEST) throw new IOException("Too long");
                }
                default -> { }
            }
        }
        return null;
    }

    private String readLine() throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        for (int next = in.read(); next != -1; next = in.read()) {
            if (next == '\n') return line.toString(StandardCharsets.UTF_8.name());
            if (next != '\r') line.write(next);
            if (line.size() > LONGEST) throw new IOException("Too long");
        }
        return null;
    }
}
