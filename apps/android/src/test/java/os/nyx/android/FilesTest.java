package os.nyx.android;

import org.junit.Test;

import static org.junit.Assert.*;

public class FilesTest {
    @Test public void filenamesCannotDisguiseExtensionsOrEscapeThePicker() {
        assertEquals("photo gpj.exe", Files.clean("photo\u202egpj.exe"));
        assertEquals("Nyx", Files.clean("/\r\n\\"));
        assertEquals("Nyx.hidden", Files.clean(".hidden"));
        String longName = Files.clean("." + "🙂".repeat(130));
        assertEquals(120, longName.codePointCount(0, longName.length()));
        assertTrue(longName.endsWith("🙂"));
    }

    @Test public void boundsInlineTransfersWithoutOverflow() {
        long end = 256L * 1024 * 1024;
        assertTrue(Files.fits(0, 384 * 1024));
        assertTrue(Files.fits(end - 1, 1));
        assertFalse(Files.fits(-1, 0));
        assertFalse(Files.fits(0, 512 * 1024 + 1));
        assertFalse(Files.fits(end, 1));
        assertFalse(Files.fits(Long.MAX_VALUE, 1));
    }
}
