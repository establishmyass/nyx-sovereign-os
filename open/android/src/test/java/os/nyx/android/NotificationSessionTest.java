package os.nyx.android;

import org.junit.Test;
import static org.junit.Assert.*;

public final class NotificationSessionTest {
    @Test
    public void prefersHostPrefixedSessionCookie() {
        assertEquals(
                "__Host-nyx_session=tok123",
                NotificationSession.cookie("other=1; __Host-nyx_session=tok123; nyx_session=old")
        );
        assertEquals(
                "nyx_session=localtok",
                NotificationSession.cookie("nyx_session=localtok")
        );
        assertNull(NotificationSession.cookie("unrelated=yes"));
    }
}
