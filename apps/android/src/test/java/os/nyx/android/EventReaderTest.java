package os.nyx.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import org.junit.Test;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

public final class EventReaderTest {
    private int life;

    private EventReader reader(String text) {
        return new EventReader(new ByteArrayInputStream(text.getBytes(StandardCharsets.UTF_8)), () -> life += 1);
    }

    @Test
    public void readsWhatHerServerSends() throws Exception {
        EventReader events = reader(": still here\n\nid: 42\nevent: alert\ndata: {\"title\":\"Größe 猫: ok\"}\n\nevent: ready\r\ndata:{}\r\n\r\nid: 7\nevent: half");
        EventReader.Event first = events.next();
        assertEquals(42, first.id);
        assertEquals("alert", first.name);
        assertEquals("{\"title\":\"Größe 猫: ok\"}", first.data);
        EventReader.Event second = events.next();
        assertEquals(-1, second.id);
        assertEquals("ready", second.name);
        assertEquals("{}", second.data);
        // What was cut off in the middle doesn't count.
        assertNull(events.next());
        assertEquals(10, life);
    }

    @Test
    public void putsLinesTogetherAndStopsAtTooMuch() throws Exception {
        assertEquals("a\nb", reader("data: a\ndata: b\n\n").next().data);
        assertThrows(IOException.class, () -> reader("data: " + "x".repeat(70_000) + "\n\n").next());
    }
}
