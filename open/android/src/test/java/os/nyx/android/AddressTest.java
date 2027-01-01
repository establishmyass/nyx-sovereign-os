package os.nyx.android;

import org.junit.Test;
import static org.junit.Assert.*;

public final class AddressTest {
    @Test
    public void normalizesHttpsAndRejectsCleartextAndClaimLeaks() throws Exception {
        assertEquals("https://nyx.example.top", Address.normalizeOrigin("nyx.example.top"));
        assertEquals("https://nyx.example.top", Address.normalizeOrigin("https://NYX.Example.TOP/some/path"));
        assertTrue(Address.isOnServer("https://nyx.example.top/api/v1/health", "https://nyx.example.top"));
        assertFalse(Address.isOnServer("https://nyx.example.top.evil.com/", "https://nyx.example.top"));
        assertTrue(Address.mayOpenOutside("https://example.org"));
        assertFalse(Address.mayOpenOutside("https://nyx.example.top/?claim=secret"));

        try {
            Address.normalizeOrigin("http://nyx.example.top");
            fail("Expected cleartext HTTP rejection");
        } catch (Address.Problem expected) {
            assertEquals("https", expected.code);
        }

        try {
            Address.normalizeOrigin("https://nyx.example.top/?claim=secret");
            fail("Expected claim-in-server rejection");
        } catch (Address.Problem expected) {
            assertEquals("claim_in_server", expected.code);
        }

        assertEquals(
                "https://nyx.example.top/?claim=abc123",
                Address.resolveClaimUrl("https://nyx.example.top", "abc123")
        );
    }

    @Test
    public void recognizesOneTimeBackupLinksOnTheOwnServerOnly() {
        String origin = "https://nyx.example.top";
        assertTrue(Address.isBackupDownload(origin + "/api/v1/backup/download/abc", origin));
        assertFalse(Address.isBackupDownload(origin + "/api/v1/drive/download?path=/a", origin));
        assertFalse(Address.isBackupDownload("https://evil.example/api/v1/backup/download/abc", origin));
        assertFalse(Address.isBackupDownload(origin + ".evil.com/api/v1/backup/download/abc", origin));
    }
}
