package os.nyx.android;

import static org.junit.Assert.*;
import org.junit.Test;

public final class NotificationSessionTest {
    @Test public void isolatesTheOnlySignInCookie() {
        assertEquals("nyx_session=abc-XYZ_1", NotificationSession.cookie("analytics=user; nyx_session=abc-XYZ_1; other=1"));
        for (String header : new String[] {null, "", "nyx_session=", "old_nyx_session=value", "junk=nyx_session=value",
                "nyx_session=a; nyx_session=b", "nyx_session=a\r\nextra=x"}) {
            assertNull(NotificationSession.cookie(header));
        }
    }

    @Test public void restartProbeMatchesTheOpaqueAndroidTag() {
        assertEquals("5SuSH3bp58j8d6_xry72OzQQQumF2bemQmWcBpg4IGc", NotificationSession.id("nyx-test"));
    }

    @Test public void legacyAlertsNeverExposeApprovalCodesOrPrivateLinks() {
        String tag = "approval-private";
        assertEquals("/activity", NotificationSession.path(tag, "/activity?question=private"));
        assertEquals("/activity", NotificationSession.path(tag, "/sign-out"));
        assertEquals("/settings?page=browser", NotificationSession.path(tag, "/settings?page=browser"));
        assertEquals("/", NotificationSession.path("chat-private", "/?chat=private"));
        assertEquals(NotificationSession.id(tag), NotificationSession.id(tag));
        assertFalse(NotificationSession.id(tag).contains("private"));
        assertNotEquals(NotificationSession.id(tag), NotificationSession.id("another"));
    }
}
