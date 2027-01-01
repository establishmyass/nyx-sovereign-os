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
}
