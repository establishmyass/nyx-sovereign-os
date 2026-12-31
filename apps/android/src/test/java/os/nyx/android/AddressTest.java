package os.nyx.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class AddressTest {
    private static final String NYX = "https://nyx.example.com";

    @Test
    public void readsWhatTheOwnerTypes() throws Exception {
        assertEquals(NYX, Address.read("nyx.example.com"));
        assertEquals(NYX, Address.read("\u3000nyx.example.com\u3000"));
        assertEquals(NYX, Address.read(NYX + "/#claim=sample"));
        assertFalse(Address.mayOpenOutside(NYX + "/#claim=sample"));
        assertEquals(NYX, Address.read("  HTTPS://Nyx.Example.com/sign-in?next=/#x "));
        assertEquals(NYX, Address.read("nyx.example.com:443"));
        assertEquals("https://nyx.example.com:8443", Address.read("nyx.example.com:8443/"));
        assertEquals("https://192.0.2.7", Address.read("192.0.2.7"));
        assertEquals("https://[2001:db8::7]:8443", Address.read("https://[2001:DB8::7]:8443"));
        assertEquals("https://xn--mnchen-3ya.example", Address.read("münchen.example"));
    }

    @Test
    public void rejectsEmptyZeroAndOutOfRangePorts() {
        for (String wrong : new String[] {"nyx.example:", "https://[2001:db8::7]:/sign-in", "nyx.example:?next=1",
                "nyx.example:#top", "https://nyx.example:0", "nyx.example:0000", "[::1]:65536"}) {
            assertEquals(wrong, Address.Problem.NO_ADDRESS, problemOf(wrong));
        }
    }

    @Test
    public void readsValidPortsAndIgnoresColonsAfterTheServer() throws Exception {
        assertEquals("https://[2001:db8::7]", Address.read("https://[2001:db8::7]/a:b?x=:0#:"));
        assertEquals("https://nyx.example:1", Address.read("nyx.example:0001"));
        assertEquals("https://nyx.example:65535", Address.read("nyx.example:65535"));
    }

    @Test
    public void refusesWhatIsNoSafeAddress() {
        assertEquals(Address.Problem.EMPTY, problemOf("  "));
        assertEquals(Address.Problem.NOT_ENCRYPTED, problemOf("http://nyx.example.com"));
        assertEquals(Address.Problem.NOT_ENCRYPTED, problemOf("HTTP://192.168.1.5:3080"));
        assertEquals(Address.Problem.HAS_LOGIN, problemOf("https://me:secret@nyx.example.com"));
        for (String wrong : new String[] {"file:///data/data", "javascript://x", "my server", "https://", "nyx_example!.com", "nyx.example.com:0", "nyx.example.com:99999", "nyx.example.com:abc"}) {
            assertEquals(wrong, Address.Problem.NO_ADDRESS, problemOf(wrong));
        }
    }

    private static Address.Problem problemOf(String typed) {
        return assertThrows(typed, Address.WrongAddress.class, () -> Address.read(typed)).problem;
    }

    @Test
    public void knowsHerServerFromOthers() {
        assertTrue(Address.isOnServer(NYX, NYX));
        assertTrue(Address.isOnServer(NYX + "/activity", NYX));
        for (String other : new String[] {"https://nyx.example.com.evil.test/", "https://nyx.example.com:8443/", "http://nyx.example.com/", "https://nyx.example.com@evil.test/", "https://evil.test/https://nyx.example.com/", "about:blank", "data:text/html,x"}) {
            assertFalse(other, Address.isOnServer(other, NYX));
        }
        assertFalse(Address.isOnServer(NYX, ""));
        assertFalse(Address.isOnServer(null, NYX));
        assertTrue(Address.isShareLink(NYX + "/share/abc?exp=1&sig=2", NYX));
        assertFalse(Address.isShareLink(NYX + "/library", NYX));
        assertTrue(Address.isDownloadPage(NYX + "/download", NYX));
        assertTrue(Address.isDownloadPage(NYX + "/download#android", NYX));
        assertTrue(Address.isDownloadPage(NYX + "/download/", NYX));
        assertTrue(Address.isDownloadPage(NYX + "/download/?platform=android", NYX));
        assertTrue(Address.isDownloadPage(NYX + "/download/#apk", NYX));
        assertFalse(Address.isDownloadPage(NYX + "/download/sub", NYX));
        assertFalse(Address.isDownloadPage(NYX + "/download//", NYX));
        assertTrue(Address.isDownloadPage(NYX + "/download?platform=android", NYX));
        assertFalse(Address.isDownloadPage(NYX + "/downloads", NYX));
        assertFalse(Address.isDownloadPage("https://evil.test/download", NYX));
    }

    @Test
    public void opensOnlyHarmlessKindsOutside() {
        for (String fine : new String[] {"https://example.com", "http://example.com", "mailto:a@example.com", "tel:123", "otpauth://totp/Nyx?secret=A"}) assertTrue(fine, Address.mayOpenOutside(fine));
        for (String wrong : new String[] {"intent://x#Intent;scheme=http;end", "file:///sdcard/x", "content://x/y", "javascript:alert(1)", "market://details?id=x", ""}) assertFalse(wrong, Address.mayOpenOutside(wrong));
        assertFalse(Address.mayOpenOutside(null));
        for (String wrong : new String[] {"https://me:password@host.example/", "https:host.example", "https:///x",
                "https://host.example/#CLAIM=s", "https://host.example/%23claim%3Ds", "mailto:m@example.com?subject=%0d%0Atext",
                "https://host.example/\u202eexe", "https://host.example\\@another.example", "otpauth://other/path"}) {
            assertFalse(wrong, Address.mayOpenOutside(wrong));
        }
    }

    @Test
    public void takesOnlyPathsOnTheServer() {
        assertEquals("/?call=1", Address.path("/?call=1", true));
        assertEquals("/activity", Address.path("/activity", false));
        assertEquals("/settings?page=browser", Address.path("/settings?page=browser", false));
        for (String wrong : new String[] {null, "", "/?call=1", "/?chat=private", "/activity?question=12", "/api/auth/devices",
                "activity", "//evil.test", "/\\evil.test", "https://evil.test", "/a b", "/a\\b", ".evil.test"}) {
            assertEquals("/", Address.path(wrong, false));
        }
    }
}
