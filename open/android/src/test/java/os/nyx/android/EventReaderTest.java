package os.nyx.android;

import org.junit.Test;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import static org.junit.Assert.*;

public final class EventReaderTest {
    @Test
    public void parsesNyx6SseFrames() throws Exception {
        String stream = "event: ready\ndata: {\"ok\":true}\n\nevent: sentinel-approval\ndata: {\"tool\":\"bash_exec\"}\n\n";
        EventReader reader = new EventReader(new ByteArrayInputStream(stream.getBytes(StandardCharsets.UTF_8)));

        EventReader.Event e1 = reader.next();
        assertNotNull(e1);
        assertEquals("ready", e1.name);
        assertEquals("{\"ok\":true}", e1.data);

        EventReader.Event e2 = reader.next();
        assertNotNull(e2);
        assertEquals("sentinel-approval", e2.name);
        assertEquals("{\"tool\":\"bash_exec\"}", e2.data);

        assertNull(reader.next());
    }

    private static EventReader read(String stream) {
        return new EventReader(new ByteArrayInputStream(stream.getBytes(StandardCharsets.UTF_8)));
    }

    @Test
    public void skipsOversizedFramesAndKeepsTheConnection() throws Exception {
        String big = "x".repeat(700_000);
        EventReader reader = read("event: browser-frame\nid: 7\ndata: " + big
                + "\n\nevent: approval\nid: 8\ndata: {\"toolName\":\"mail_send\"}\n\n");

        EventReader.Event skipped = reader.next();
        assertEquals("browser-frame", skipped.name);
        assertEquals("7", skipped.id);
        assertEquals("", skipped.data);

        EventReader.Event approval = reader.next();
        assertEquals("approval", approval.name);
        assertEquals("8", approval.id);
        assertEquals("{\"toolName\":\"mail_send\"}", approval.data);
        assertNull(reader.next());
    }

    @Test
    public void readsFramesAboveTheOldLimitAndJoinsDataLines() throws Exception {
        String text = "y".repeat(100_000);
        assertEquals(text, read("event: approval\ndata: " + text + "\n\n").next().data);
        assertEquals("a\nb", read("data: a\r\ndata: b\r\n\r\n").next().data);
    }
}
