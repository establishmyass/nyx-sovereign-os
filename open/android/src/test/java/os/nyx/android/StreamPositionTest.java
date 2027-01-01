package os.nyx.android;

import org.junit.Test;
import static org.junit.Assert.*;

public final class StreamPositionTest {
    @Test
    public void startsWithAlertsOnlyAndResumesAfterTheLastEvent() {
        StreamPosition pos = new StreamPosition("", 0);
        assertEquals("/api/v1/events?filter=alerts", pos.path());

        assertFalse(pos.onReady("b 1", 40, false));
        assertEquals("/api/v1/events?filter=alerts&since=40&boot=b+1", pos.path());

        pos.onEvent("41");
        pos.onEvent("");
        pos.onEvent("not-a-number");
        assertEquals(41, pos.seq());

        // The server replays from 41, so its newest number must not skip the replay.
        assertFalse(pos.onReady("b 1", 50, false));
        assertEquals(41, pos.seq());
    }

    @Test
    public void reportsLostEventsAfterAGapOrARestart() {
        StreamPosition gap = new StreamPosition("b1", 10);
        assertTrue(gap.onReady("b1", 900, true));
        assertEquals(900, gap.seq());

        StreamPosition restarted = new StreamPosition("b1", 900);
        assertTrue(restarted.onReady("b2", 3, false));
        assertEquals("/api/v1/events?filter=alerts&since=3&boot=b2", restarted.path());
    }

    @Test
    public void toleratesAServerWithoutSequenceNumbers() {
        StreamPosition pos = new StreamPosition("", 0);
        assertFalse(pos.onReady("", -1, false));
        assertEquals("/api/v1/events?filter=alerts", pos.path());
    }
}
